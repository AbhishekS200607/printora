import { env } from '../config/env.js';
import { repo } from '../repositories/store.repository.js';
import { kioskQrService } from '../services/kiosk-qr.service.js';
import { requireActor } from '../middleware/auth.js';
import { Errors } from '../utils/errors.js';

function getRequestOrigin(request) {
  const proto = request.headers['x-forwarded-proto'] || request.protocol || 'http';
  const host = request.headers['x-forwarded-host'] || request.headers.host;
  if (host) return `${proto}://${host}`;
  return env.appOrigin;
}

export async function kioskRoutes(fastify) {
  // Public kiosk board data: order codes + station status + rotating QR (zero PII)
  fastify.get('/api/kiosk/:stationCode', async (request) => {
    const printer = await repo.getPrinterByIdOrCode(request.params.stationCode);
    if (!printer || !printer.is_enabled) {
      throw Errors.notFound('Printer station');
    }

    const [queued, recentJobs] = await Promise.all([
      repo.getQueuedJobsForPrinter(printer.id),
      repo.listPrintJobs({ printerId: printer.id, limit: 30 })
    ]);

    const activePrinting = recentJobs.find((j) => j.status === 'PRINTING' || j.status === 'ASSIGNED') || null;
    const thirtyMinsAgo = Date.now() - 30 * 60 * 1000;
    const readyForPickup = recentJobs
      .filter((j) => j.status === 'COMPLETED' && (!j.completed_at || new Date(j.completed_at).getTime() >= thirtyMinsAgo))
      .slice(0, 6)
      .map((j) => ({
        order_code: j.order_code,
        completed_at: j.completed_at || j.updated_at
      }));

    const qr = kioskQrService.getOrCreateStationQr(printer.station_code, getRequestOrigin(request));

    return {
      printer: {
        id: printer.id,
        station_code: printer.station_code,
        name: printer.name,
        location: printer.location,
        status: printer.status,
        status_message: printer.status_message,
        paper_level: printer.paper_level,
        toner_level: printer.toner_level,
        queueLength: queued.length
      },
      nowPrinting: activePrinting
        ? {
            order_code: activePrinting.order_code,
            status: activePrinting.status,
            pages_printed: activePrinting.pages_printed || 0,
            selected_pages_count: activePrinting.selected_pages_count || 1
          }
        : null,
      upNext: queued.slice(0, 6).map((j, idx) => ({
        order_code: j.order_code,
        queue_position: j.queue_position || idx + 1
      })),
      readyForPickup,
      qr
    };
  });

  // Manual QR rotation from the kiosk tablet
  fastify.post('/api/kiosk/:stationCode/rotate-qr', async (request) => {
    const printer = await repo.getPrinterByIdOrCode(request.params.stationCode);
    if (!printer || !printer.is_enabled) {
      throw Errors.notFound('Printer station');
    }
    const qr = kioskQrService.rotateStationQr(printer.station_code, 'manual', getRequestOrigin(request));
    return { qr };
  });

  // Claim scanned kiosk QR token when a customer lands on /?station=CODE&kiosk_token=...
  fastify.post('/api/kiosk/claim-qr', async (request) => {
    const actor = await requireActor(request);
    const { stationCode, kioskToken } = request.body || {};
    if (!stationCode || !kioskToken) {
      return { claimed: false, rotated: false };
    }
    const res = kioskQrService.claimStationQr(stationCode, kioskToken, getRequestOrigin(request));
    return {
      ...res,
      sessionBound: actor.sessionId || actor.userId || null
    };
  });
}
