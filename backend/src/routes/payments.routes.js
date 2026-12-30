import { Readable } from 'node:stream';
import { env } from '../config/env.js';
import { repo } from '../repositories/store.repository.js';
import { paymentService } from '../payments/payment.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';
import { MockPaymentProvider } from '../payments/providers/mock.provider.js';
import { UpiAuthorizedProvider } from '../payments/providers/upi-authorized.provider.js';
import { requireActor, requireAdmin, assertJobOwnership } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import { Errors } from '../utils/errors.js';
import { gmailObserverService } from '../payments/gmail-observer.service.js';

export async function paymentsRoutes(fastify) {
  const paymentLimiter = createRateLimiter({
    name: 'payment_create',
    limit: env.rateLimits.paymentPerMin,
    windowSeconds: 60,
    keyType: 'session'
  });

  // Create order-linked payment session
  fastify.post('/api/payments/sessions', {
    preHandler: [async (req) => { await requireActor(req); }, paymentLimiter]
  }, async (request) => {
    const actor = await requireActor(request);
    const { jobId, idempotencyKey } = request.body || {};
    const job = await repo.getPrintJobById(jobId);
    if (!job) throw Errors.notFound('Print job');
    assertJobOwnership(actor, job);

    // Paper sheet reservation check before taking payment
    const printer = await repo.getPrinterByIdOrCode(job.printer_id);
    if (printer) {
      const sheetsNeeded = Number(job.sheets_needed || job.selected_pages_count * (job.copies || 1) || 1);
      const reserved = await repo.getReservedSheetsForPrinter(printer.id);
      const paperSheets = Number(printer.paper_sheets ?? 500);
      const availableSheets = Math.max(0, paperSheets - reserved);
      if (sheetsNeeded > availableSheets) {
        throw Errors.conflict(
          `This station needs a paper refill (only ${availableSheets} sheets available). Please switch stations or wait for a refill.`
        );
      }
    }

    const payment = await paymentService.createPaymentSession({ job, idempotencyKey });
    const upiConfig = await paymentReconciliationService.getUpiCheckoutConfig();
    return {
      payment,
      upiConfig: {
        recipientName: upiConfig.recipientName,
        upiId: upiConfig.upiId,
        environment: upiConfig.environment,
        upiUri: upiConfig.environment === 'live' ? paymentReconciliationService.buildUpiDeepLink({ config: upiConfig, job }) : null
      }
    };
  });

  // Get payment status
  fastify.get('/api/payments/sessions/:paymentSessionId', async (request) => {
    const actor = await requireActor(request);
    const found = await repo.getPaymentWithJobBySessionId(request.params.paymentSessionId);
    if (!found?.payment || !found?.job) throw Errors.notFound('Payment session');

    const { payment, job } = found;
    assertJobOwnership(actor, job);
    const upiConfig = await paymentReconciliationService.getUpiCheckoutConfig();
    return {
      payment,
      job,
      upiConfig: {
        recipientName: upiConfig.recipientName,
        upiId: upiConfig.upiId,
        environment: upiConfig.environment,
        upiUri: upiConfig.environment === 'live' ? paymentReconciliationService.buildUpiDeepLink({ config: upiConfig, job }) : null
      }
    };
  });

  // Development & Testing Simulator Endpoint (opt-in, always disabled in production)
  fastify.post('/api/payments/sessions/:paymentSessionId/simulate', async (request) => {
    if (env.nodeEnv === 'production' || !env.allowMockPayments) {
      throw Errors.forbidden('Simulated payments are disabled in this environment.');
    }
    const actor = await requireActor(request);
    const found = await repo.getPaymentWithJobBySessionId(request.params.paymentSessionId);
    if (!found?.payment || !found?.job) throw Errors.notFound('Payment session');

    const { payment, job } = found;
    assertJobOwnership(actor, job);

    const { outcome = 'SUCCEEDED', delayMs = 0, amountPaiseOverride } = request.body || {};
    if (String(outcome).toUpperCase() === 'DELAYED' && Number(delayMs) > 0) {
      await new Promise((r) => setTimeout(r, Math.min(Number(delayMs), 5000)));
    }

    const result = await paymentService.simulateMockOutcome({
      paymentSessionId: payment.payment_session_id,
      outcome: String(outcome).toUpperCase() === 'DELAYED' ? 'SUCCEEDED' : outcome,
      amountPaiseOverride,
      existingPayment: payment
    });

    return result;
  });

  // Cross-device Demo Checkout: public lookup by unguessable paymentSessionId (no PDF/PII exposed)
  fastify.get('/api/payments/checkout/:paymentSessionId', async (request) => {
    const payment = await repo.getPaymentBySessionId(request.params.paymentSessionId);
    if (!payment) throw Errors.notFound('Payment session');
    const job = await repo.getPrintJobById(payment.job_id);
    if (!job) throw Errors.notFound('Print job');

    return {
      checkout: {
        paymentSessionId: payment.payment_session_id,
        orderCode: job.order_code,
        amountPaise: payment.amount_paise,
        currency: payment.currency,
        status: payment.status,
        expiresAt: payment.expires_at,
        isSimulated: payment.is_simulated,
        serverTime: new Date().toISOString()
      }
    };
  });

  // Cross-device Demo Checkout: simulate payment outcome by paymentSessionId
  fastify.post('/api/payments/checkout/:paymentSessionId/simulate', {
    preHandler: [paymentLimiter]
  }, async (request) => {
    if (env.nodeEnv === 'production' || !env.allowMockPayments) {
      throw Errors.forbidden('Simulated payments are disabled.');
    }
    const payment = await repo.getPaymentBySessionId(request.params.paymentSessionId);
    if (!payment) throw Errors.notFound('Payment session');

    const { outcome = 'SUCCEEDED', delayMs = 0, amountPaiseOverride } = request.body || {};
    if (String(outcome).toUpperCase() === 'DELAYED' && Number(delayMs) > 0) {
      await new Promise((r) => setTimeout(r, Math.min(Number(delayMs), 5000)));
    }

    return paymentService.simulateMockOutcome({
      paymentSessionId: payment.payment_session_id,
      outcome: String(outcome).toUpperCase() === 'DELAYED' ? 'SUCCEEDED' : outcome,
      amountPaiseOverride
    });
  });

  // Signed Webhook Endpoint (for provider callbacks)
  fastify.post('/api/payments/webhook', {
    preParsing: async (request, _reply, payload) => {
      const chunks = [];
      for await (const chunk of payload) {
        chunks.push(chunk);
      }
      const rawBuffer = Buffer.concat(chunks);
      request.rawBody = rawBuffer.toString('utf8');
      return Readable.from(rawBuffer);
    }
  }, async (request) => {
    const upiConfig = await paymentReconciliationService.getUpiCheckoutConfig();
    let provider = null;
    if (upiConfig.environment === 'live' && upiConfig.bankApprovedMerchant && env.allowLiveMerchant) {
      provider = new UpiAuthorizedProvider(upiConfig);
    } else if (env.nodeEnv !== 'production' && env.allowMockPayments) {
      provider = new MockPaymentProvider();
    } else {
      throw Errors.forbidden('Payment webhooks are disabled.');
    }

    const valid = await provider.verifyWebhookSignature(request.headers, request.rawBody ?? JSON.stringify(request.body || {}));
    if (!valid) {
      throw Errors.unauthorized('Invalid payment webhook signature.');
    }

    const { paymentSessionId, eventId, status, amountPaise, reason } = request.body || {};
    return paymentService.processPaymentEvent({
      paymentSessionId,
      eventId,
      status,
      amountPaise,
      reason,
      payload: request.body
    });
  });

  // Official Google OAuth 2.0 callback for dedicated test Gmail mailbox
  fastify.get('/api/admin/gmail/callback', async (request, reply) => {
    if (request.query?.error) {
      return reply.redirect('/admin/payments.html?gmail=denied');
    }
    const actor = await requireAdmin(request);
    const { code, state } = request.query || {};
    const adminId = gmailObserverService.verifyOAuthState(String(state || ''));
    if (!adminId || adminId !== actor.userId || !code) {
      throw Errors.unauthorized('Invalid or expired Gmail OAuth state.');
    }
    await gmailObserverService.exchangeCodeAndConnect(String(code));
    return reply.redirect('/admin/payments.html?gmail=connected');
  });
}
