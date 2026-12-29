/**
 * Payment Provider Interface (YouPI-PG-inspired modular provider boundary).
 * All real or synthetic payment providers must implement this contract.
 */
export class PaymentProvider {
  constructor(name) {
    this.name = name;
  }

  async createSession({ paymentSessionId, orderCode, amountPaise, currency, expiresAt }) {
    throw new Error(`${this.name}: createSession() not implemented`);
  }

  async verifyWebhookSignature(headers, rawBody) {
    throw new Error(`${this.name}: verifyWebhookSignature() not implemented`);
  }

  async simulateOutcome({ payment, outcome, amountPaiseOverride }) {
    throw new Error(`${this.name}: simulateOutcome() not implemented`);
  }
}
