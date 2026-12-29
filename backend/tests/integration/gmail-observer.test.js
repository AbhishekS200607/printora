import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { buildApp } from '../../src/app.js';
import { resetLocalStore, localStore } from '../../src/config/supabase.js';
import { gmailObserverService, parseBankNotificationEmail } from '../../src/payments/gmail-observer.service.js';
import { paymentService } from '../../src/payments/payment.service.js';

async function createPdfBuffer(pages = 2) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

function buildMultipart(filename, buffer) {
  const boundary = '----PrintoraGmailTest77';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { boundary, payload: Buffer.concat([head, buffer, tail]) };
}

function extractCookie(res, name) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const c of list) {
    if (c.startsWith(`${name}=`)) return c.split(';')[0];
  }
  return '';
}

async function createPendingOrder(app, ip, pages = 2) {
  const g = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: ip });
  const cookie = extractCookie(g, 'sp_guest_session');
  const mp = buildMultipart('notes.pdf', await createPdfBuffer(pages));
  const up = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${mp.boundary}` },
    payload: mp.payload
  });
  const job = (await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie },
    payload: { fileId: up.json().fileId, printerId: 'LIB-01', pageRange: 'all', copies: 1 }
  })).json().job;

  const payment = (await app.inject({
    method: 'POST',
    url: '/api/payments/sessions',
    headers: { cookie },
    payload: { jobId: job.id }
  })).json().payment;

  return { job, payment };
}

test('parseBankNotificationEmail extracts amount, UTR, timestamp, message ID, and sender', () => {
  const parsed = parseBankNotificationEmail({
    gmailMessageId: 'msg_test_001',
    sender: 'alerts@testbank.example',
    subject: 'Credit Alert: Rs. 20.00 received',
    body: 'Your test account was credited with INR 20.00 on 2026-12-25T17:00:00Z. UTR: TESTUTR987654321.'
  });
  assert.equal(parsed.receivedAmountPaise, 2000);
  assert.equal(parsed.utrNumber, 'TESTUTR987654321');
  assert.equal(parsed.gmailMessageId, 'msg_test_001');
  assert.equal(parsed.sender, 'alerts@testbank.example');
  assert.equal(parsed.transactionTimestamp, '2026-12-25T17:00:00.000Z');
});

test('Gmail observer does NOT auto-release job on email match alone; requires independent reconciliation', async () => {
  resetLocalStore();
  const app = await buildApp();

  const { job, payment } = await createPendingOrder(app, '10.2.2.1', 10); // 2000 paise (₹20)

  const obsRes = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_fifo_1',
    sender: 'alerts@testbank.example',
    subject: 'Credit Alert Rs. 20.00',
    body: 'Credited INR 20.00 on 2026-12-25T17:05:00Z. UTR: UTR1122334455'
  });

  assert.equal(obsRes.status, 'PENDING_RECONCILIATION');
  // Critical safety invariant: job MUST NOT be QUEUED yet!
  assert.equal(localStore.print_jobs.get(job.id).status, 'AWAITING_PAYMENT');
  assert.equal(localStore.payments.get(payment.id).status, 'PENDING');

  // Duplicate UTR in a second email is flagged DUPLICATE
  const dupRes = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_fifo_2',
    sender: 'alerts@testbank.example',
    subject: 'Credit Alert Rs. 20.00',
    body: 'Credited INR 20.00. UTR: UTR1122334455'
  });
  assert.equal(dupRes.duplicate, true);
  assert.equal(dupRes.status, 'DUPLICATE');

  // Independent reconciliation releases the job
  const rec = await gmailObserverService.reconcileObservation(
    obsRes.observation.id,
    { decision: 'APPROVE', adminId: 'admin-1', verificationNote: 'Verified in test ledger' },
    (evt) => paymentService.processPaymentEvent(evt)
  );
  assert.equal(rec.observation.status, 'RECONCILED');
  assert.equal(localStore.payments.get(payment.id).status, 'SUCCEEDED');
  assert.equal(localStore.print_jobs.get(job.id).status, 'QUEUED');

  await app.close();
});

test('Gmail observer flags missing UTR as AMBIGUOUS_REVIEW and late email as DELAYED_REVIEW', async () => {
  resetLocalStore();
  const app = await buildApp();

  await createPendingOrder(app, '10.2.2.2', 2); // 400 paise
  const missingUtr = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_no_utr',
    sender: 'alerts@testbank.example',
    subject: 'Credit Alert',
    body: 'Received Rs. 4.00 today.'
  });
  assert.equal(missingUtr.status, 'AMBIGUOUS_REVIEW');

  // Expired session within grace window -> DELAYED_REVIEW
  const expOrder = await createPendingOrder(app, '10.2.2.3', 3); // 600 paise
  const p = localStore.payments.get(expOrder.payment.id);
  p.status = 'EXPIRED';
  p.expires_at = new Date(Date.now() - 2 * 60 * 1000).toISOString();

  const delayed = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_delayed',
    sender: 'alerts@testbank.example',
    subject: 'Delayed Alert',
    body: `Received Rs. 6.00 on ${new Date().toISOString()}. UTR: UTRDELAYED999`
  });
  assert.equal(delayed.status, 'DELAYED_REVIEW');

  await app.close();
});

test('Gmail OAuth tokens are encrypted at rest and authoritative adapter enforces manual fallback when unconfigured', async () => {
  resetLocalStore();

  await gmailObserverService.saveTokenRecord({
    mailbox_email: 'test-observer@gmail.com',
    access_token: 'ya29.plain_access_token',
    refresh_token: '1//plain_refresh_token'
  });

  const rawStored = localStore.gmail_oauth_tokens.get('default_test_mailbox');
  assert.ok(rawStored.access_token.startsWith('enc:v1:'));
  assert.ok(rawStored.refresh_token.startsWith('enc:v1:'));
  assert.notEqual(rawStored.access_token, 'ya29.plain_access_token');

  const decrypted = await gmailObserverService.getTokenRecord();
  assert.equal(decrypted.access_token, 'ya29.plain_access_token');
  assert.equal(decrypted.refresh_token, '1//plain_refresh_token');

  // Authoritative verification rejects when no bank/PSP API is configured
  const app = await buildApp();
  const { payment } = await createPendingOrder(app, '10.2.2.4', 2);
  const obs = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_auth_check',
    sender: 'alerts@testbank.example',
    subject: 'Credit Rs. 4.00',
    body: 'INR 4.00 credited. UTR: UTRAUTH12345'
  });

  await assert.rejects(
    () => gmailObserverService.reconcileObservation(
      obs.observation.id,
      { decision: 'AUTHORITATIVE_VERIFY', adminId: 'admin-1' },
      (evt) => paymentService.processPaymentEvent(evt)
    ),
    (err) => err.code === 'CONFLICT'
  );
  assert.equal(localStore.payments.get(payment.id).status, 'PENDING');

  await app.close();
});

test('Auto email-observation demo mode settles virtual simulated orders and blocks physical/live orders', async () => {
  resetLocalStore();
  const app = await buildApp();

  // 1. Virtual + simulated order auto-settles with "Payment observed — demo mode"
  const { job: demoJob, payment: demoPay } = await createPendingOrder(app, '10.2.2.5', 2); // 400 paise
  const autoRes = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_auto_demo_1',
    sender: 'alerts@hdfcbank.test',
    subject: 'Credit Alert Rs. 4.00',
    body: 'Rs.4.00 credited. UPI Ref No 436012345678'
  }, (evt) => paymentService.processPaymentEvent(evt));

  assert.equal(autoRes.status, 'RECONCILED');
  assert.equal(autoRes.demoModeLabel, 'Payment observed — demo mode');
  assert.equal(localStore.payments.get(demoPay.id).status, 'SUCCEEDED');
  assert.equal(localStore.print_jobs.get(demoJob.id).status, 'QUEUED');

  // 2. Physical CUPS printer MUST NOT auto-settle even with matching email
  const { job: physJob, payment: physPay } = await createPendingOrder(app, '10.2.2.6', 3); // 600 paise
  localStore.printers.get('11111111-1111-4111-8111-111111111101').driver_type = 'cups';

  const blockedRes = await gmailObserverService.ingestEmailMessage({
    gmailMessageId: 'msg_phys_blocked',
    sender: 'alerts@hdfcbank.test',
    subject: 'Credit Alert Rs. 6.00',
    body: 'Rs.6.00 credited. UPI Ref No 436099998888'
  }, (evt) => paymentService.processPaymentEvent(evt));

  assert.equal(blockedRes.status, 'PENDING_RECONCILIATION');
  assert.equal(localStore.payments.get(physPay.id).status, 'PENDING');
  assert.equal(localStore.print_jobs.get(physJob.id).status, 'AWAITING_PAYMENT');

  await app.close();
});
