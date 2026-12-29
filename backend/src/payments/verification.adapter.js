/**
 * Authoritative Bank / Payment-Provider Verification Adapter.
 * Separates unverified observations (e.g. Gmail alerts) from authoritative settlement verification.
 * When no authoritative bank/PSP API is configured, verification requires authorized manual reconciliation.
 */
export class AuthoritativeVerificationAdapter {
  constructor() {
    this.pspVerifyUrl = process.env.PSP_VERIFY_URL || '';
    this.pspApiKey = process.env.PSP_API_KEY || '';
  }

  getHealth() {
    const configured = Boolean(this.pspVerifyUrl && this.pspApiKey);
    return {
      adapter: configured ? 'authorized_psp_api' : 'manual_reconciliation_required',
      authoritativeApiAvailable: configured,
      status: configured ? 'healthy' : 'manual_fallback'
    };
  }

  async verifySettlement({ utrNumber, expectedAmountPaise, orderCode, paymentSessionId }) {
    if (!this.pspVerifyUrl || !this.pspApiKey) {
      return {
        available: false,
        verified: false,
        reason: 'No authoritative bank/PSP verification API configured. Authorized manual reconciliation required.'
      };
    }

    const resp = await fetch(this.pspVerifyUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.pspApiKey}`
      },
      body: JSON.stringify({ utrNumber, expectedAmountPaise, orderCode, paymentSessionId })
    });

    if (!resp.ok) {
      return { available: true, verified: false, reason: `Provider returned HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const verified = Boolean(
      data.settled === true &&
      Number(data.amountPaise) === Number(expectedAmountPaise) &&
      data.utrNumber === utrNumber
    );
    return {
      available: true,
      verified,
      providerReference: data.providerReference || null,
      reason: verified ? null : (data.reason || 'Settlement not confirmed by authoritative provider.')
    };
  }
}

export const verificationAdapter = new AuthoritativeVerificationAdapter();
