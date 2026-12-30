import { env } from '../config/env.js';
import { repo } from '../repositories/store.repository.js';
import { requireAdmin } from '../middleware/admin.js';
import { queueService } from '../printing/queue.service.js';
import { virtualSimulator } from '../printing/simulator.service.js';
import { storageService } from '../services/storage.service.js';
import { runCleanupPass } from '../workers/cleanup.worker.js';
import { realtimeHub } from '../services/realtime.service.js';
import { kioskQrService } from '../services/kiosk-qr.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';
import { paymentService } from '../payments/payment.service.js';
import { gmailObserverService } from '../payments/gmail-observer.service.js';
import { verificationAdapter } from '../payments/verification.adapter.js';
import { Errors } from '../utils/errors.js';
import { sha256, randomToken } from '../utils/crypto.js';
import { createCalibrationTestPdfBuffer } from '../services/pdf.service.js';

export async function adminRoutes(fastify) {
  // All admin routes require explicit admin role
  fastify.addHook('preHandler', async (request) => {
    await requireAdmin(request);
  });

  // Database-driven dashboard metrics (never fabricated)
  fastify.get('/api/admin/stats', async () => {
    const [jobs, printers, payments] = await Promise.all([
      repo.listPrintJobs({ limit: 500 }),
      repo.listPrinters({ includeDisabled: true }),
      repo.listPayments(500)
    ]);

    const totalJobs = jobs.length;
    const completedJobs = jobs.filter((j) => j.status === 'COMPLETED').length;
    const failedJobs = jobs.filter((j) => ['FAILED', 'REVIEW_REQUIRED'].includes(j.status)).length;
    const activeQueueCount = jobs.filter((j) => ['QUEUED', 'ASSIGNED', 'PRINTING'].includes(j.status)).length;
    const availablePrinters = printers.filter((p) => p.is_enabled && p.status === 'online').length;
    const simulatedRevenuePaise = payments
      .filter((p) => p.status === 'SUCCEEDED' && p.is_simulated)
      .reduce((sum, p) => sum + p.amount_paise, 0);

    const lowSupplyAlerts = printers
      .filter((p) => p.is_enabled && (Number(p.paper_level) < 20 || Number(p.toner_level) < 20))
      .map((p) => ({
        printerId: p.id,
        stationCode: p.station_code,
        name: p.name,
        paperLevel: Number(p.paper_level),
        tonerLevel: Number(p.toner_level),
        level: (Number(p.paper_level) < 10 || Number(p.toner_level) < 10) ? 'critical' : 'warning'
      }));

    const dayKey = (iso) => {
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
    };
    const now = new Date();
    const dailyMap = new Map();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      const key = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
      dailyMap.set(key, { date: key, label, revenuePaise: 0, jobsCount: 0 });
    }

    const weeklyBuckets = [];
    for (let w = 3; w >= 0; w--) {
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - w * 7 + 1));
      const start = new Date(end.getTime() - 7 * 86400 * 1000);
      const label = w === 0 ? 'This wk' : `${w}w ago`;
      weeklyBuckets.push({ label, startMs: start.getTime(), endMs: end.getTime(), revenuePaise: 0, jobsCount: 0 });
    }

    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const stationStats = new Map(
      printers.map((p) => [
        p.id,
        { stationCode: p.station_code, name: p.name, jobsCount: 0, pagesCount: 0, revenuePaise: 0 }
      ])
    );

    let bwJobs = 0;
    let colorJobs = 0;
    let autoJobs = 0;
    let bwPages = 0;
    let colorPages = 0;

    for (const j of jobs) {
      const k = dayKey(j.created_at);
      if (k && dailyMap.has(k)) dailyMap.get(k).jobsCount += 1;
      const tMs = new Date(j.created_at).getTime();
      for (const wb of weeklyBuckets) {
        if (tMs >= wb.startMs && tMs < wb.endMs) {
          wb.jobsCount += 1;
          break;
        }
      }

      const copies = Number(j.copies || 1);
      const pages = Number(j.selected_pages_count || 0) * copies;
      const st = stationStats.get(j.printer_id);
      if (st) {
        st.jobsCount += 1;
        st.pagesCount += pages;
      }

      if (j.color_mode === 'color') {
        colorJobs += 1;
        colorPages += pages;
      } else if (j.color_mode === 'auto') {
        autoJobs += 1;
        colorPages += Number(j.color_pages_count || 0) * copies;
        bwPages += Number(j.bw_pages_count || 0) * copies;
      } else {
        bwJobs += 1;
        bwPages += pages;
      }
    }

    for (const p of payments) {
      if (p.status !== 'SUCCEEDED') continue;
      const amt = Number(p.amount_paise || 0);
      const ts = p.confirmed_at || p.created_at;
      const k = dayKey(ts);
      if (k && dailyMap.has(k)) dailyMap.get(k).revenuePaise += amt;
      const tMs = new Date(ts).getTime();
      for (const wb of weeklyBuckets) {
        if (tMs >= wb.startMs && tMs < wb.endMs) {
          wb.revenuePaise += amt;
          break;
        }
      }
      const linkedJob = jobById.get(p.job_id);
      if (linkedJob && stationStats.has(linkedJob.printer_id)) {
        stationStats.get(linkedJob.printer_id).revenuePaise += amt;
      }
    }

    const analytics = {
      dailyRevenue: Array.from(dailyMap.values()),
      weeklyRevenue: weeklyBuckets.map(({ label, revenuePaise, jobsCount }) => ({ label, revenuePaise, jobsCount })),
      busiestStations: Array.from(stationStats.values()).sort((a, b) => b.jobsCount - a.jobsCount || b.revenuePaise - a.revenuePaise),
      colorSplit: { bwJobs, colorJobs, autoJobs, bwPages, colorPages },
      supplyUsage: printers
        .filter((p) => p.is_enabled)
        .map((p) => ({
          stationCode: p.station_code,
          name: p.name,
          paperLevel: Number(p.paper_level ?? 100),
          tonerLevel: Number(p.toner_level ?? 100)
        }))
    };

    return {
      totalJobs,
      completedJobs,
      failedJobs,
      activeQueueCount,
      availablePrinters,
      totalPrinters: printers.length,
      simulatedRevenuePaise,
      lowSupplyAlerts,
      analytics,
      maintenanceMode: await repo.getSetting('maintenance_mode')
    };
  });

  // Filtered, paginated, searchable jobs list
  fastify.get('/api/admin/jobs', async (request) => {
    const { status, printerId, search, fromDate, toDate, page = 1, pageSize = 20 } = request.query || {};
    let jobs = await repo.listPrintJobs({ printerId, status, limit: 500 });

    if (search) {
      const q = String(search).toLowerCase();
      jobs = jobs.filter((j) =>
        j.order_code.toLowerCase().includes(q) ||
        j.document_name.toLowerCase().includes(q)
      );
    }
    if (fromDate) {
      const fromMs = new Date(fromDate).getTime();
      jobs = jobs.filter((j) => new Date(j.created_at).getTime() >= fromMs);
    }
    if (toDate) {
      const toMs = new Date(toDate).getTime();
      jobs = jobs.filter((j) => new Date(j.created_at).getTime() <= toMs);
    }

    const total = jobs.length;
    const start = (Number(page) - 1) * Number(pageSize);
    const items = jobs.slice(start, start + Number(pageSize));
    return { items, total, page: Number(page), pageSize: Number(pageSize) };
  });

  // CSV Export of print jobs
  fastify.get('/api/admin/jobs/export.csv', async (request, reply) => {
    const jobs = await repo.listPrintJobs({ limit: 1000 });
    const header = 'order_code,status,document_name,pages,copies,color_mode,paper_size,duplex,total_paise,created_at\n';
    const sanitizeCsvCell = (val) => {
      const str = String(val ?? '');
      const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const rows = jobs.map((j) =>
      [
        j.order_code,
        j.status,
        sanitizeCsvCell(j.document_name),
        j.selected_pages_count,
        j.copies,
        j.color_mode,
        j.paper_size,
        j.duplex,
        j.total_amount_paise,
        j.created_at
      ].join(',')
    ).join('\n');

    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="printora-jobs.csv"');
    return reply.send(header + rows);
  });

  // Resolve REVIEW_REQUIRED or FAILED job (REQUEUE to reprint, COMPLETED, or CANCELLED)
  fastify.post('/api/admin/jobs/:jobId/resolve', async (request) => {
    const actor = await requireAdmin(request);
    const { resolution } = request.body || {}; // 'REQUEUE' | 'COMPLETED' | 'CANCELLED' | 'FAILED'
    if (!['REQUEUE', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(resolution)) {
      throw Errors.unsupportedOption('Resolution must be REQUEUE, COMPLETED, CANCELLED, or FAILED.');
    }

    const targetStatus = resolution === 'REQUEUE' ? 'QUEUED' : resolution;
    const extraUpdates = resolution === 'REQUEUE'
      ? { failure_reason: null, lease_token: null, pages_printed: 0, queued_at: new Date().toISOString() }
      : { lease_token: null };

    const job = await queueService.transitionState(request.params.jobId, targetStatus, {
      actorType: 'admin',
      actorId: actor.userId,
      message: `Admin resolved review job as ${resolution}`,
      extraUpdates
    });

    if (['COMPLETED', 'CANCELLED'].includes(targetStatus)) {
      const file = await repo.getPrintFileByJobId(job.id);
      if (file && file.status === 'STORED') {
        await storageService.deleteTempPdf(file.storage_path).catch(() => {});
        await repo.updatePrintFile(file.id, { status: 'DELETED', deleted_at: new Date().toISOString() });
      }
    }

    // Clear printer error state if no unresolved failures remain
    const remaining = await repo.listPrintJobs({ printerId: job.printer_id, limit: 100 });
    const stillBlocked = remaining.some((j) => ['FAILED', 'REVIEW_REQUIRED'].includes(j.status));
    if (!stillBlocked) {
      const printer = await repo.getPrinterByIdOrCode(job.printer_id);
      if (printer && printer.status === 'error') {
        const updatedPrinter = await repo.updatePrinter(printer.id, {
          status: 'online',
          status_message: 'Ready to print',
          active_lease_job_id: null,
          lease_expires_at: null
        });
        realtimeHub.broadcast('printer.updated', updatedPrinter, { public: true });
      }
    }

    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'job.resolve_review',
      resource_type: 'print_job',
      resource_id: job.id,
      ip_hash: sha256(request.ip || ''),
      details: { resolution }
    });
    return { job };
  });

  // Printers & Virtual Printer Simulator Controls
  fastify.get('/api/admin/printers', async (request) => {
    const [printers, reservedMap] = await Promise.all([
      repo.listPrinters({ includeDisabled: true }),
      repo.getReservedSheetsMap()
    ]);
    const proto = request.headers['x-forwarded-proto'] || request.protocol || 'http';
    const host = request.headers['x-forwarded-host'] || request.headers.host;
    const origin = host ? `${proto}://${host}` : env.appOrigin;
    return {
      printers: printers.map((p) => {
        const paperSheets = Number(p.paper_sheets ?? 500);
        const reserved = reservedMap.get(p.id) || 0;
        return {
          ...p,
          paperSheets,
          paperCapacitySheets: Number(p.paper_capacity_sheets ?? 500),
          availableSheets: Math.max(0, paperSheets - reserved),
          qr: kioskQrService.getOrCreateStationQr(p.station_code, origin)
        };
      })
    };
  });

  fastify.post('/api/admin/printers/:printerId/control', async (request) => {
    const actor = await requireAdmin(request);
    const printer = await repo.getPrinterByIdOrCode(request.params.printerId);
    if (!printer) throw Errors.notFound('Printer');

    const { action, sheets } = request.body || {};
    let updated = printer;

    if (action === 'set_online') {
      updated = await repo.updatePrinter(printer.id, { status: 'online', status_message: 'Ready to print', active_lease_job_id: null });
    } else if (action === 'set_offline') {
      updated = await repo.updatePrinter(printer.id, { status: 'offline', status_message: 'Taken offline by admin' });
    } else if (action === 'refill_paper') {
      const cap = Math.max(1, Number(printer.paper_capacity_sheets ?? 500));
      const targetSheets = sheets !== undefined && Number(sheets) > 0 ? Math.round(Number(sheets)) : cap;
      const nextCap = Math.max(cap, targetSheets);
      updated = await repo.updatePrinter(printer.id, {
        paper_sheets: targetSheets,
        paper_capacity_sheets: nextCap,
        paper_level: Math.min(100, Math.round((targetSheets / nextCap) * 100)),
        status: 'online',
        status_message: 'Paper refilled'
      });
    } else if (action === 'clear_jam') {
      updated = await repo.updatePrinter(printer.id, { status: 'online', status_message: 'Jam cleared; ready', active_lease_job_id: null });
    } else if (['paper_empty', 'paper_jam', 'connection_failure'].includes(action)) {
      virtualSimulator.injectFault(printer.id, action);
    }

    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: `printer.control.${action}`,
      resource_type: 'printer',
      resource_id: printer.id,
      ip_hash: sha256(request.ip || '')
    });

    realtimeHub.broadcast('printer.updated', updated, { public: true });
    return { printer: updated };
  });

  // Rotate / generate station-specific printer agent token (returned once, stored as SHA-256 hash)
  fastify.post('/api/admin/printers/:printerId/rotate-token', async (request) => {
    const actor = await requireAdmin(request);
    const printer = await repo.getPrinterByIdOrCode(request.params.printerId);
    if (!printer) throw Errors.notFound('Printer');

    const plainToken = `pnt_${randomToken(24)}`;
    await repo.updatePrinter(printer.id, {
      agent_token_hash: sha256(plainToken)
    });

    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'printer.rotate_agent_token',
      resource_type: 'printer',
      resource_id: printer.id,
      ip_hash: sha256(request.ip || '')
    });

    return {
      stationCode: printer.station_code,
      agentToken: plainToken,
      note: 'Store this token in the Raspberry Pi agent environment. It will not be shown again.'
    };
  });

  // Remote Printer Self-Test Page (Admin)
  fastify.post('/api/admin/printers/:printerId/test-page', async (request) => {
    const actor = await requireAdmin(request);
    const printer = await repo.getPrinterByIdOrCode(request.params.printerId);
    if (!printer) throw Errors.notFound('Printer');

    const pdfBuffer = await createCalibrationTestPdfBuffer({
      stationCode: printer.station_code,
      printerName: printer.name
    });
    const ttlMinutes = Number((await repo.getSetting('temp_file_ttl_minutes')) ?? env.tempFileTtlMinutes);
    const deleteAfter = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
    const storagePath = `temp/${actor.userId}/${randomToken(12)}.pdf`;

    await storageService.uploadTempPdf(storagePath, pdfBuffer);

    const printFile = await repo.createPrintFile({
      job_id: null,
      user_id: actor.userId,
      guest_session_id: null,
      storage_bucket: env.supabaseStorageBucket,
      storage_path: storagePath,
      original_filename: `test-page-${printer.station_code}.pdf`,
      mime_type: 'application/pdf',
      file_size_bytes: pdfBuffer.length,
      sha256_hash: sha256(pdfBuffer),
      page_count: 1,
      delete_after: deleteAfter
    });

    const now = new Date().toISOString();
    const orderCode = `TEST-${randomToken(3).toUpperCase()}`;
    const job = await repo.createPrintJob({
      order_code: orderCode,
      printer_id: printer.id,
      user_id: actor.userId,
      guest_session_id: null,
      status: 'QUEUED',
      queued_at: now,
      document_name: printFile.original_filename,
      total_pdf_pages: 1,
      page_range: 'all',
      selected_pages_count: 1,
      copies: 1,
      color_mode: printer.capabilities?.supports_color ? 'color' : 'bw',
      paper_size: 'A4',
      duplex: false,
      sheets_needed: 1,
      unit_price_paise: 0,
      total_amount_paise: 0
    });

    await repo.updatePrintFile(printFile.id, { job_id: job.id });
    await queueService.recalculateQueuePositions(printer.id);
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'printer.test_page',
      resource_type: 'printer',
      resource_id: printer.id,
      ip_hash: sha256(request.ip || ''),
      details: { jobId: job.id, orderCode }
    });

    realtimeHub.broadcast('queue.updated', { printerId: printer.id }, { public: true });
    if (env.localDevMode || printer.driver_mode === 'virtual') {
      virtualSimulator.tick().catch(() => {});
    }

    return { job, orderCode };
  });

  // Payments history
  fastify.get('/api/admin/payments', async () => {
    const payments = await repo.listPayments(200);
    return { payments };
  });

  // Resolve REVIEW_REQUIRED / AMOUNT_MISMATCH payment (e.g. mark refunded/resolved)
  fastify.post('/api/admin/payments/:paymentId/resolve', async (request) => {
    const actor = await requireAdmin(request);
    const payment = await repo.getPaymentById(request.params.paymentId);
    if (!payment) throw Errors.notFound('Payment');
    if (!['REVIEW_REQUIRED', 'AMOUNT_MISMATCH'].includes(payment.status)) {
      throw Errors.conflict(`Payment in status ${payment.status} does not require review resolution.`);
    }
    const { resolution = 'REFUNDED', note = 'Resolved by admin' } = request.body || {};
    const nextStatus = ['REFUNDED', 'FAILED'].includes(resolution) ? resolution : 'REFUNDED';
    const updated = await repo.updatePayment(payment.id, {
      status: nextStatus,
      slot_status: 'DONE',
      queue_position: null,
      failure_reason: `${payment.failure_reason || ''} [Resolved: ${note}]`.trim()
    });
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'payment.resolve_review',
      resource_type: 'payment',
      resource_id: payment.id,
      ip_hash: sha256(request.ip || ''),
      details: { resolution: nextStatus, note }
    });
    realtimeHub.broadcast('payment.updated', { payment: updated, jobId: payment.job_id }, { public: false });
    return { payment: updated };
  });

  // Configurable UPI checkout settings
  fastify.get('/api/admin/upi-config', async () => {
    const config = await paymentReconciliationService.getUpiCheckoutConfig();
    return { config };
  });

  fastify.put('/api/admin/upi-config', async (request) => {
    const actor = await requireAdmin(request);
    const config = await paymentReconciliationService.updateUpiCheckoutConfig(request.body || {}, actor.userId);
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'upi_config.update',
      resource_type: 'system_settings',
      resource_id: 'upi_checkout_config',
      details: { environment: config.environment, upiId: config.upiId }
    });
    return { config };
  });

  // Configurable payment settings
  fastify.get('/api/admin/payment-settings', async () => {
    const settings = await paymentReconciliationService.getPaymentSettings();
    return { settings };
  });

  fastify.put('/api/admin/payment-settings', async (request) => {
    const actor = await requireAdmin(request);
    const settings = await paymentReconciliationService.updatePaymentSettings(request.body || {}, actor.userId);
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'payment_settings.update',
      resource_type: 'system_settings',
      resource_id: 'payment_settings',
      details: settings
    });
    return { settings };
  });

  // Synthetic transaction observation & reconciliation
  fastify.get('/api/admin/reconciliation', async () => {
    const transactions = await paymentReconciliationService.listSyntheticTransactions(150);
    return { transactions };
  });

  fastify.post('/api/admin/reconciliation/observe', async (request) => {
    const actor = await requireAdmin(request);
    const { transactionId, observedAmountPaise, source, paymentSessionId } = request.body || {};
    const result = await paymentReconciliationService.observeAndReconcile(
      { transactionId, observedAmountPaise, source, paymentSessionId },
      (evt) => paymentService.processPaymentEvent(evt)
    );
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'payment.reconcile_synthetic',
      resource_type: 'synthetic_transaction',
      resource_id: transactionId,
      details: { reconciliationStatus: result.reconciliationStatus, observedAmountPaise }
    });
    return result;
  });

  // Gmail Test-Mailbox Observer (OAuth 2.0 + Gmail API) & Health Indicators
  fastify.get('/api/admin/gmail/status', async () => {
    const [token, settings, printers] = await Promise.all([
      gmailObserverService.getTokenRecord(),
      gmailObserverService.getGmailSettings(),
      repo.listPrinters({ includeDisabled: false })
    ]);
    const onlinePrinters = printers.filter((p) => p.status === 'online').length;
    return {
      configured: Boolean(env.gmail.clientId && env.gmail.clientSecret),
      connected: Boolean(token?.access_token),
      mailboxEmail: token?.mailbox_email || null,
      settings,
      health: {
        database: env.localDevMode ? 'local_mode' : 'connected',
        gmailOAuth: token?.access_token ? 'connected' : (env.gmail.clientId ? 'ready' : 'not_configured'),
        verification: verificationAdapter.getHealth(),
        virtualPrintersOnline: onlinePrinters
      }
    };
  });

  fastify.put('/api/admin/gmail/settings', async (request) => {
    const actor = await requireAdmin(request);
    const settings = await gmailObserverService.updateGmailSettings(request.body || {}, actor.userId);
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'gmail_settings.update',
      resource_type: 'system_settings',
      resource_id: 'gmail_observer_settings',
      details: settings
    });
    return { settings };
  });

  fastify.get('/api/admin/gmail/auth-url', async (request) => {
    const actor = await requireAdmin(request);
    const url = gmailObserverService.getAuthorizationUrl(actor.userId);
    return { url };
  });

  fastify.post('/api/admin/gmail/poll', async () => {
    return gmailObserverService.pollTestMailbox((evt) => paymentService.processPaymentEvent(evt));
  });

  fastify.post('/api/admin/gmail/ingest-sample', async (request) => {
    return gmailObserverService.ingestEmailMessage(request.body || {}, (evt) => paymentService.processPaymentEvent(evt));
  });

  fastify.get('/api/admin/gmail/observations', async () => {
    const observations = await gmailObserverService.listObservations(150);
    return { observations };
  });

  fastify.post('/api/admin/gmail/observations/:id/reconcile', async (request) => {
    const actor = await requireAdmin(request);
    const { decision = 'APPROVE', verificationNote = '' } = request.body || {};
    const res = await gmailObserverService.reconcileObservation(
      request.params.id,
      { decision, adminId: actor.userId, verificationNote },
      (evt) => paymentService.processPaymentEvent(evt)
    );
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: `gmail.reconcile.${decision.toLowerCase()}`,
      resource_type: 'gmail_observation',
      resource_id: request.params.id
    });
    return res;
  });

  // Pricing configuration
  fastify.put('/api/admin/pricing', async (request) => {
    const actor = await requireAdmin(request);
    const { paperSize, colorMode, duplex, pricePerPagePaise, isActive = true } = request.body || {};
    const rule = await repo.upsertPricingRule({
      paper_size: paperSize,
      color_mode: colorMode,
      duplex: Boolean(duplex),
      price_per_page_paise: Number(pricePerPagePaise),
      is_active: Boolean(isActive),
      updated_by: actor.userId
    });
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'pricing.update',
      resource_type: 'pricing_rule',
      resource_id: rule.id,
      details: { paperSize, colorMode, duplex, pricePerPagePaise }
    });
    return { rule };
  });

  // Maintenance mode & settings
  fastify.put('/api/admin/settings/maintenance', async (request) => {
    const actor = await requireAdmin(request);
    const { enabled, message = '' } = request.body || {};
    const setting = await repo.setSetting('maintenance_mode', { enabled: Boolean(enabled), message }, actor.userId);
    await repo.addAuditLog({
      actor_type: 'admin',
      actor_id: actor.userId,
      action: 'settings.maintenance_update',
      resource_type: 'system_settings',
      resource_id: 'maintenance_mode',
      ip_hash: sha256(request.ip || ''),
      details: { enabled: Boolean(enabled), message }
    });
    realtimeHub.broadcast('system.maintenance', setting.value, { public: true });
    return { setting };
  });

  // Trigger manual document cleanup & report status
  fastify.post('/api/admin/cleanup', async () => {
    const result = await runCleanupPass();
    return result;
  });

  // Audit logs
  fastify.get('/api/admin/logs', async () => {
    const logs = await repo.listAuditLogs(150);
    return { logs };
  });
}
