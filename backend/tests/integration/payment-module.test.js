import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { buildApp } from '../../src/app.js';
import { resetLocalStore, localStore } from '../../src/config/supabase.js';
import { paymentReconciliationService } from '../../src/payments/reconciliation.service.js';
import { paymentService } from '../../src/payments/payment.service.js';
import { sha256 } from '../../src/utils/crypto.js';
import { env } from '../../src/config/env.js';

async function createPdfBuffer(pages = 2) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

function buildMultipart(filename, buffer) {
  const boundary = '----PrintoraPayTest77';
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

async function createOrderForGuest(app, remoteAddress, pages = 2) {
  const g = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress });
  const cookie = extractCookie(g, 'sp_guest_session');
  const mp = buildMultipart('doc.pdf', await createPdfBuffer(pages));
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

  return { cookie, job, payment };
}

test('Simultaneous identical-amount orders use FIFO active slot and reconcile deterministically', async () => {
  resetLocalStore();
  const app = await buildApp();

  const order1 = await createOrderForGuest(app, '10.1.1.1', 2); // 400 paise
  await new Promise((r) => setTimeout(r, 15));
  const order2 = await createOrderForGuest(app, '10.1.1.2', 2); // 400 paise (identical!)

  const p1 = localStore.payments.get(order1.payment.id);
  const p2 = localStore.payments.get(order2.payment.id);
  assert.equal(p1.slot_status, 'ACTIVE');
  assert.equal(p2.slot_status, 'WAITING');

  // Observe synthetic transaction of 400 paise -> must match ONLY order1 (oldest ACTIVE)
  const rec1 = await paymentReconciliationService.observeAndReconcile(
    { transactionId: 'SYN-TX-001', observedAmountPaise: 400 },
    (evt) => paymentService.processPaymentEvent(evt)
  );
  assert.equal(rec1.reconciliationStatus, 'MATCHED');
  assert.equal(rec1.payment.id, p1.id);
  assert.equal(localStore.payments.get(p1.id).status, 'SUCCEEDED');

  // order2 should now be promoted to ACTIVE
  assert.equal(localStore.payments.get(p2.id).slot_status, 'ACTIVE');

  // Duplicate transaction ID must be rejected as DUPLICATE without confirming order2
  const dup = await paymentReconciliationService.observeAndReconcile(
    { transactionId: 'SYN-TX-001', observedAmountPaise: 400 },
    (evt) => paymentService.processPaymentEvent(evt)
  );
  assert.equal(dup.duplicate, true);
  assert.equal(dup.reconciliationStatus, 'DUPLICATE');
  assert.equal(localStore.payments.get(p2.id).status, 'PENDING');

  await app.close();
});

test('Signed webhook verification, delayed event, expired session, and locked payment settings', async () => {
  resetLocalStore();
  const app = await buildApp();

  const { cookie, payment } = await createOrderForGuest(app, '10.1.1.3', 3); // 600 paise

  // Invalid webhook signature -> 401
  const badHook = await app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'x-mock-signature': 'invalid-sig' },
    payload: { paymentSessionId: payment.payment_session_id, eventId: 'evt_bad', status: 'SUCCEEDED', amountPaise: 600 }
  });
  assert.equal(badHook.statusCode, 401);

  // Valid signed HMAC-SHA256 webhook -> 200 (and plain sha256 -> 401)
  const body = { paymentSessionId: payment.payment_session_id, eventId: 'evt_valid_1', status: 'SUCCEEDED', amountPaise: 600 };
  const rawBody = JSON.stringify(body);
  const plainSig = sha256(`${env.csrfSecret}:${rawBody}`);
  const plainHook = await app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'x-mock-signature': plainSig, 'content-type': 'application/json' },
    payload: rawBody
  });
  assert.equal(plainHook.statusCode, 401);

  const sig = crypto.createHmac('sha256', env.csrfSecret).update(rawBody, 'utf8').digest('hex');
  const goodHook = await app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'x-mock-signature': sig, 'content-type': 'application/json' },
    payload: rawBody
  });
  assert.equal(goodHook.statusCode, 200);
  assert.equal(goodHook.json().payment.status, 'SUCCEEDED');

  // Expired session cannot succeed
  const expOrder = await createOrderForGuest(app, '10.1.1.4', 2);
  localStore.payments.get(expOrder.payment.id).expires_at = new Date(Date.now() - 5000).toISOString();
  const expSim = await app.inject({
    method: 'POST',
    url: `/api/payments/sessions/${expOrder.payment.payment_session_id}/simulate`,
    headers: { cookie: expOrder.cookie },
    payload: { outcome: 'SUCCEEDED' }
  });
  assert.equal(expSim.json().payment.status, 'EXPIRED');

  // Payment settings keep realMoneyEnabled locked false
  const updatedSettings = await paymentReconciliationService.updatePaymentSettings(
    { sessionTtlMinutes: 15, fifoExclusiveSlot: true, realMoneyEnabled: true },
    'admin-1'
  );
  assert.equal(updatedSettings.sessionTtlMinutes, 15);
  assert.equal(updatedSettings.realMoneyEnabled, false);

  await app.close();
});

test('Dynamic UPI checkout config validates VPA, enforces test/live separation, and builds exact order deep link', async () => {
  resetLocalStore();

  const initial = await paymentReconciliationService.getUpiCheckoutConfig();
  assert.equal(initial.environment, 'test');
  assert.equal(initial.upiId, 'printora.test@okaxis');

  // Invalid VPA rejected
  await assert.rejects(
    () => paymentReconciliationService.updateUpiCheckoutConfig({ recipientName: 'Campus', upiId: 'not-a-vpa' }, 'admin-1'),
    (err) => err.code === 'UNSUPPORTED_OPTION'
  );

  // Live environment blocked without bank-approved merchant + ALLOW_LIVE_MERCHANT=true
  await assert.rejects(
    () => paymentReconciliationService.updateUpiCheckoutConfig({
      recipientName: 'Campus Print',
      upiId: 'campus@okaxis',
      environment: 'live',
      bankApprovedMerchant: false
    }, 'admin-1'),
    (err) => err.code === 'FORBIDDEN'
  );

  // Valid test config update succeeds
  const saved = await paymentReconciliationService.updateUpiCheckoutConfig({
    recipientName: 'Printora Demo Desk',
    upiId: 'printora.demo@okicici',
    environment: 'test'
  }, 'admin-1');
  assert.equal(saved.upiId, 'printora.demo@okicici');
  assert.equal(saved.environment, 'test');

  const link = paymentReconciliationService.buildUpiDeepLink({
    config: saved,
    job: { order_code: 'SP-AB-123456', total_amount_paise: 2000 }
  });
  assert.ok(link.startsWith('upi://pay?'));
  assert.ok(link.includes('pa=printora.demo%40okicici'));
  assert.ok(link.includes('am=20.00'));
  assert.ok(link.includes('tr=SP-AB-123456'));
});

test('Cancelling job expires pending payment, and late SUCCEEDED on cancelled job marks payment REVIEW_REQUIRED with no receipt', async () => {
  resetLocalStore();
  const app = await buildApp();

  const { cookie, job, payment } = await createOrderForGuest(app, '10.1.1.9', 2);

  // Cancel job -> pending payment must be expired
  const cancelRes = await app.inject({
    method: 'POST',
    url: `/api/jobs/${job.id}/cancel`,
    headers: { cookie }
  });
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(localStore.print_jobs.get(job.id).status, 'CANCELLED');
  assert.equal(localStore.payments.get(payment.id).status, 'EXPIRED');

  // If a late SUCCEEDED event arrives for that cancelled job, mark payment REVIEW_REQUIRED with NO receipt
  const lateRes = await paymentService.processPaymentEvent({
    paymentSessionId: payment.payment_session_id,
    eventId: 'evt_late_after_cancel',
    status: 'SUCCEEDED',
    amountPaise: payment.amount_paise
  });
  assert.equal(lateRes.payment.status, 'REVIEW_REQUIRED');
  assert.equal(localStore.print_jobs.get(job.id).status, 'CANCELLED');
  assert.equal(await (await import('../../src/repositories/store.repository.js')).repo.getReceiptByJobId(job.id), null);

  // Admin lists payments (sees order_code, amount_paise, failure_reason) and marks REVIEW_REQUIRED as resolved
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@smartprint.local', password: 'Admin@12345' }
  });
  const rawC = loginRes.headers['set-cookie'];
  const adminCookie = (Array.isArray(rawC) ? rawC[0] : rawC).split(';')[0];

  const listRes = await app.inject({ method: 'GET', url: '/api/admin/payments', headers: { cookie: adminCookie } });
  const listed = listRes.json().payments.find((p) => p.id === payment.id);
  assert.equal(listed.order_code, job.order_code);
  assert.equal(listed.amount_paise, payment.amount_paise);
  assert.ok(listed.failure_reason.includes('CANCELLED'));

  const resPay = await app.inject({
    method: 'POST',
    url: `/api/admin/payments/${payment.id}/resolve`,
    headers: { cookie: adminCookie },
    payload: { resolution: 'REFUNDED', note: 'Refund issued' }
  });
  assert.equal(resPay.statusCode, 200);
  assert.equal(resPay.json().payment.status, 'REFUNDED');

  await app.close();
});
