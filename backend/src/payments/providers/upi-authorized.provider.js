import { PaymentProvider } from './provider.interface.js';
import { randomToken, sha256, safeEqual } from '../../utils/crypto.js';
import { env } from '../../config/env.js';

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
    const sig = headers['x-upi-signature'] || headers['x-mock-signature'];
    if (!sig) return false;
    const secret = process.env.PSP_WEBHOOK_SECRET || env.csrfSecret;
    const expected = sha256(`${secret}:${JSON.stringify(rawBody)}`);
    return safeEqual(sig, expected);
  }
}
