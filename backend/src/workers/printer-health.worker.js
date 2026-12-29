import { env } from '../config/env.js';
import { repo } from '../repositories/store.repository.js';
import { virtualSimulator } from '../printing/simulator.service.js';
import { queueService } from '../printing/queue.service.js';
import { realtimeHub } from '../services/realtime.service.js';

const lowSupplyNotified = new Set();

export async function runPrinterHealthPass() {
  const printers = await repo.listPrinters({ includeDisabled: true });
  const nowMs = Date.now();

  for (const printer of printers) {
    // Check expired leases on physical/external CUPS agents
    if (
      printer.driver_type !== 'virtual' &&
      printer.active_lease_job_id &&
      printer.lease_expires_at &&
      new Date(printer.lease_expires_at).getTime() < nowMs
    ) {
      const job = await repo.getPrintJobById(printer.active_lease_job_id);
      if (job && job.status === 'ASSIGNED') {
        await queueService.transitionState(job.id, 'QUEUED', {
          actorType: 'system',
          message: 'Printer lease expired before printing started; returned to queue',
          extraUpdates: { lease_token: null }
        }).catch(() => {});
      } else if (job && job.status === 'PRINTING') {
        await queueService.transitionState(job.id, 'REVIEW_REQUIRED', {
          actorType: 'system',
          message: 'Printer agent lost connection mid-print; flagged for review',
          extraUpdates: { lease_token: null }
        }).catch(() => {});
      }

      await repo.updatePrinter(printer.id, {
        active_lease_job_id: null,
        lease_expires_at: null,
        status: 'offline',
        status_message: 'Heartbeat timeout'
      });
    }

    // Check heartbeat timeout for external agents
    if (
      printer.driver_type !== 'virtual' &&
      printer.status === 'online' &&
      printer.last_heartbeat_at &&
      nowMs - new Date(printer.last_heartbeat_at).getTime() > env.printerHeartbeatTimeoutSeconds * 1000
    ) {
      await repo.updatePrinter(printer.id, {
        status: 'offline',
        status_message: 'Agent heartbeat timed out'
      });
    }
    // Check low paper / toner levels and deduplicate admin alerts until refilled
    if (printer.is_enabled && (Number(printer.paper_level) < 20 || Number(printer.toner_level) < 20)) {
      if (!lowSupplyNotified.has(printer.id)) {
        lowSupplyNotified.add(printer.id);
        const level = (Number(printer.paper_level) < 10 || Number(printer.toner_level) < 10) ? 'critical' : 'warning';
        realtimeHub.broadcast('printer.low_supply', {
          printerId: printer.id,
          stationCode: printer.station_code,
          name: printer.name,
          paperLevel: Number(printer.paper_level),
          tonerLevel: Number(printer.toner_level),
          level
        }, { public: false });
      }
    } else {
      lowSupplyNotified.delete(printer.id);
    }
  }

  await virtualSimulator.tick();
}
