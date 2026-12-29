import { env } from '../config/env.js';
import { getSupabaseAdmin } from '../config/supabase.js';
import { repo } from '../repositories/store.repository.js';
import { MockPaymentProvider } from './providers/mock.provider.js';
import { UpiAuthorizedProvider } from './providers/upi-authorized.provider.js';
import { Errors } from '../utils/errors.js';
import { generateReceiptNumber, randomToken } from '../utils/crypto.js';
import { queueService } from '../printing/queue.service.js';
import { virtualSimulator } from '../printing/simulator.service.js';
import { realtimeHub } from '../services/realtime.service.js';
import { paymentReconciliationService } from './reconciliation.service.js';

function getProvider(upiConfig) {
  if (upiConfig?.environment === 'live' && upiConfig?.bankApprovedMerchant && env.allowLiveMerchant) {
    return new UpiAuthorizedProvider(upiConfig);
  }
  if (env.paymentProvider === 'mock') {
    if (!env.allowMockPayments) {
      throw Errors.forbidden('Simulated payments are disabled in this environment.');
    }
    return new MockPaymentProvider();
  }
  throw Errors.forbidden('Real-money payment providers are disabled until institutional approval.');
}

export const paymentService = {
  async createPaymentSession({ job, idempotencyKey }) {
    if (!['VALIDATED', 'AWAITING_PAYMENT'].includes(job.status)) {
      throw Errors.conflict(`Cannot initiate payment for job in status ${job.status}.`);
    }

    const [settings, upiConfig] = await Promise.all([
      paymentReconciliationService.getPaymentSettings(),
      paymentReconciliationService.getUpiCheckoutConfig()
    ]);
    if (!settings.allowMockPayments && upiConfig.environment !== 'live') {
      throw Errors.forbidden('Simulated payments are disabled in this environment.');
    }

    const provider = getProvider(upiConfig);
    const paymentSessionId = `ps_${randomToken(12)}`;
    const sessionMeta = await provider.createSession({
      paymentSessionId,
      orderCode: job.order_code,
      amountPaise: job.total_amount_paise,
      currency: 'INR',
      expiresAt: new Date(Date.now() + settings.sessionTtlMinutes * 60 * 1000).toISOString()
    });

    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().rpc('create_payment_session_tx', {
        p_job_id: job.id,
        p_payment_session_id: paymentSessionId,
        p_provider: provider.name,
        p_provider_reference: sessionMeta.providerReference,
        p_is_simulated: sessionMeta.isSimulated,
        p_idempotency_key: idempotencyKey || '',
        p_ttl_minutes: settings.sessionTtlMinutes,
        p_exclusive_slot: settings.fifoExclusiveSlot
      });
      if (error) {
        if (error.message?.startsWith('MAINTENANCE_MODE:')) throw Errors.maintenanceMode(error.message.split(':')[1]);
        if (error.message?.startsWith('CONFLICT:')) throw Errors.conflict(error.message.split(':')[1]);
        if (error.message?.startsWith('NOT_FOUND:')) throw Errors.notFound('Print job');
        throw error;
      }
      if (data?.job?.status === 'AWAITING_PAYMENT') {
        realtimeHub.broadcast('job.updated', data.job, {
          userId: data.job.user_id,
          guestSessionId: data.job.guest_session_id
        });
      }
      realtimeHub.broadcast('payment.queue_updated', {}, { public: false });
      return data.payment;
    }

    const maintenance = await repo.getSetting('maintenance_mode', { bypassCache: true });
    if (maintenance?.enabled) {
      throw Errors.maintenanceMode(maintenance.message || 'Maintenance mode is active.');
    }

    // Return existing non-expired pending payment for idempotency
    const existing = await repo.getPaymentByJobId(job.id);
    if (existing && existing.status === 'PENDING' && new Date(existing.expires_at).getTime() > Date.now()) {
      return existing;
    }

    const expiresAt = new Date(Date.now() + settings.sessionTtlMinutes * 60 * 1000).toISOString();

    const payment = await repo.createPayment({
      payment_session_id: paymentSessionId,
      job_id: job.id,
      provider: provider.name,
      provider_reference: sessionMeta.providerReference,
      amount_paise: job.total_amount_paise,
      currency: 'INR',
      status: 'PENDING',
      is_simulated: sessionMeta.isSimulated,
      idempotency_key: idempotencyKey || null,
      expires_at: expiresAt
    });

    await paymentReconciliationService.recalculateFifoQueue();
    const updatedPayment = await repo.getPaymentBySessionId(paymentSessionId);

    if (job.status === 'VALIDATED') {
      await queueService.transitionState(job.id, 'AWAITING_PAYMENT', {
        actorType: 'payment',
        actorId: paymentSessionId,
        message: 'Awaiting simulated payment confirmation'
      });
    }

    return updatedPayment || payment;
  },

  async processPaymentEvent({ paymentSessionId, eventId, status, amountPaise, reason, payload = {}, existingPayment = null }) {
    const payment = existingPayment || await repo.getPaymentBySessionId(paymentSessionId);
    if (!payment) throw Errors.notFound('Payment session');

    // Prevent mock events from ever affecting non-simulated live orders
    if (!payment.is_simulated && env.paymentProvider === 'mock') {
      throw Errors.forbidden('Mock payment events cannot affect live orders.');
    }

    if (!env.localDevMode) {
      const settings = await paymentReconciliationService.getPaymentSettings();
      const { data, error } = await getSupabaseAdmin().rpc('confirm_payment_and_enqueue_tx', {
        p_payment_session_id: paymentSessionId,
        p_event_id: eventId,
        p_status: status,
        p_amount_paise: Number(amountPaise),
        p_reason: reason || null,
        p_receipt_number: generateReceiptNumber(),
        p_exclusive_slot: settings.fifoExclusiveSlot,
        p_payload: payload || {}
      });
      if (error) {
        if (error.message?.startsWith('NOT_FOUND:')) throw Errors.notFound('Payment session');
        throw error;
      }

      if (!data.duplicate) {
        realtimeHub.broadcast('payment.updated', { payment: data.payment, job: data.job }, {
          userId: data.job?.user_id,
          guestSessionId: data.job?.guest_session_id
        });
        realtimeHub.broadcast('job.updated', data.job, {
          userId: data.job?.user_id,
          guestSessionId: data.job?.guest_session_id
        });
        realtimeHub.broadcast('payment.queue_updated', {}, { public: false });
        if (data.payment?.status === 'SUCCEEDED' && !process.env.NODE_TEST_CONTEXT) {
          virtualSimulator.tick().catch(() => {});
        }
      }
      return data;
    }

    // Idempotent event check
    const { duplicate } = await repo.recordPaymentEventIdempotent({
      payment_id: payment.id,
      event_id: eventId,
      event_type: `payment.${String(status).toLowerCase()}`,
      amount_paise: amountPaise,
      status,
      payload
    });

    if (duplicate) {
      return { duplicate: true, payment, job: await repo.getPrintJobById(payment.job_id) };
    }

    // If already succeeded, prevent duplicate confirmation
    if (payment.status === 'SUCCEEDED') {
      return { duplicate: true, payment, job: await repo.getPrintJobById(payment.job_id) };
    }

    // Check expiry
    if (status === 'EXPIRED' || (new Date(payment.expires_at).getTime() < Date.now() && status === 'SUCCEEDED')) {
      const updated = await repo.updatePayment(payment.id, {
        status: 'EXPIRED',
        failure_reason: reason || 'Payment session expired.'
      });
      await queueService.transitionState(payment.job_id, 'EXPIRED', {
        actorType: 'payment',
        actorId: paymentSessionId,
        message: 'Payment session expired'
      });
      await paymentReconciliationService.recalculateFifoQueue();
      return { duplicate: false, payment: updated, job: await repo.getPrintJobById(payment.job_id) };
    }

    // Check amount mismatch
    if (status === 'AMOUNT_MISMATCH' || (status === 'SUCCEEDED' && Number(amountPaise) !== Number(payment.amount_paise))) {
      const updated = await repo.updatePayment(payment.id, {
        status: 'AMOUNT_MISMATCH',
        failure_reason: reason || `Expected ${payment.amount_paise} paise, received ${amountPaise} paise.`
      });
      await queueService.transitionState(payment.job_id, 'REVIEW_REQUIRED', {
        actorType: 'payment',
        actorId: paymentSessionId,
        message: 'Payment amount mismatch flagged for review'
      });
      return { duplicate: false, payment: updated, job: await repo.getPrintJobById(payment.job_id) };
    }

    if (status === 'FAILED') {
      const updated = await repo.updatePayment(payment.id, {
        status: 'FAILED',
        failure_reason: reason || 'Payment failed.'
      });
      const job = await repo.getPrintJobById(payment.job_id);
      await repo.createNotification({
        user_id: job.user_id,
        guest_session_id: job.guest_session_id,
        job_id: job.id,
        category: 'ERROR',
        code: 'PAYMENT_FAILED',
        title: 'Payment failed',
        message: updated.failure_reason,
        dedup_key: `pay_fail_${payment.id}`
      });
      realtimeHub.broadcast('payment.updated', { payment: updated, jobId: job.id }, {
        userId: job.user_id,
        guestSessionId: job.guest_session_id
      });
      await paymentReconciliationService.recalculateFifoQueue();
      return { duplicate: false, payment: updated, job };
    }

    if (status === 'SUCCEEDED') {
      const currentJob = await repo.getPrintJobById(payment.job_id);
      if (!currentJob || !['VALIDATED', 'AWAITING_PAYMENT'].includes(currentJob.status)) {
        const reviewPay = await repo.updatePayment(payment.id, {
          status: 'REVIEW_REQUIRED',
          slot_status: 'DONE',
          queue_position: null,
          failure_reason: `Payment received for job in status ${currentJob?.status || 'UNKNOWN'}; refund or manual review required.`
        });
        if (currentJob) {
          await repo.createNotification({
            user_id: currentJob.user_id,
            guest_session_id: currentJob.guest_session_id,
            job_id: currentJob.id,
            category: 'WARNING',
            code: 'PAYMENT_REVIEW_REQUIRED',
            title: 'Refund or review required',
            message: `Payment received for order ${currentJob.order_code} (${currentJob.status}). No print was queued.`,
            dedup_key: `pay_rev_${payment.id}`
          });
        }
        await paymentReconciliationService.recalculateFifoQueue();
        return { duplicate: false, payment: reviewPay, job: currentJob };
      }

      const updatedPayment = await repo.updatePayment(payment.id, {
        status: 'SUCCEEDED',
        confirmed_at: new Date().toISOString()
      });

      const queuedJob = await queueService.enqueuePaidJob(payment.job_id, paymentSessionId);

      // Issue printable receipt
      const isDemoObserved = Boolean(payload?.demoObserved);
      await repo.createReceipt({
        receipt_number: generateReceiptNumber(),
        job_id: queuedJob.id,
        payment_id: updatedPayment.id,
        amount_paise: updatedPayment.amount_paise,
        is_simulated: updatedPayment.is_simulated,
        summary_json: {
          orderCode: queuedJob.order_code,
          documentName: queuedJob.document_name,
          pages: queuedJob.selected_pages_count,
          copies: queuedJob.copies,
          colorMode: queuedJob.color_mode,
          paperSize: queuedJob.paper_size,
          duplex: queuedJob.duplex,
          amountPaise: updatedPayment.amount_paise,
          isSimulated: updatedPayment.is_simulated,
          statusLabel: isDemoObserved ? 'Payment observed — demo mode' : (updatedPayment.is_simulated ? 'Demo payment' : 'Verified payment')
        }
      });

      await repo.createNotification({
        user_id: queuedJob.user_id,
        guest_session_id: queuedJob.guest_session_id,
        job_id: queuedJob.id,
        category: 'SUCCESS',
        code: 'PAYMENT_CONFIRMED',
        title: isDemoObserved ? 'Payment observed — demo mode' : 'Payment confirmed',
        message: `Order ${queuedJob.order_code} added to print queue at position #${queuedJob.queue_position}.`,
        dedup_key: `pay_ok_${updatedPayment.id}`
      });

      realtimeHub.broadcast('payment.updated', { payment: updatedPayment, job: queuedJob }, {
        userId: queuedJob.user_id,
        guestSessionId: queuedJob.guest_session_id
      });

      await paymentReconciliationService.recalculateFifoQueue();
      // Automatically trigger virtual printer tick when payment is confirmed
      if (!process.env.NODE_TEST_CONTEXT) {
        virtualSimulator.tick().catch(() => {});
      }
      return { duplicate: false, payment: updatedPayment, job: queuedJob };
    }

    return { duplicate: false, payment, job: await repo.getPrintJobById(payment.job_id) };
  },

  async simulateMockOutcome({ paymentSessionId, outcome, amountPaiseOverride, existingPayment = null }) {
    if (!env.allowMockPayments) {
      throw Errors.forbidden('Simulated payments are disabled.');
    }
    const payment = existingPayment || await repo.getPaymentBySessionId(paymentSessionId);
    if (!payment) throw Errors.notFound('Payment session');

    const provider = new MockPaymentProvider();
    const normalized = String(outcome || 'SUCCEEDED').toUpperCase();

    if (normalized === 'DUPLICATE') {
      const first = await provider.simulateOutcome({ payment, outcome: 'SUCCEEDED' });
      await this.processPaymentEvent({
        paymentSessionId,
        eventId: first.eventId,
        status: first.status,
        amountPaise: first.amountPaise,
        reason: first.reason,
        existingPayment: payment
      });
      // Replay exact same eventId to verify idempotency
      return this.processPaymentEvent({
        paymentSessionId,
        eventId: first.eventId,
        status: first.status,
        amountPaise: first.amountPaise,
        reason: first.reason,
        existingPayment: payment
      });
    }

    const sim = await provider.simulateOutcome({ payment, outcome: normalized, amountPaiseOverride });
    return this.processPaymentEvent({
      paymentSessionId,
      eventId: sim.eventId,
      status: sim.status,
      amountPaise: sim.amountPaise,
      reason: sim.reason,
      existingPayment: payment
    });
  }
};
