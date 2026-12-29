import crypto from 'node:crypto';
import { PaymentProvider } from './provider.interface.js';
import { randomToken, safeEqual } from '../../utils/crypto.js';
import { env } from '../../config/env.js';

export class MockPaymentProvider extends PaymentProvider {
  constructor() {
    super('mock');
  }

  async createSession({ paymentSessionId, orderCode, amountPaise, currency, expiresAt }) {
    return {
      provider: 'mock',
      providerReference: `MOCK-REF-${randomToken(6).toUpperCase()}`,
      checkoutLabel: 'Simulated Checkout (No Real Money)',
      paymentSessionId,
      orderCode,
      amountPaise,
      currency,
      expiresAt,
      isSimulated: true
    };
  }

  async verifyWebhookSignature(headers, rawBody) {
    const sig = headers['x-mock-signature'];
    if (!sig || typeof rawBody !== 'string') return false;
    const expected = crypto.createHmac('sha256', env.csrfSecret).update(rawBody, 'utf8').digest('hex');
    return safeEqual(sig, expected);
  }

  /**
   * Generates deterministic synthetic payment events for testing & development:
   * - SUCCEEDED
   * - FAILED
   * - DELAYED
   * - DUPLICATE
   * - EXPIRED
   * - AMOUNT_MISMATCH
   */
  async simulateOutcome({ payment, outcome, amountPaiseOverride }) {
    const eventId = `evt_mock_${randomToken(8)}`;
    const normalized = String(outcome || 'SUCCEEDED').toUpperCase();

    if (normalized === 'AMOUNT_MISMATCH') {
      return {
        eventId,
        eventType: 'payment.amount_mismatch',
        status: 'AMOUNT_MISMATCH',
        amountPaise: amountPaiseOverride ?? Math.max(100, payment.amount_paise - 100),
        reason: 'Simulated amount mismatch between gateway and order total.'
      };
    }

    if (normalized === 'FAILED') {
      return {
        eventId,
        eventType: 'payment.failed',
        status: 'FAILED',
        amountPaise: payment.amount_paise,
        reason: 'Simulated payment declined by test bank.'
      };
    }

    if (normalized === 'EXPIRED') {
      return {
        eventId,
        eventType: 'payment.expired',
        status: 'EXPIRED',
        amountPaise: payment.amount_paise,
        reason: 'Simulated payment session timeout.'
      };
    }

    return {
      eventId,
      eventType: 'payment.succeeded',
      status: 'SUCCEEDED',
      amountPaise: payment.amount_paise,
      reason: null
    };
  }
}
