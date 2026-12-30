import { repo } from '../repositories/store.repository.js';
import { queueService } from './queue.service.js';
import { storageService } from '../services/storage.service.js';
import { realtimeHub } from '../services/realtime.service.js';
import { kioskQrService } from '../services/kiosk-qr.service.js';
import { randomToken } from '../utils/crypto.js';

/**
 * Virtual Printer Simulator Service.
 * Simulates physical printer behavior (PPM progress, online/offline, paper empty,
 * paper jam, connection failure, and ambiguous failure -> REVIEW_REQUIRED)
 * without requiring a Raspberry Pi or physical printer.
 */
class VirtualPrinterSimulator {
  constructor() {
    this.activeSimulations = new Map();
    this.faultInjections = new Map(); // printerId -> 'paper_empty' | 'paper_jam' | 'connection_failure' | null
  }

  injectFault(printerId, faultType) {
    this.faultInjections.set(printerId, faultType || null);
  }

  async tick() {
    const printers = await repo.listPrinters({ includeDisabled: false });
    for (const printer of printers) {
      if (printer.driver_type !== 'virtual') continue;
      if (printer.status !== 'online') continue;
      if (this.activeSimulations.has(printer.id)) continue;

      const leaseToken = `lease_${randomToken(8)}`;
      const claimed = await repo.claimNextPrintJob(printer.id, leaseToken, 90);
      if (claimed) {
        const fullJob = await repo.getPrintJobById(claimed.id);
        this.runSimulatedPrint(printer, fullJob || claimed).catch((err) => {
          console.error('[VirtualPrinter] Simulation error:', err);
        });
      }
    }
  }

  async runSimulatedPrint(printer, job) {
    this.activeSimulations.set(printer.id, job.id);
    try {
      const totalPages = job.selected_pages_count * job.copies;
      const ppm = Math.max(6, printer.pages_per_minute || 12);
      // Fast enough for smooth UX & tests while realistic (~350ms-1000ms per page in dev/test)
      const msPerPage = process.env.NODE_ENV === 'test' ? 20 : Math.max(150, Math.floor((60 / ppm) * 100));

      await queueService.transitionState(job.id, 'PRINTING', {
        actorType: 'printer_agent',
        actorId: printer.id,
        message: 'Virtual printer started printing',
        extraUpdates: { started_at: new Date().toISOString() }
      });

      for (let page = 1; page <= totalPages; page++) {
        await new Promise((r) => setTimeout(r, msPerPage));

        const injectedFault = this.faultInjections.get(printer.id);
        if (injectedFault) {
          this.faultInjections.delete(printer.id);
          await this.handleHardwareFault(printer, job, injectedFault, page);
          return;
        }

        await repo.updatePrintJob(job.id, { pages_printed: page });
        realtimeHub.broadcast('job.progress', {
          jobId: job.id,
          printerId: printer.id,
          pagesPrinted: page,
          totalPages
        }, { userId: job.user_id, guestSessionId: job.guest_session_id });
      }

      // Complete job
      await queueService.transitionState(job.id, 'COMPLETED', {
        actorType: 'printer_agent',
        actorId: printer.id,
        message: 'Printing completed successfully',
        extraUpdates: {
          pages_printed: totalPages,
          completed_at: new Date().toISOString(),
          lease_token: null
        }
      });

      // Release lease and decrement simulated paper/toner
      const currentPrinter = await repo.getPrinterByIdOrCode(printer.id);
      await repo.updatePrinter(printer.id, {
        active_lease_job_id: null,
        lease_expires_at: null,
        status: 'online',
        status_message: 'Ready to print',
        paper_level: Math.max(0, (currentPrinter?.paper_level ?? 100) - Math.ceil(totalPages / 5)),
        last_heartbeat_at: new Date().toISOString()
      });

      // Delete temporary PDF after completion unless it is an active shared print file within its TTL
      const file = await repo.getPrintFileByJobId(job.id);
      const keepSharedFile = Boolean(
        file?.share_code && file?.delete_after && new Date(file.delete_after).getTime() > Date.now()
      );
      if (file && file.status === 'STORED' && !keepSharedFile) {
        await storageService.deleteTempPdf(file.storage_path).catch(() => {});
        await repo.updatePrintFile(file.id, { status: 'DELETED', deleted_at: new Date().toISOString() });
      }

      await repo.createNotification({
        user_id: job.user_id,
        guest_session_id: job.guest_session_id,
        job_id: job.id,
        category: 'SUCCESS',
        code: 'PRINT_COMPLETED',
        title: 'Print completed',
        message: `Your document "${job.document_name}" (${job.order_code}) is ready for pickup at ${printer.name}.`,
        dedup_key: `print_done_${job.id}`
      });

      kioskQrService.rotateStationQr(printer.station_code, 'job_completed');

      await queueService.recalculateQueuePositions(printer.id);
      realtimeHub.broadcast('printer.updated', await repo.getPrinterByIdOrCode(printer.id), { public: true });
    } finally {
      this.activeSimulations.delete(printer.id);
    }
  }

  async handleHardwareFault(printer, job, faultType, currentPage) {
    // Never blindly reprint after ambiguous hardware failure -> flag REVIEW_REQUIRED
    const faultMessages = {
      paper_empty: 'Printer out of paper mid-job. Flagged for staff review.',
      paper_jam: 'Paper jam detected mid-job. Flagged for staff review.',
      connection_failure: 'Printer connection lost mid-job. Flagged for staff review.'
    };
    const msg = faultMessages[faultType] || 'Ambiguous printer interruption. Flagged for review.';

    await queueService.transitionState(job.id, 'REVIEW_REQUIRED', {
      actorType: 'printer_agent',
      actorId: printer.id,
      message: msg,
      extraUpdates: {
        pages_printed: currentPage - 1,
        failure_reason: msg,
        lease_token: null
      }
    });

    await repo.updatePrinter(printer.id, {
      active_lease_job_id: null,
      lease_expires_at: null,
      status: faultType === 'connection_failure' ? 'offline' : 'error',
      status_message: msg,
      paper_level: faultType === 'paper_empty' ? 0 : printer.paper_level
    });

    await repo.createNotification({
      user_id: job.user_id,
      guest_session_id: job.guest_session_id,
      job_id: job.id,
      category: 'ERROR',
      code: 'PRINT_INTERRUPTED',
      title: 'Printing interrupted',
      message: msg,
      dedup_key: `print_fault_${job.id}`
    });

    realtimeHub.broadcast('printer.updated', await repo.getPrinterByIdOrCode(printer.id), { public: true });
  }
}

export const virtualSimulator = new VirtualPrinterSimulator();
