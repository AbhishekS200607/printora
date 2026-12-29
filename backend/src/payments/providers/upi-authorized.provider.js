import crypto from 'node:crypto';
import { PaymentProvider } from './provider.interface.js';
import { randomToken, safeEqual } from '../../utils/crypto.js';

/**
 * Authorized Bank-Approved UPI Provider.
 * Only active when environment === 'live', bankApprovedMerchant === true,
 * and ALLOW_LIVE_MERCHANT=true are all validated.
 */
export class UpiAuthorizedProvider extends PaymentProvider {
  constructor(upiConfig) {
    super('upi_authorized');
    this.upiConfig = upiConfig;
  }

  async createSession({ paymentSessionId, orderCode, amountPaise, currency, expiresAt }) {
    return {
      provider: 'upi_authorized',
      providerReference: `UPI-AUTH-${randomToken(6).toUpperCase()}`,
      checkoutLabel: `UPI (${this.upiConfig.recipientName})`,
      paymentSessionId,
      orderCode,
      amountPaise,
      currency,
      expiresAt,
      isSimulated: false
    };
  }

  async verifyWebhookSignature(headers, rawBody) {
    const sig = headers['x-upi-signature'];
    const secret = process.env.PSP_WEBHOOK_SECRET;
    if (!sig || !secret || typeof rawBody !== 'string') return false;
    const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
    return safeEqual(sig, expected);
  }
}
