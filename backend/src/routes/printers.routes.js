import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { sha256, safeEqual, randomToken } from '../utils/crypto.js';
import { queueService } from '../printing/queue.service.js';
import { storageService } from '../services/storage.service.js';
import { realtimeHub } from '../services/realtime.service.js';
import { kioskQrService } from '../services/kiosk-qr.service.js';

async function authenticatePrinterAgent(request) {
  const stationCode = request.headers['x-printer-station'];
  const agentToken = request.headers['x-printer-token'];
  if (!stationCode || !agentToken) {
    throw Errors.unauthorized('Missing printer agent credentials.');
  }

  const printer = await repo.getPrinterByIdOrCode(stationCode);
  if (!printer) throw Errors.unauthorized('Unknown printer station.');

  const fullPrinter = await repo.getPrinterWithSecretById(printer.id);
  if (!fullPrinter?.agent_token_hash || !safeEqual(fullPrinter.agent_token_hash, sha256(agentToken))) {
    throw Errors.unauthorized('Invalid printer agent token.');
  }
  return fullPrinter;
}

export async function printersRoutes(fastify) {
  // Public: list enabled printers with capabilities and queue length (single-query, no N+1)
  fastify.get('/api/printers', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=3, stale-while-revalidate=10');
    const [printers, queueCounts, reservedMap] = await Promise.all([
      repo.listPrinters({ includeDisabled: false }),
      repo.getAllQueueCountsByPrinter(),
      repo.getReservedSheetsMap()
    ]);
    return {
      printers: printers.map((p) => {
        const paperSheets = Number(p.paper_sheets ?? 500);
        const reserved = reservedMap.get(p.id) || 0;
        return {
          ...p,
          queueLength: queueCounts.get(p.id) || 0,
          paperSheets,
          availableSheets: Math.max(0, paperSheets - reserved)
        };
      })
    };
  });

  // Public: lookup printer by station_code (used by QR scan) or UUID
  fastify.get('/api/printers/:idOrCode', async (request) => {
    const printer = await repo.getPrinterByIdOrCode(request.params.idOrCode);
    if (!printer || !printer.is_enabled) {
      throw Errors.notFound('Printer station');
    }
    const [queued, reserved] = await Promise.all([
      repo.getQueuedJobsForPrinter(printer.id),
      repo.getReservedSheetsForPrinter(printer.id)
    ]);
    const paperSheets = Number(printer.paper_sheets ?? 500);
    return {
      printer: {
        ...printer,
        queueLength: queued.length,
        paperSheets,
        availableSheets: Math.max(0, paperSheets - reserved)
      }
    };
  });

  // Public: active pricing rules & system limits (parallel fetch)
  fastify.get('/api/pricing', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
    const [rules, maxPdfSizeMb, maintenance] = await Promise.all([
      repo.listPricingRules(),
      repo.getSetting('max_pdf_size_mb'),
      repo.getSetting('maintenance_mode')
    ]);
    return {
      rules: rules.filter((r) => r.is_active),
      maxPdfSizeMb: Number(maxPdfSizeMb ?? 20),
      maintenance: maintenance ?? { enabled: false, message: '' }
    };
  });

  // Printer Agent: heartbeat (never overwrites error/maintenance status or unresolved review blocks)
  fastify.post('/api/agent/heartbeat', async (request) => {
    const printer = await authenticatePrinterAgent(request);
    const { status, statusMessage, paperLevel, tonerLevel } = request.body || {};

    const jobs = await repo.listPrintJobs({ printerId: printer.id, limit: 50 });
    const hasUnresolvedFailure = jobs.some((j) => ['FAILED', 'REVIEW_REQUIRED'].includes(j.status));
    const lockErrorState = ['error', 'maintenance'].includes(printer.status) || hasUnresolvedFailure;

    const nextStatus = lockErrorState
      ? printer.status
      : (status || printer.status);
    const nextMessage = lockErrorState
      ? printer.status_message
      : (statusMessage ?? printer.status_message);

    const updated = await repo.updatePrinter(printer.id, {
      status: nextStatus,
      status_message: nextMessage,
      paper_level: paperLevel ?? printer.paper_level,
      toner_level: tonerLevel ?? printer.toner_level,
      last_heartbeat_at: new Date().toISOString()
    });
    realtimeHub.broadcast('printer.updated', updated, { public: true });
    return { ok: true, printer: updated };
  });

  // Printer Agent: report real hardware capabilities discovered from CUPS
  fastify.post('/api/agent/capabilities', async (request) => {
    const printer = await authenticatePrinterAgent(request);
    const updatedCaps = await repo.updatePrinterCapabilities(printer.id, request.body || {});
    const fullPrinter = await repo.getPrinterByIdOrCode(printer.id);
    realtimeHub.broadcast('printer.updated', fullPrinter, { public: true });
    return { ok: true, capabilities: updatedCaps };
  });

  // Printer Agent: claim next queued job atomically
  fastify.post('/api/agent/claim', async (request) => {
    const printer = await authenticatePrinterAgent(request);
    const leaseToken = `lease_${randomToken(12)}`;
    const job = await repo.claimNextPrintJob(printer.id, leaseToken, 90);
    if (!job) return { job: null };

    const file = await repo.getPrintFileByJobId(job.id);
    const download = file ? await storageService.createSignedDownloadToken(file.storage_path, 120) : null;
    return { job, leaseToken, download };
  });

  // Printer Agent: report print progress / completion / failure
  fastify.post('/api/agent/jobs/:jobId/status', async (request) => {
    const printer = await authenticatePrinterAgent(request);
    const job = await repo.getPrintJobById(request.params.jobId);
    if (!job || job.printer_id !== printer.id) throw Errors.notFound('Print job');

    const { status, pagesPrinted, failureReason, leaseToken } = request.body || {};
    if (leaseToken && job.lease_token && leaseToken !== job.lease_token) {
      throw Errors.conflict('Stale or mismatched printer lease token.');
    }

    if (status === 'PRINTING') {
      const updated = await queueService.transitionState(job.id, 'PRINTING', {
        actorType: 'printer_agent',
        actorId: printer.id,
        message: 'Printing started on hardware agent',
        extraUpdates: {
          started_at: job.started_at || new Date().toISOString(),
          pages_printed: pagesPrinted ?? job.pages_printed
        }
      });
      // Renew printer lease while long job is actively printing so it cannot be reclaimed
      await repo.updatePrinter(printer.id, {
        lease_expires_at: new Date(Date.now() + 90 * 1000).toISOString(),
        last_heartbeat_at: new Date().toISOString()
      });
      return { job: updated };
    }

    if (status === 'COMPLETED') {
      const wasCompleted = job.status === 'COMPLETED';
      const updated = await queueService.transitionState(job.id, 'COMPLETED', {
        actorType: 'printer_agent',
        actorId: printer.id,
        message: 'Hardware print completed',
        extraUpdates: {
          pages_printed: pagesPrinted ?? job.selected_pages_count * job.copies,
          completed_at: new Date().toISOString(),
          lease_token: null
        }
      });
      await repo.updatePrinter(printer.id, {
        active_lease_job_id: null,
        lease_expires_at: null,
        status: 'online',
        status_message: 'Ready to print'
      });
      if (!wasCompleted) {
        const sheetsUsed = Number(job.sheets_needed || job.selected_pages_count * job.copies || 1);
        await repo.decrementPrinterPaperSheets(printer.id, sheetsUsed);
      }
      const file = await repo.getPrintFileByJobId(job.id);
      if (file && file.status === 'STORED') {
        const keepShared = await repo.shouldKeepSharedFile(file);
        if (!keepShared) {
          await storageService.deleteTempPdf(file.storage_path).catch(() => {});
          await repo.updatePrintFile(file.id, { status: 'DELETED', deleted_at: new Date().toISOString() });
        }
      }
      await queueService.recalculateQueuePositions(printer.id);
      kioskQrService.rotateStationQr(printer.station_code, 'job_completed');
      return { job: updated };
    }

    if (status === 'REVIEW_REQUIRED' || status === 'FAILED') {
      const updated = await queueService.transitionState(job.id, 'REVIEW_REQUIRED', {
        actorType: 'printer_agent',
        actorId: printer.id,
        message: failureReason || 'Hardware failure flagged for review',
        extraUpdates: { failure_reason: failureReason || 'Hardware interruption', lease_token: null }
      });
      await repo.updatePrinter(printer.id, {
        active_lease_job_id: null,
        lease_expires_at: null,
        status: 'error',
        status_message: failureReason || 'Hardware error'
      });
      return { job: updated };
    }

    return { job };
  });
}
