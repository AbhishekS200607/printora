import crypto, { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { getSupabaseAdmin, localStore } from '../config/supabase.js';
import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { sha256, safeEqual, encryptSecret, decryptSecret } from '../utils/crypto.js';
import { realtimeHub } from '../services/realtime.service.js';
import { verificationAdapter } from './verification.adapter.js';
import { paymentReconciliationService } from './reconciliation.service.js';

function ensureLocalGmailStore() {
  if (!localStore.gmail_oauth_tokens) localStore.gmail_oauth_tokens = new Map();
  if (!localStore.gmail_payment_observations) localStore.gmail_payment_observations = new Map();
}

function extractEmailBody(payload) {
  if (!payload) return '';
  if (payload.body?.data && payload.mimeType === 'text/plain') {
    return Buffer.from(payload.body.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      const text = extractEmailBody(part);
      if (text) return text;
    }
  }
  if (payload.body?.data) {
    const raw = Buffer.from(payload.body.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

export function parseBankNotificationEmail({ gmailMessageId, sender, subject = '', body = '', headerDate = null }) {
  const fullText = `${subject}\n${body}`;

  // Extract amount in INR / Rs / ₹ -> integer paise
  const amountMatch = fullText.match(/(?:rs\.?|inr|₹)\s*([0-9]+(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?)/i);
  let receivedAmountPaise = null;
  if (amountMatch) {
    const normalized = amountMatch[1].replace(/,/g, '');
    const rupees = Number.parseFloat(normalized);
    if (Number.isFinite(rupees) && rupees >= 0) {
      receivedAmountPaise = Math.round(rupees * 100);
    }
  }

  // Extract UTR / Reference number
  const utrMatch = fullText.match(/(?:utr(?:\s*(?:no|number|id))?|upi\s*ref(?:\s*no)?|ref(?:erence)?\s*(?:no|id))[:\s#-]*([A-Z0-9]{8,24})/i);
  const utrNumber = utrMatch ? utrMatch[1].toUpperCase() : null;

  // Extract transaction timestamp from body or fallback to email Date header
  const tsMatch = fullText.match(/(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/);
  let transactionTimestamp = null;
  if (tsMatch) {
    const d = new Date(tsMatch[1]);
    if (!Number.isNaN(d.getTime())) transactionTimestamp = d.toISOString();
  } else if (headerDate) {
    const d = new Date(headerDate);
    if (!Number.isNaN(d.getTime())) transactionTimestamp = d.toISOString();
  }

  return {
    gmailMessageId: String(gmailMessageId),
    sender: String(sender || 'unknown@sender'),
    subject: String(subject || ''),
    receivedAmountPaise,
    utrNumber,
    transactionTimestamp: transactionTimestamp || new Date().toISOString()
  };
}

export const gmailObserverService = {
  createOAuthState(adminId) {
    const payload = `${adminId}:${Date.now()}`;
    const sig = crypto.createHmac('sha256', env.csrfSecret).update(payload).digest('hex').slice(0, 32);
    return Buffer.from(`${payload}:${sig}`).toString('base64url');
  },

  verifyOAuthState(stateToken) {
    try {
      const decoded = Buffer.from(stateToken, 'base64url').toString('utf8');
      const [adminId, ts, sig] = decoded.split(':');
      if (!adminId || !ts || !sig) return null;
      const expected = crypto.createHmac('sha256', env.csrfSecret).update(`${adminId}:${ts}`).digest('hex').slice(0, 32);
      if (!safeEqual(sig, expected)) return null;
      if (Date.now() - Number(ts) > 15 * 60 * 1000) return null;
      return adminId;
    } catch {
      return null;
    }
  },

  getAuthorizationUrl(adminId) {
    if (!env.gmail.clientId || !env.gmail.clientSecret) {
      throw Errors.unsupportedOption('GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET must be configured in .env.');
    }
    const params = new URLSearchParams({
      client_id: env.gmail.clientId,
      redirect_uri: env.gmail.redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      access_type: 'offline',
      prompt: 'consent',
      state: this.createOAuthState(adminId)
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  },

  async getGmailSettings() {
    const cfg = await repo.getSetting('gmail_observer_settings');
    return {
      testQuery: cfg?.testQuery || env.gmail.testQuery,
      delayedEmailGraceMinutes: Number(cfg?.delayedEmailGraceMinutes ?? env.gmail.delayedEmailGraceMinutes)
    };
  },

  async updateGmailSettings(updates, adminId) {
    const current = await this.getGmailSettings();
    const next = {
      testQuery: String(updates.testQuery ?? current.testQuery).trim() || 'is:unread',
      delayedEmailGraceMinutes: Math.max(1, Math.min(120, Number(updates.delayedEmailGraceMinutes ?? current.delayedEmailGraceMinutes)))
    };
    await repo.setSetting('gmail_observer_settings', next, adminId);
    return next;
  },

  async saveTokenRecord(tokenData) {
    ensureLocalGmailStore();
    const record = {
      id: 'default_test_mailbox',
      updated_at: new Date().toISOString(),
      ...tokenData,
      access_token: encryptSecret(tokenData.access_token || '', env.cookieSecret),
      refresh_token: encryptSecret(tokenData.refresh_token || '', env.cookieSecret)
    };
    if (!env.localDevMode) {
      const { error } = await getSupabaseAdmin()
        .from('gmail_oauth_tokens')
        .upsert(record, { onConflict: 'id' });
      if (error) throw error;
      return record;
    }
    localStore.gmail_oauth_tokens.set(record.id, record);
    return record;
  },

  async getTokenRecord() {
    ensureLocalGmailStore();
    let rec = null;
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('gmail_oauth_tokens')
        .select('*')
        .eq('id', 'default_test_mailbox')
        .maybeSingle();
      if (error) throw error;
      rec = data;
    } else {
      rec = localStore.gmail_oauth_tokens.get('default_test_mailbox') || null;
    }
    if (!rec) return null;
    return {
      ...rec,
      access_token: decryptSecret(rec.access_token, env.cookieSecret),
      refresh_token: decryptSecret(rec.refresh_token, env.cookieSecret)
    };
  },

  async exchangeCodeAndConnect(code) {
    if (!env.gmail.clientId || !env.gmail.clientSecret) {
      throw Errors.unsupportedOption('Gmail OAuth credentials are not configured in .env.');
    }
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.gmail.clientId,
        client_secret: env.gmail.clientSecret,
        redirect_uri: env.gmail.redirectUri,
        grant_type: 'authorization_code'
      })
    });
    const tokens = await resp.json();
    if (!resp.ok || !tokens.access_token) {
      throw Errors.unauthorized(tokens.error_description || 'Failed to exchange Gmail OAuth code.');
    }

    const profileResp = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    const profile = profileResp.ok ? await profileResp.json() : {};

    return this.saveTokenRecord({
      mailbox_email: profile.emailAddress || 'test-mailbox@gmail.com',
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || '',
      expires_at: new Date(Date.now() + (tokens.expires_in || 3600) * 1000).toISOString()
    });
  },

  async getValidAccessToken() {
    const rec = await this.getTokenRecord();
    if (!rec || !rec.access_token) {
      throw Errors.unauthorized('Test Gmail mailbox is not connected via OAuth 2.0.');
    }
    if (rec.expires_at && new Date(rec.expires_at).getTime() > Date.now() + 60000) {
      return rec.access_token;
    }
    if (!rec.refresh_token) return rec.access_token;

    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.gmail.clientId,
        client_secret: env.gmail.clientSecret,
        refresh_token: rec.refresh_token,
        grant_type: 'refresh_token'
      })
    });
    const refreshed = await resp.json();
    if (!resp.ok || !refreshed.access_token) {
      throw Errors.unauthorized('Failed to refresh Gmail OAuth token. Please reconnect test mailbox.');
    }
    await this.saveTokenRecord({
      ...rec,
      access_token: refreshed.access_token,
      expires_at: new Date(Date.now() + (refreshed.expires_in || 3600) * 1000).toISOString()
    });
    return refreshed.access_token;
  },

  async listObservations(limit = 100) {
    ensureLocalGmailStore();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('gmail_payment_observations')
        .select('*')
        .order('observed_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return data;
    }
    return Array.from(localStore.gmail_payment_observations.values())
      .sort((a, b) => new Date(b.observed_at) - new Date(a.observed_at))
      .slice(0, limit);
  },

  async getObservationById(id) {
    ensureLocalGmailStore();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('gmail_payment_observations')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return data;
    }
    return localStore.gmail_payment_observations.get(id) || null;
  },

  async saveObservation(obs) {
    ensureLocalGmailStore();
    const record = { id: randomUUID(), observed_at: new Date().toISOString(), ...obs };
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('gmail_payment_observations')
        .insert(record)
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    localStore.gmail_payment_observations.set(record.id, record);
    return record;
  },

  async updateObservation(id, updates) {
    ensureLocalGmailStore();
    if (!env.localDevMode) {
      const { data, error } = await getSupabaseAdmin()
        .from('gmail_payment_observations')
        .update(updates)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    }
    const existing = localStore.gmail_payment_observations.get(id);
    if (!existing) throw Errors.notFound('Gmail observation');
    Object.assign(existing, updates);
    return existing;
  },

  /**
   * Processes a single parsed synthetic bank email:
   * - Deduplicates by gmailMessageId and utrNumber
   * - Matches against FIFO ACTIVE pending sessions (or flags delayed/ambiguous)
   * - In isolated Demo Mode (test environment + simulated payment + virtual printer),
   *   automatically settles unambiguous matches and starts virtual printing.
   * - In production or physical-printer mode, requires authoritative verification.
   */
  async ingestEmailMessage(rawMessage, paymentProcessor = null) {
    const parsed = parseBankNotificationEmail(rawMessage);
    const existing = await this.listObservations(500);

    // 1. Duplicate detection (Gmail Message ID or UTR)
    const dupByMsg = existing.find((o) => o.gmail_message_id === parsed.gmailMessageId);
    if (dupByMsg) {
      return { duplicate: true, status: 'DUPLICATE', observation: dupByMsg };
    }
    if (parsed.utrNumber) {
      const dupByUtr = existing.find((o) => o.utr_number === parsed.utrNumber);
      if (dupByUtr) {
        const obs = await this.saveObservation({
          gmail_message_id: parsed.gmailMessageId,
          utr_number: parsed.utrNumber,
          sender: parsed.sender,
          subject: parsed.subject,
          received_amount_paise: parsed.receivedAmountPaise,
          transaction_timestamp: parsed.transactionTimestamp,
          matched_payment_id: dupByUtr.matched_payment_id,
          status: 'DUPLICATE',
          notes: `Duplicate UTR ${parsed.utrNumber} already seen in message ${dupByUtr.gmail_message_id}`
        });
        return { duplicate: true, status: 'DUPLICATE', observation: obs };
      }
    }

    if (parsed.receivedAmountPaise === null) {
      const obs = await this.saveObservation({
        gmail_message_id: parsed.gmailMessageId,
        utr_number: parsed.utrNumber,
        sender: parsed.sender,
        subject: parsed.subject,
        received_amount_paise: null,
        transaction_timestamp: parsed.transactionTimestamp,
        matched_payment_id: null,
        status: 'AMBIGUOUS_REVIEW',
        notes: 'Could not extract a valid INR amount from email.'
      });
      return { duplicate: false, status: 'AMBIGUOUS_REVIEW', observation: obs };
    }

    const payments = await repo.listPayments(500);
    const pendingExact = payments
      .filter((p) => p.status === 'PENDING' && Number(p.amount_paise) === parsed.receivedAmountPaise)
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    let matchedPayment = null;
    let status = 'UNMATCHED';
    let notes = 'No matching pending or recently expired payment session.';

    // Missing UTR makes settlement ambiguous even if amount & time match
    if (!parsed.utrNumber && pendingExact.length > 0) {
      matchedPayment = pendingExact[0];
      status = 'AMBIGUOUS_REVIEW';
      notes = `Amount matched session ${matchedPayment.payment_session_id}, but UTR is missing. Requires manual review.`;
    } else if (pendingExact.length > 0) {
      const activeSlot = pendingExact.find((p) => p.slot_status === 'ACTIVE');
      if (activeSlot) {
        matchedPayment = activeSlot;
        status = 'PENDING_RECONCILIATION';
        notes = `Matched FIFO active session ${activeSlot.payment_session_id}. Independent reconciliation required before job release.`;
      } else {
        matchedPayment = pendingExact[0];
        status = 'AMBIGUOUS_REVIEW';
        notes = 'Multiple pending sessions with identical amount and no exclusive active slot.';
      }
    } else {
      // Delayed email handling: check recently expired sessions within grace window
      const gmailCfg = await this.getGmailSettings();
      const graceMs = gmailCfg.delayedEmailGraceMinutes * 60 * 1000;
      const obsTimeMs = new Date(parsed.transactionTimestamp).getTime();
      const delayedCandidate = payments
        .filter((p) =>
          p.status === 'EXPIRED' &&
          Number(p.amount_paise) === parsed.receivedAmountPaise &&
          Math.abs(obsTimeMs - new Date(p.expires_at).getTime()) <= graceMs
        )
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];

      if (delayedCandidate) {
        matchedPayment = delayedCandidate;
        status = 'DELAYED_REVIEW';
        notes = `Delayed email arrived after session ${delayedCandidate.payment_session_id} expired. Flagged for admin review.`;
      }
    }

    const saved = await this.saveObservation({
      gmail_message_id: parsed.gmailMessageId,
      utr_number: parsed.utrNumber,
      sender: parsed.sender,
      subject: parsed.subject,
      received_amount_paise: parsed.receivedAmountPaise,
      transaction_timestamp: parsed.transactionTimestamp,
      matched_payment_id: matchedPayment ? matchedPayment.id : null,
      status,
      notes
    });

    // Automatic email-observation demo mode (strictly isolated from live payments & physical printers)
    if (status === 'PENDING_RECONCILIATION' && matchedPayment && parsed.utrNumber && paymentProcessor) {
      const upiCfg = await paymentReconciliationService.getUpiCheckoutConfig();
      const job = await repo.getPrintJobById(matchedPayment.job_id);
      const printer = job ? await repo.getPrinterByIdOrCode(job.printer_id) : null;

      const isIsolatedDemo =
        upiCfg.environment === 'test' &&
        matchedPayment.is_simulated === true &&
        printer?.driver_type === 'virtual';

      if (isIsolatedDemo) {
        const payRes = await paymentProcessor({
          paymentSessionId: matchedPayment.payment_session_id,
          eventId: `gmail_demo_${parsed.gmailMessageId}`,
          status: 'SUCCEEDED',
          amountPaise: parsed.receivedAmountPaise,
          reason: null,
          payload: {
            demoObserved: true,
            label: 'Payment observed — demo mode',
            utrNumber: parsed.utrNumber,
            gmailMessageId: parsed.gmailMessageId
          }
        });

        const settledObs = await this.updateObservation(saved.id, {
          status: 'RECONCILED',
          reconciled_at: new Date().toISOString(),
          notes: `Payment observed — demo mode (UTR: ${parsed.utrNumber})`
        });

        realtimeHub.broadcast('gmail.observation', settledObs, { public: false });
        return {
          duplicate: payRes.duplicate,
          status: 'RECONCILED',
          demoModeLabel: 'Payment observed — demo mode',
          observation: settledObs,
          payment: payRes.payment,
          job: payRes.job
        };
      }
    }

    realtimeHub.broadcast('gmail.observation', saved, { public: false });
    return { duplicate: false, status, observation: saved };
  },

  /**
   * Polls the connected test Gmail mailbox via the official Gmail API v1.
   */
  async pollTestMailbox(paymentProcessor = null) {
    const accessToken = await this.getValidAccessToken();
    const gmailCfg = await this.getGmailSettings();
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=15&q=${encodeURIComponent(gmailCfg.testQuery)}`;
    const listResp = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const listData = await listResp.json();
    if (!listResp.ok) {
      throw Errors.storageFailure(listData.error?.message || 'Failed to list Gmail messages.');
    }

    const messages = listData.messages || [];
    const results = [];
    for (const m of messages) {
      const msgResp = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!msgResp.ok) continue;
      const msg = await msgResp.json();
      const headers = msg.payload?.headers || [];
      const getHeader = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || '';

      const bodyText = extractEmailBody(msg.payload);

      const res = await this.ingestEmailMessage({
        gmailMessageId: msg.id,
        sender: getHeader('from'),
        subject: getHeader('subject'),
        headerDate: getHeader('date'),
        body: bodyText || msg.snippet || ''
      }, paymentProcessor);
      results.push(res);
    }

    return { polledCount: messages.length, results };
  },

  /**
   * Independent reconciliation gate:
   * Only after an admin or independent settlement verifier confirms the observation
   * can the matched payment be settled and the print job released.
   */
  async reconcileObservation(observationId, { decision, adminId, verificationNote = '' }, paymentProcessor) {
    const obs = await this.getObservationById(observationId);
    if (!obs) throw Errors.notFound('Gmail observation');
    if (obs.status === 'RECONCILED') {
      return { duplicate: true, observation: obs };
    }

    if (decision === 'REJECT') {
      const rejected = await this.updateObservation(obs.id, {
        status: 'REJECTED',
        reconciled_by: adminId,
        reconciled_at: new Date().toISOString(),
        notes: verificationNote || 'Rejected during independent reconciliation.'
      });
      return { duplicate: false, observation: rejected };
    }

    if (!obs.matched_payment_id) {
      throw Errors.conflict('Cannot reconcile an observation that is not matched to a payment session.');
    }

    const allPayments = await repo.listPayments(500);
    const payment = allPayments.find((p) => p.id === obs.matched_payment_id);
    if (!payment) throw Errors.notFound('Matched payment session');

    // If authoritative bank/PSP verification API is requested or configured, verify through adapter
    if (decision === 'AUTHORITATIVE_VERIFY') {
      const job = await repo.getPrintJobById(payment.job_id);
      const authRes = await verificationAdapter.verifySettlement({
        utrNumber: obs.utr_number,
        expectedAmountPaise: payment.amount_paise,
        orderCode: job?.order_code,
        paymentSessionId: payment.payment_session_id
      });
      if (!authRes.verified) {
        throw Errors.conflict(authRes.reason || 'Authoritative verification failed.');
      }
    }

    const payResult = await paymentProcessor({
      paymentSessionId: payment.payment_session_id,
      eventId: `gmail_reconcile_${obs.gmail_message_id}`,
      status: 'SUCCEEDED',
      amountPaise: obs.received_amount_paise,
      reason: null,
      payload: {
        utrNumber: obs.utr_number,
        gmailMessageId: obs.gmail_message_id,
        reconciledBy: adminId
      }
    });

    const reconciled = await this.updateObservation(obs.id, {
      status: 'RECONCILED',
      reconciled_by: adminId,
      reconciled_at: new Date().toISOString(),
      notes: verificationNote || `Independently reconciled (UTR: ${obs.utr_number || 'N/A'})`
    });

    return { duplicate: payResult.duplicate, observation: reconciled, payment: payResult.payment, job: payResult.job };
  }
};
