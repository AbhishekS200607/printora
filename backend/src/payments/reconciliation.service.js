import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { getSupabaseAdmin, localStore } from '../config/supabase.js';
import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { realtimeHub } from '../services/realtime.service.js';

// Ensure localStore has synthetic_transactions & payment_settings initialized
function ensureLocalReconciliationStore() {
  if (!localStore.synthetic_transactions) {
    localStore.synthetic_transactions = new Map();
  }
  if (!localStore.system_settings.has('payment_settings')) {
    localStore.system_settings.set('payment_settings', {
      key: 'payment_settings',
      value: {
        sessionTtlMinutes: env.paymentSessionTtlMinutes,
        fifoExclusiveSlot: true,
        allowMockPayments: env.allowMockPayments,
        realMoneyEnabled: false
      },
      updated_at: new Date().toISOString()
    });
  }
}

export const paymentReconciliationService = {
  async getUpiCheckoutConfig() {
    ensureLocalReconciliationStore();
    const cfg = await repo.getSetting('upi_checkout_config');
    return {
      recipientName: cfg?.recipientName || 'Printora Test Campus',
      upiId: cfg?.upiId || 'printora.test@okaxis',
      environment: cfg?.environment === 'live' && env.allowLiveMerchant && cfg?.bankApprovedMerchant ? 'live' : 'test',
      bankApprovedMerchant: Boolean(cfg?.bankApprovedMerchant && env.allowLiveMerchant),
      merchantCode: cfg?.merchantCode || 'TEST-CAMPUS-01'
    };
  },

  async updateUpiCheckoutConfig(updates, adminId) {
    const current = await this.getUpiCheckoutConfig();
    const recipientName = String(updates.recipientName ?? current.recipientName).trim();
    const upiId = String(updates.upiId ?? current.upiId).trim();
    const requestedEnv = String(updates.environment ?? current.environment).toLowerCase();
    const bankApprovedMerchant = Boolean(updates.bankApprovedMerchant ?? current.bankApprovedMerchant);

    if (recipientName.length < 2 || recipientName.length > 80) {
      throw Errors.unsupportedOption('Recipient name must be between 2 and 80 characters.');
    }
    if (!/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/.test(upiId)) {
      throw Errors.unsupportedOption('UPI ID must be a valid VPA format (e.g. name@bank).');
    }
    if (!['test', 'live'].includes(requestedEnv)) {
      throw Errors.unsupportedOption('Environment must be "test" or "live".');
    }

    // Strict test/live separation: live requires both bankApprovedMerchant AND ALLOW_LIVE_MERCHANT=true
    if (requestedEnv === 'live' && (!bankApprovedMerchant || !env.allowLiveMerchant)) {
      throw Errors.forbidden('Live UPI checkout requires a bank-approved merchant configuration and ALLOW_LIVE_MERCHANT=true.');
    }

    const next = {
      recipientName,
      upiId,
      environment: requestedEnv,
      bankApprovedMerchant: requestedEnv === 'live' ? true : bankApprovedMerchant,
      merchantCode: String(updates.merchantCode ?? current.merchantCode).trim().slice(0, 40) || 'TEST-CAMPUS-01'
    };

    await repo.setSetting('upi_checkout_config', next, adminId);
    return next;
  },

  buildUpiDeepLink({ config, job }) {
    const amountRupees = (Number(job.total_amount_paise) / 100).toFixed(2);
    const params = new URLSearchParams({
      pa: config.upiId,
      pn: config.recipientName,
      am: amountRupees,
      cu: 'INR',
      tr: job.order_code,
      tn: `Printora ${job.order_code}`
    });
    return `upi://pay?${params.toString()}`;
  },

  async getPaymentSettings() {
    ensureLocalReconciliationStore();
    const setting = await repo.getSetting('payment_settings');
    return {
      sessionTtlMinutes: Number(setting?.sessionTtlMinutes ?? env.paymentSessionTtlMinutes),
      fifoExclusiveSlot: Boolean(setting?.fifoExclusiveSlot ?? true),
      allowMockPayments: Boolean(setting?.allowMockPayments ?? env.allowMockPayments),
      realMoneyEnabled: false // Always locked off until authorized provider is approved
    };
  },

  async updatePaymentSettings(updates, adminId) {
    const current = await this.getPaymentSettings();
    const next = {
      sessionTtlMinutes: Math.max(1, Math.min(60, Number(updates.sessionTtlMinutes ?? current.sessionTtlMinutes))),
      fifoExclusiveSlot: Boolean(updates.fifoExclusiveSlot ?? current.fifoExclusiveSlot),
      allowMockPayments: Boolean(updates.allowMockPayments ?? current.allowMockPayments),
      realMoneyEnabled: false // Hard safety lock
    };
    await repo.setSetting('payment_settings', next, adminId);
    return next;
  },

  /**
   * Recomputes FIFO payment session queue positions.
   * In Supabase mode, executes in a single atomic PostgreSQL RPC.
   */
  async recalculateFifoQueue() {
    const settings = await this.getPaymentSettings();

    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin().rpc('recalculate_payment_fifo_queue', {
        p_exclusive_slot: settings.fifoExclusiveSlot
      });
      if (error) throw error;
      const pendingCount = Number(data ?? 0);
      realtimeHub.broadcast('payment.queue_updated', { pendingCount }, { public: false });
      return pendingCount;
    }

    const allPayments = await repo.listPayments(500);
    const pending = allPayments
      .filter((p) => p.status === 'PENDING')
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    const activeAmounts = new Set();
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      const pos = i + 1;
      let slotStatus = 'ACTIVE';
      if (settings.fifoExclusiveSlot) {
        if (activeAmounts.has(p.amount_paise)) {
          slotStatus = 'WAITING';
        } else {
          activeAmounts.add(p.amount_paise);
          slotStatus = 'ACTIVE';
        }
      }
      if (p.queue_position !== pos || p.slot_status !== slotStatus) {
        await repo.updatePayment(p.id, {
          queue_position: pos,
          slot_status: slotStatus
        });
      }
    }

    // Mark non-pending payments as DONE only if needed
    for (const p of allPayments) {
      if (p.status !== 'PENDING' && (p.slot_status !== 'DONE' || p.queue_position !== null)) {
        await repo.updatePayment(p.id, { slot_status: 'DONE', queue_position: null });
      }
    }

    realtimeHub.broadcast('payment.queue_updated', { pendingCount: pending.length }, { public: false });
    return pending.length;
  },

  async recordSyntheticTransaction(tx) {
    ensureLocalReconciliationStore();
    const record = {
      id: randomUUID(),
      observed_at: new Date().toISOString(),
      notes: '',
      ...tx
    };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('synthetic_transactions')
        .insert(record)
        .select()
        .single();
      if (error) {
        if (error.code === '23505') return { duplicate: true, record: null };
        throw error;
      }
      return { duplicate: false, record: data };
    }
    if (localStore.synthetic_transactions.has(record.transaction_id)) {
      return { duplicate: true, record: localStore.synthetic_transactions.get(record.transaction_id) };
    }
    localStore.synthetic_transactions.set(record.transaction_id, record);
    return { duplicate: false, record };
  },

  async listSyntheticTransactions(limit = 100) {
    ensureLocalReconciliationStore();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('synthetic_transactions')
        .select('*')
        .order('observed_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return data;
    }
    return Array.from(localStore.synthetic_transactions.values())
      .sort((a, b) => new Date(b.observed_at) - new Date(a.observed_at))
      .slice(0, limit);
  },

  /**
   * Reconciles a synthetic observed transaction against the FIFO payment queue
   * using deterministic exact-amount matching (expected === observed).
   */
  async observeAndReconcile({ transactionId, observedAmountPaise, source = 'synthetic_observer', paymentSessionId = null }, paymentProcessor) {
    if (!transactionId || !Number.isInteger(Number(observedAmountPaise))) {
      throw Errors.unsupportedOption('Valid transactionId and integer observedAmountPaise are required.');
    }

    const existingList = await this.listSyntheticTransactions(500);
    if (existingList.some((t) => t.transaction_id === transactionId)) {
      return { duplicate: true, reconciliationStatus: 'DUPLICATE', transactionId };
    }

    const amount = Number(observedAmountPaise);
    const allPayments = await repo.listPayments(500);
    let targetPayment = null;

    if (paymentSessionId) {
      targetPayment = allPayments.find((p) => p.payment_session_id === paymentSessionId) || null;
    } else {
      // Deterministic FIFO match: oldest PENDING ACTIVE-slot session with exact amount
      targetPayment = allPayments
        .filter((p) => p.status === 'PENDING' && p.slot_status === 'ACTIVE' && Number(p.amount_paise) === amount)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0] || null;
    }

    if (!targetPayment) {
      const { record } = await this.recordSyntheticTransaction({
        transaction_id: transactionId,
        source,
        observed_amount_paise: amount,
        matched_payment_id: null,
        reconciliation_status: 'UNMATCHED',
        notes: 'No active FIFO payment session matched exact observed amount.'
      });
      return { duplicate: false, reconciliationStatus: 'UNMATCHED', transaction: record };
    }

    // Strict exact-amount invariant
    if (Number(targetPayment.amount_paise) !== amount) {
      await paymentProcessor({
        paymentSessionId: targetPayment.payment_session_id,
        eventId: `obs_${transactionId}`,
        status: 'AMOUNT_MISMATCH',
        amountPaise: amount,
        reason: `Observed ${amount} paise != expected ${targetPayment.amount_paise} paise.`
      });
      const { record } = await this.recordSyntheticTransaction({
        transaction_id: transactionId,
        source,
        observed_amount_paise: amount,
        matched_payment_id: targetPayment.id,
        reconciliation_status: 'AMOUNT_MISMATCH',
        notes: `Expected ${targetPayment.amount_paise} paise, observed ${amount} paise.`
      });
      await this.recalculateFifoQueue();
      return { duplicate: false, reconciliationStatus: 'AMOUNT_MISMATCH', transaction: record };
    }

    const result = await paymentProcessor({
      paymentSessionId: targetPayment.payment_session_id,
      eventId: `obs_${transactionId}`,
      status: 'SUCCEEDED',
      amountPaise: amount,
      reason: null,
      payload: { source, transactionId }
    });

    const { record } = await this.recordSyntheticTransaction({
      transaction_id: transactionId,
      source,
      observed_amount_paise: amount,
      matched_payment_id: targetPayment.id,
      reconciliation_status: result.duplicate ? 'DUPLICATE' : 'MATCHED',
      notes: `Reconciled with session ${targetPayment.payment_session_id}`
    });

    await this.recalculateFifoQueue();
    return {
      duplicate: result.duplicate,
      reconciliationStatus: result.duplicate ? 'DUPLICATE' : 'MATCHED',
      transaction: record,
      payment: result.payment,
      job: result.job
    };
  }
};
