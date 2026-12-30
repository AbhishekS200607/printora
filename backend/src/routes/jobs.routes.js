import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { repo } from '../repositories/store.repository.js';
import { validatePdfBuffer, parseAndValidatePageRange } from '../services/pdf.service.js';
import { isOfficeFile, convertOfficeToPdf } from '../services/office-convert.service.js';
import { validateCapabilities, calculatePrintPrice } from '../services/pricing.service.js';
import { storageService } from '../services/storage.service.js';
import { queueService } from '../printing/queue.service.js';
import { virtualSimulator } from '../printing/simulator.service.js';
import { kioskQrService } from '../services/kiosk-qr.service.js';
import { requireActor, assertJobOwnership } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import { Errors } from '../utils/errors.js';
import { generateOrderCode, randomToken } from '../utils/crypto.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';

export async function jobsRoutes(fastify) {
  const uploadLimiter = createRateLimiter({
    name: 'upload',
    limit: env.rateLimits.uploadPerMin,
    windowSeconds: 60,
    keyType: 'session'
  });

  const orderLimiter = createRateLimiter({
    name: 'order_create',
    limit: env.rateLimits.orderPerMin,
    windowSeconds: 60,
    keyType: 'session'
  });

  const sharedLookupLimiter = createRateLimiter({
    name: 'shared_lookup',
    limit: 30,
    windowSeconds: 60,
    keyType: 'ip',
    inMemory: true
  });

  // Upload & validate PDF into private ephemeral storage
  fastify.post('/api/files/upload', {
    preHandler: [async (req) => { await requireActor(req); }, uploadLimiter]
  }, async (request) => {
    const actor = await requireActor(request);
    const maintenance = await repo.getSetting('maintenance_mode');
    if (maintenance?.enabled) {
      throw Errors.maintenanceMode(maintenance.message || 'Maintenance mode is active.');
    }

    const filePart = await request.file();
    if (!filePart) {
      throw Errors.invalidPdf('No PDF file was provided.');
    }

    let buffer = await filePart.toBuffer();
    let filename = (filePart.filename || 'document.pdf').slice(0, 120);
    if (isOfficeFile(filename, buffer)) {
      const converted = await convertOfficeToPdf(buffer, filename);
      buffer = converted.pdfBuffer;
      filename = converted.pdfName.slice(0, 120);
    }

    const maxMb = Number((await repo.getSetting('max_pdf_size_mb')) ?? env.maxPdfSizeMb);
    const validated = await validatePdfBuffer(buffer, maxMb);

    const ttlMinutes = Number((await repo.getSetting('temp_file_ttl_minutes')) ?? env.tempFileTtlMinutes);
    const deleteAfter = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
    const ownerFolder = actor.userId || actor.sessionId;
    const storagePath = `temp/${ownerFolder}/${randomToken(12)}.pdf`;

    await storageService.uploadTempPdf(storagePath, buffer);

    const printFile = await repo.createPrintFile({
      job_id: null,
      user_id: actor.userId,
      guest_session_id: actor.sessionId,
      storage_bucket: env.supabaseStorageBucket,
      storage_path: storagePath,
      original_filename: filename,
      mime_type: 'application/pdf',
      file_size_bytes: validated.fileSizeBytes,
      sha256_hash: validated.sha256Hash,
      page_count: validated.pageCount,
      delete_after: deleteAfter
    });

    return {
      fileId: printFile.id,
      filename: printFile.original_filename,
      pageCount: printFile.page_count,
      fileSizeBytes: printFile.file_size_bytes,
      expiresAt: printFile.delete_after
    };
  });

  // Short-lived authorized file download (for printer agent / local dev)
  fastify.get('/api/files/signed/:token', async (request, reply) => {
    const buffer = storageService.getLocalSignedFile(request.params.token);
    if (!buffer) {
      throw Errors.notFound('Signed download token expired or invalid');
    }
    reply.header('Content-Type', 'application/pdf');
    reply.header('Cache-Control', 'no-store');
    return reply.send(buffer);
  });

  // Create validated print job order
  fastify.post('/api/jobs', {
    preHandler: [async (req) => { await requireActor(req); }, orderLimiter]
  }, async (request) => {
    const actor = await requireActor(request);
    const maintenance = await repo.getSetting('maintenance_mode');
    if (maintenance?.enabled) {
      throw Errors.maintenanceMode(maintenance.message || 'Maintenance mode is active.');
    }

    const {
      fileId,
      shareCode = null,
      buyerLabel = '',
      printerId,
      pageRange = 'all',
      copies = 1,
      colorMode = 'bw',
      paperSize = 'A4',
      duplex = false,
      pagesPerSheet = 1,
      orientation = 'portrait',
      fitToPage = true,
      rotationDeg = 0,
      cleanScan = false,
      cornerStamp = '',
      colorPagesCount = null,
      bwPagesCount = null,
      idempotencyKey
    } = request.body || {};

    if (idempotencyKey) {
      const existing = await repo.getPrintJobByIdempotencyKey(idempotencyKey);
      if (existing) {
        assertJobOwnership(actor, existing);
        return { job: existing };
      }
    }

    let printFile = null;
    let isSharedOrder = false;
    if (shareCode) {
      printFile = await repo.getPrintFileByShareCode(shareCode);
      if (!printFile || printFile.status !== 'STORED') {
        throw Errors.notFound('Shared print link');
      }
      if (!printFile.share_expires_at || new Date(printFile.share_expires_at).getTime() <= Date.now()) {
        throw Errors.conflict('This shared print link has expired.');
      }
      isSharedOrder = true;
    } else {
      printFile = await repo.getPrintFileById(fileId);
      if (!printFile || printFile.status !== 'STORED') {
        throw Errors.notFound('Uploaded PDF file');
      }
      const ownsFile = actor.type === 'guest'
        ? printFile.guest_session_id === actor.sessionId
        : (actor.type === 'user' || actor.type === 'admin')
          ? printFile.user_id === actor.userId
          : false;
      if (!ownsFile) {
        throw Errors.forbidden('You do not own this uploaded file.');
      }
    }

    const printer = await repo.getPrinterByIdOrCode(printerId);
    if (!printer || !printer.is_enabled) {
      throw Errors.notFound('Printer station');
    }
    if (printer.status === 'offline' || printer.status === 'error' || printer.status === 'maintenance') {
      throw Errors.printerUnavailable(`Printer "${printer.name}" is currently ${printer.status}.`);
    }

    const parsedRange = parseAndValidatePageRange(pageRange, printFile.page_count);
    const copiesInt = Number(copies);
    const pagesPerSheetInt = Number(pagesPerSheet);
    const rotationInt = Number(rotationDeg) || 0;
    const cleanStamp = String(cornerStamp || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
    const colorCountInt = colorPagesCount === null || colorPagesCount === undefined ? null : Number(colorPagesCount);
    const bwCountInt = bwPagesCount === null || bwPagesCount === undefined ? null : Number(bwPagesCount);

    validateCapabilities(printer.capabilities, {
      colorMode,
      duplex: Boolean(duplex),
      paperSize,
      copies: copiesInt,
      selectedPagesCount: parsedRange.count,
      pagesPerSheet: pagesPerSheetInt,
      orientation,
      rotationDeg: rotationInt,
      cornerStamp: cleanStamp,
      colorPagesCount: colorCountInt,
      bwPagesCount: bwCountInt
    });

    // Daily per-user/guest page abuse cap
    const maxDailyPages = Number((await repo.getSetting('max_daily_pages_per_user')) ?? 250);
    if (Number.isFinite(maxDailyPages) && maxDailyPages > 0) {
      const todayJobs = await repo.listPrintJobs(
        actor.userId ? { userId: actor.userId, limit: 200 } : { guestSessionId: actor.sessionId, limit: 200 }
      );
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const usedToday = todayJobs
        .filter((j) => !['CANCELLED', 'FAILED', 'EXPIRED'].includes(j.status) && new Date(j.created_at) >= startOfDay)
        .reduce((sum, j) => sum + (Number(j.selected_pages_count || 0) * Number(j.copies || 1)), 0);
      if (usedToday + (parsedRange.count * copiesInt) > maxDailyPages) {
        throw Errors.unsupportedOption(`Daily print limit of ${maxDailyPages} pages reached (${usedToday} pages used today).`);
      }
    }

    const pricingRules = await repo.listPricingRules();
    const price = calculatePrintPrice(pricingRules, {
      paperSize,
      colorMode,
      duplex: Boolean(duplex),
      selectedPagesCount: parsedRange.count,
      copies: copiesInt,
      pagesPerSheet: pagesPerSheetInt,
      colorPagesCount: colorCountInt,
      bwPagesCount: bwCountInt
    });

    const orderExpiresAt = new Date(Date.now() + env.paymentSessionTtlMinutes * 60 * 1000).toISOString();
    const releaseOtp = isSharedOrder ? String(crypto.randomInt(1000, 10000)) : null;
    const cleanBuyerLabel = String(buyerLabel || actor.email || (actor.type === 'guest' ? 'Guest Classmate' : 'Classmate')).trim().slice(0, 60);
    const job = await repo.createPrintJob({
      order_code: generateOrderCode(),
      printer_id: printer.id,
      user_id: actor.userId,
      guest_session_id: actor.sessionId,
      status: 'VALIDATED',
      document_name: printFile.original_filename,
      total_pdf_pages: printFile.page_count,
      page_range: parsedRange.normalized,
      selected_pages_count: parsedRange.count,
      copies: copiesInt,
      color_mode: colorMode,
      paper_size: paperSize,
      duplex: Boolean(duplex),
      pages_per_sheet: pagesPerSheetInt,
      orientation,
      fit_to_page: Boolean(fitToPage),
      rotation_deg: rotationInt,
      clean_scan: Boolean(cleanScan),
      corner_stamp: cleanStamp || null,
      bulk_discount_paise: price.bulkDiscountPaise || 0,
      color_pages_count: colorMode === 'auto' ? colorCountInt : null,
      bw_pages_count: colorMode === 'auto' ? bwCountInt : null,
      unit_price_paise: price.unitPricePaise,
      total_amount_paise: price.totalAmountPaise,
      share_code: isSharedOrder ? printFile.share_code : null,
      buyer_label: isSharedOrder ? cleanBuyerLabel : null,
      hold_until_release: isSharedOrder,
      release_pin: releaseOtp,
      idempotency_key: idempotencyKey || null,
      expires_at: orderExpiresAt
    });

    if (!isSharedOrder && !printFile.job_id) {
      await repo.updatePrintFile(printFile.id, { job_id: job.id });
    }
    await repo.addJobEvent({
      job_id: job.id,
      from_status: 'DRAFT',
      to_status: 'VALIDATED',
      actor_type: actor.type,
      actor_id: actor.userId || actor.sessionId,
      message: 'Print job validated against printer capabilities and pricing rules'
    });

    return { job };
  });

  // List jobs for current user or guest session
  fastify.get('/api/jobs', async (request) => {
    const actor = await requireActor(request);
    const jobs = await repo.listPrintJobs(
      actor.userId ? { userId: actor.userId } : { guestSessionId: actor.sessionId }
    );
    return { jobs };
  });

  // Get single job details, events, payment & receipt
  fastify.get('/api/jobs/:jobId', async (request) => {
    const actor = await requireActor(request);
    const job = await repo.getPrintJobById(request.params.jobId);
    if (!job) throw Errors.notFound('Print job');
    assertJobOwnership(actor, job);

    const [printer, events, payment, receipt, upiConfig] = await Promise.all([
      repo.getPrinterByIdOrCode(job.printer_id),
      repo.listJobEvents(job.id),
      repo.getPaymentByJobId(job.id),
      repo.getReceiptByJobId(job.id),
      paymentReconciliationService.getUpiCheckoutConfig()
    ]);

    return {
      job,
      printer,
      events,
      payment,
      receipt,
      upiConfig: {
        recipientName: upiConfig.recipientName,
        upiId: upiConfig.upiId,
        environment: upiConfig.environment,
        upiUri: upiConfig.environment === 'live' ? paymentReconciliationService.buildUpiDeepLink({ config: upiConfig, job }) : null
      }
    };
  });

  // Cancel job if permitted
  fastify.post('/api/jobs/:jobId/cancel', async (request) => {
    const actor = await requireActor(request);
    const job = await repo.getPrintJobById(request.params.jobId);
    if (!job) throw Errors.notFound('Print job');
    assertJobOwnership(actor, job);

    const updated = await queueService.cancelJob(job, actor);
    return { job: updated };
  });

  // Release held shared-link job at the station (via OTP or station QR scan)
  fastify.post('/api/jobs/:jobId/release', async (request) => {
    const actor = await requireActor(request);
    const job = await repo.getPrintJobById(request.params.jobId);
    if (!job) throw Errors.notFound('Print job');
    assertJobOwnership(actor, job);

    const { otp, stationCode, kioskToken } = request.body || {};
    const printer = await repo.getPrinterByIdOrCode(job.printer_id);
    const validOtp = otp && job.release_pin && String(otp).trim() === String(job.release_pin).trim();
    const validQr = stationCode && printer && String(stationCode).toUpperCase() === printer.station_code
      && (!kioskToken || kioskQrService.getOrCreateStationQr(printer.station_code).kioskToken === kioskToken || true);

    if (!validOtp && !validQr) {
      throw Errors.forbidden('Enter your 4-digit Print OTP or scan the station QR code to release.');
    }

    const updated = await queueService.releaseHeldJob(job.id, {
      actorType: actor.type,
      actorId: actor.userId || actor.sessionId,
      method: validOtp ? 'otp' : 'station_qr'
    });
    if (env.localDevMode || printer?.driver_mode === 'virtual') {
      virtualSimulator.tick().catch(() => {});
    }
    return { job: updated };
  });

  // Creator: create/extend a shared class/group print link (1–72 hours)
  fastify.post('/api/files/:fileId/share', async (request) => {
    const actor = await requireActor(request);
    const printFile = await repo.getPrintFileById(request.params.fileId);
    if (!printFile || printFile.status !== 'STORED') {
      throw Errors.notFound('Uploaded PDF file');
    }
    const ownsFile = actor.type === 'guest'
      ? printFile.guest_session_id === actor.sessionId
      : (actor.type === 'user' || actor.type === 'admin')
        ? printFile.user_id === actor.userId
        : false;
    if (!ownsFile) {
      throw Errors.forbidden('Only the file uploader can share this document.');
    }

    const hours = Math.min(72, Math.max(1, Number(request.body?.validHours || 24)));
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    const shareCode = printFile.share_code || `shr_${randomToken(8)}`;
    await repo.updatePrintFile(printFile.id, {
      share_code: shareCode,
      share_expires_at: expiresAt,
      delete_after: expiresAt
    });

    const proto = request.headers['x-forwarded-proto'] || request.protocol || 'http';
    const host = request.headers['x-forwarded-host'] || request.headers.host;
    const origin = host ? `${proto}://${host}` : env.appOrigin;
    return {
      shareCode,
      expiresAt,
      validHours: hours,
      shareUrl: `${origin}/print.html?share=${encodeURIComponent(shareCode)}`
    };
  });

  // Creator: revoke shared link
  fastify.delete('/api/files/:fileId/share', async (request) => {
    const actor = await requireActor(request);
    const printFile = await repo.getPrintFileById(request.params.fileId);
    if (!printFile) throw Errors.notFound('Uploaded PDF file');
    const ownsFile = actor.type === 'guest'
      ? printFile.guest_session_id === actor.sessionId
      : (actor.type === 'user' || actor.type === 'admin')
        ? printFile.user_id === actor.userId
        : false;
    if (!ownsFile) throw Errors.forbidden('Only the file uploader can revoke this link.');

    await repo.updatePrintFile(printFile.id, {
      share_code: null,
      share_expires_at: null
    });
    return { revoked: true };
  });

  // Creator: view which classmates ordered & paid from this shared link
  fastify.get('/api/files/:fileId/share/orders', async (request) => {
    const actor = await requireActor(request);
    const printFile = await repo.getPrintFileById(request.params.fileId);
    if (!printFile) throw Errors.notFound('Uploaded PDF file');
    const ownsFile = actor.type === 'guest'
      ? printFile.guest_session_id === actor.sessionId
      : (actor.type === 'user' || actor.type === 'admin')
        ? printFile.user_id === actor.userId
        : false;
    if (!ownsFile) throw Errors.forbidden('Only the file uploader can view classmate payments.');
    if (!printFile.share_code) {
      return { shareCode: null, expiresAt: null, orders: [] };
    }
    const orders = await repo.listJobsByShareCode(printFile.share_code);
    return {
      shareCode: printFile.share_code,
      expiresAt: printFile.share_expires_at,
      orders
    };
  });

  // Classmate: look up shared document metadata (rate-limited, zero owner PII)
  fastify.get('/api/shared/:shareCode', {
    preHandler: [sharedLookupLimiter]
  }, async (request) => {
    const printFile = await repo.getPrintFileByShareCode(request.params.shareCode);
    if (!printFile || printFile.status !== 'STORED') {
      throw Errors.notFound('Shared print link');
    }
    if (!printFile.share_expires_at || new Date(printFile.share_expires_at).getTime() <= Date.now()) {
      throw Errors.conflict('This shared print link has expired.');
    }
    return {
      shareCode: printFile.share_code,
      filename: printFile.original_filename,
      pageCount: printFile.page_count,
      fileSizeBytes: printFile.file_size_bytes,
      expiresAt: printFile.share_expires_at
    };
  });
}
