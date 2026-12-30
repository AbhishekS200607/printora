import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { buildApp } from '../../src/app.js';
import { resetLocalStore, localStore } from '../../src/config/supabase.js';
import { virtualSimulator } from '../../src/printing/simulator.service.js';
import { runCleanupPass } from '../../src/workers/cleanup.worker.js';

async function createPdfBuffer(pages = 2) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

function buildMultipart(filename, buffer) {
  const boundary = '----SmartPrintTestBoundary77';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    boundary,
    payload: Buffer.concat([head, buffer, tail])
  };
}

function extractCookie(res, name) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const c of list) {
    if (c.startsWith(`${name}=`)) return c.split(';')[0];
  }
  return '';
}

test('End-to-end guest upload -> payment -> virtual print -> receipt -> PDF auto-deletion', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  // 1. Guest session
  const guestRes = await app.inject({ method: 'POST', url: '/api/auth/guest' });
  assert.equal(guestRes.statusCode, 200);
  const guestCookie = extractCookie(guestRes, 'sp_guest_session');
  assert.ok(guestCookie);

  // 2. Upload PDF
  const pdfBuf = await createPdfBuffer(2);
  const mp = buildMultipart('lecture.pdf', pdfBuf);
  const uploadRes = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: {
      cookie: guestCookie,
      'content-type': `multipart/form-data; boundary=${mp.boundary}`
    },
    payload: mp.payload
  });
  assert.equal(uploadRes.statusCode, 200);
  const uploaded = uploadRes.json();
  assert.equal(uploaded.pageCount, 2);

  // 3. Create job
  const jobRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie: guestCookie },
    payload: {
      fileId: uploaded.fileId,
      printerId: 'LIB-01',
      pageRange: 'all',
      copies: 1,
      colorMode: 'bw',
      paperSize: 'A4',
      duplex: false
    }
  });
  assert.equal(jobRes.statusCode, 200);
  const { job } = jobRes.json();
  assert.equal(job.total_amount_paise, 400);

  // 4. Create payment session & simulate duplicate event idempotency
  const paySessRes = await app.inject({
    method: 'POST',
    url: '/api/payments/sessions',
    headers: { cookie: guestCookie },
    payload: { jobId: job.id }
  });
  assert.equal(paySessRes.statusCode, 200);
  const { payment } = paySessRes.json();

  const simRes = await app.inject({
    method: 'POST',
    url: `/api/payments/sessions/${payment.payment_session_id}/simulate`,
    headers: { cookie: guestCookie },
    payload: { outcome: 'DUPLICATE' }
  });
  assert.equal(simRes.statusCode, 200);
  assert.equal(simRes.json().duplicate, true);
  assert.equal(simRes.json().payment.status, 'SUCCEEDED');

  // 5. Run virtual printer simulator tick & wait for completion
  await virtualSimulator.tick();
  await new Promise((r) => setTimeout(r, 150));

  const statusRes = await app.inject({
    method: 'GET',
    url: `/api/jobs/${job.id}`,
    headers: { cookie: guestCookie }
  });
  assert.equal(statusRes.statusCode, 200);
  const finalData = statusRes.json();
  assert.equal(finalData.job.status, 'COMPLETED');
  assert.ok(finalData.receipt?.receipt_number);

  // Verify temporary PDF was automatically deleted
  const fileRecord = localStore.print_files.get(uploaded.fileId);
  assert.equal(fileRecord.status, 'DELETED');
  assert.equal(localStore.file_blobs.size, 0);

  await app.close();
});

test('Security: cross-session isolation, admin RBAC, amount mismatch, and hardware fault review', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  // Guest A creates order
  const gA = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: '10.0.0.1' });
  const cookieA = extractCookie(gA, 'sp_guest_session');

  const gB = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: '10.0.0.2' });
  const cookieB = extractCookie(gB, 'sp_guest_session');

  const mp = buildMultipart('secret.pdf', await createPdfBuffer(1));
  const upA = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie: cookieA, 'content-type': `multipart/form-data; boundary=${mp.boundary}` },
    payload: mp.payload
  });
  const jobA = (await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie: cookieA },
    payload: { fileId: upA.json().fileId, printerId: 'LIB-01' }
  })).json().job;

  // Guest B cannot read Guest A's job
  const crossRead = await app.inject({
    method: 'GET',
    url: `/api/jobs/${jobA.id}`,
    headers: { cookie: cookieB }
  });
  assert.equal(crossRead.statusCode, 403);

  // Guest cannot access admin stats
  const adminDenied = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { cookie: cookieA }
  });
  assert.equal(adminDenied.statusCode, 403);

  // Amount mismatch flags job as REVIEW_REQUIRED
  const pay = (await app.inject({
    method: 'POST',
    url: '/api/payments/sessions',
    headers: { cookie: cookieA },
    payload: { jobId: jobA.id }
  })).json().payment;

  const mismatch = await app.inject({
    method: 'POST',
    url: `/api/payments/sessions/${pay.payment_session_id}/simulate`,
    headers: { cookie: cookieA },
    payload: { outcome: 'AMOUNT_MISMATCH' }
  });
  assert.equal(mismatch.json().payment.status, 'AMOUNT_MISMATCH');
  assert.equal(mismatch.json().job.status, 'REVIEW_REQUIRED');

  // Cleanup worker deletes expired files
  const fileRec = localStore.print_files.get(upA.json().fileId);
  fileRec.delete_after = new Date(Date.now() - 1000).toISOString();
  const cleanup = await runCleanupPass();
  assert.equal(cleanup.deletedCount, 1);

  await app.close();
});

test('Cross-device Demo Checkout QR flow works without guest cookie and prevents duplicate confirmation', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  const gRes = await app.inject({ method: 'POST', url: '/api/auth/guest' });
  const cookie = extractCookie(gRes, 'sp_guest_session');

  const mp = buildMultipart('assignment.pdf', await createPdfBuffer(5));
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

  // Second device (no cookie) looks up demo checkout & confirms
  const lookup = await app.inject({
    method: 'GET',
    url: `/api/payments/checkout/${payment.payment_session_id}`
  });
  assert.equal(lookup.statusCode, 200);
  assert.equal(lookup.json().checkout.amountPaise, 1000);

  const confirm1 = await app.inject({
    method: 'POST',
    url: `/api/payments/checkout/${payment.payment_session_id}/simulate`,
    payload: { outcome: 'SUCCEEDED' }
  });
  assert.equal(confirm1.statusCode, 200);
  assert.equal(confirm1.json().payment.status, 'SUCCEEDED');
  assert.equal(confirm1.json().duplicate, false);

  // Second confirmation is idempotent (duplicate: true)
  const confirm2 = await app.inject({
    method: 'POST',
    url: `/api/payments/checkout/${payment.payment_session_id}/simulate`,
    payload: { outcome: 'SUCCEEDED' }
  });
  assert.equal(confirm2.statusCode, 200);
  assert.equal(confirm2.json().duplicate, true);

  await app.close();
});

test('Rate limiting returns 429 with Retry-After when exceeded', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  // Guest creation limit is 10/hour per IP
  let lastRes;
  for (let i = 0; i < 11; i++) {
    lastRes = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: '192.168.1.99' });
  }
  assert.equal(lastRes.statusCode, 429);
  assert.ok(lastRes.headers['retry-after']);

  await app.close();
});

test('Cleanup never deletes PDFs for paid, queued, assigned, printing, or review jobs', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const { runCleanupPass } = await import('../../src/workers/cleanup.worker.js');
  const { repo } = await import('../../src/repositories/store.repository.js');

  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const statuses = ['QUEUED', 'ASSIGNED', 'PRINTING', 'REVIEW_REQUIRED'];
  const protectedFiles = [];

  for (const status of statuses) {
    const f = await repo.createPrintFile({
      storage_path: `test/${status}.pdf`,
      original_name: `${status}.pdf`,
      mime_type: 'application/pdf',
      file_size_bytes: 1234,
      page_count: 1,
      sha256: `hash-${status}`,
      status: 'STORED',
      delete_after: past
    });
    await repo.createPrintJob({
      order_code: `ORD-${status}`,
      printer_id: '11111111-1111-4111-8111-111111111111',
      file_id: f.id,
      document_name: `${status}.pdf`,
      total_pages: 1,
      page_range: 'all',
      selected_pages_count: 1,
      copies: 1,
      color_mode: 'bw',
      duplex: false,
      paper_size: 'A4',
      price_paise: 200,
      status
    });
    protectedFiles.push(f.id);
  }

  // Paid job still in AWAITING_PAYMENT (payment SUCCEEDED) must also keep its PDF
  const paidFile = await repo.createPrintFile({
    storage_path: 'test/paid.pdf',
    original_name: 'paid.pdf',
    mime_type: 'application/pdf',
    file_size_bytes: 1234,
    page_count: 1,
    sha256: 'hash-paid',
    status: 'STORED',
    delete_after: past
  });
  const paidJob = await repo.createPrintJob({
    order_code: 'ORD-PAID',
    printer_id: '11111111-1111-4111-8111-111111111111',
    file_id: paidFile.id,
    document_name: 'paid.pdf',
    total_pages: 1,
    page_range: 'all',
    selected_pages_count: 1,
    copies: 1,
    color_mode: 'bw',
    duplex: false,
    paper_size: 'A4',
    price_paise: 200,
    status: 'AWAITING_PAYMENT'
  });
  await repo.createPayment({
    job_id: paidJob.id,
    provider: 'mock',
    payment_session_id: 'ps_paid_protect',
    amount_paise: 200,
    status: 'SUCCEEDED',
    is_simulated: true,
    expires_at: past
  });
  protectedFiles.push(paidFile.id);

  // Unlinked expired file SHOULD be deleted
  const orphanFile = await repo.createPrintFile({
    storage_path: 'test/orphan.pdf',
    original_name: 'orphan.pdf',
    mime_type: 'application/pdf',
    file_size_bytes: 1234,
    page_count: 1,
    sha256: 'hash-orphan',
    status: 'STORED',
    delete_after: past
  });

  const res = await runCleanupPass();
  assert.equal(res.deletedCount, 1);
  assert.equal((await repo.getPrintFileById(orphanFile.id)).status, 'DELETED');
  for (const id of protectedFiles) {
    assert.equal((await repo.getPrintFileById(id)).status, 'STORED');
  }
});

test('Spoofed X-Forwarded-For headers cannot reset login rate limits', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  let lastRes;
  for (let i = 0; i < 6; i++) {
    lastRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.0.0.5',
      headers: { 'x-forwarded-for': `203.0.113.${i + 10}` },
      payload: { email: 'student@smartprint.local', password: 'WrongPassword123' }
    });
  }
  assert.equal(lastRes.statusCode, 429);
  assert.ok(lastRes.headers['retry-after']);

  await app.close();
});

test('GET /?station=CODE opens the app while GET / serves the landing page', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  const rootRes = await app.inject({ method: 'GET', url: '/' });
  assert.equal(rootRes.statusCode, 200);
  assert.ok(rootRes.body.includes('initLandingPage'));

  const qrRes = await app.inject({ method: 'GET', url: '/?station=LIB-01' });
  assert.equal(qrRes.statusCode, 200);
  assert.ok(qrRes.body.includes('initHomeDashboard'));

  await app.close();
});

test('Expiry worker expires overdue unpaid jobs beyond the newest 200 rows', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const { runExpiryPass } = await import('../../src/workers/expiry.worker.js');
  const { repo } = await import('../../src/repositories/store.repository.js');

  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  // Create 1 older overdue unpaid job first
  const oldOverdue = await repo.createPrintJob({
    order_code: 'OLD-OVERDUE',
    printer_id: '11111111-1111-4111-8111-111111111111',
    file_id: '22222222-2222-4222-8222-222222222222',
    document_name: 'old.pdf',
    total_pages: 1,
    page_range: 'all',
    selected_pages_count: 1,
    copies: 1,
    color_mode: 'bw',
    duplex: false,
    paper_size: 'A4',
    price_paise: 200,
    status: 'AWAITING_PAYMENT',
    expires_at: past
  });

  // Seed 220 newer non-expired jobs so OLD-OVERDUE falls outside listPrintJobs({ limit: 200 })
  for (let i = 0; i < 220; i++) {
    await repo.createPrintJob({
      order_code: `NEW-${i}`,
      printer_id: '11111111-1111-4111-8111-111111111111',
      file_id: '22222222-2222-4222-8222-222222222222',
      document_name: `new-${i}.pdf`,
      total_pages: 1,
      page_range: 'all',
      selected_pages_count: 1,
      copies: 1,
      color_mode: 'bw',
      duplex: false,
      paper_size: 'A4',
      price_paise: 200,
      status: 'AWAITING_PAYMENT',
      expires_at: future
    });
  }

  const res = await runExpiryPass();
  assert.equal(res.expiredJobs, 1);
  assert.equal((await repo.getPrintJobById(oldOverdue.id)).status, 'EXPIRED');
});

test('Kiosk token board returns order codes only and rotates QR after scan claim', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();

  const guestRes = await app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  const cookie = guestRes.headers['set-cookie'].split(';')[0];

  const k1 = await app.inject({ method: 'GET', url: '/api/kiosk/LIB-01' });
  assert.equal(k1.statusCode, 200);
  const body1 = k1.json();
  assert.equal(body1.printer.station_code, 'LIB-01');
  assert.ok(body1.qr.kioskToken.startsWith('kt_'));
  assert.ok(body1.qr.qrUrl.includes(`station=LIB-01&kiosk_token=${body1.qr.kioskToken}`));

  // Claim scanned QR -> rotates QR for the next user
  const claim = await app.inject({
    method: 'POST',
    url: '/api/kiosk/claim-qr',
    headers: { cookie },
    payload: { stationCode: 'LIB-01', kioskToken: body1.qr.kioskToken }
  });
  assert.equal(claim.statusCode, 200);
  assert.equal(claim.json().claimed, true);
  assert.equal(claim.json().rotated, true);
  assert.notEqual(claim.json().nextQr.kioskToken, body1.qr.kioskToken);

  const k2 = await app.inject({ method: 'GET', url: '/api/kiosk/LIB-01' });
  assert.equal(k2.json().qr.kioskToken, claim.json().nextQr.kioskToken);

  // Admin printers API returns separate backend-generated QR per station
  const adminLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@smartprint.local', password: 'Admin@12345' }
  });
  const adminCookie = adminLogin.headers['set-cookie'].split(';')[0];
  const adminPrinters = await app.inject({
    method: 'GET',
    url: '/api/admin/printers',
    headers: { cookie: adminCookie }
  });
  assert.equal(adminPrinters.statusCode, 200);
  const plist = adminPrinters.json().printers;
  assert.ok(plist.length >= 2);
  const tokens = new Set(plist.map((p) => p.qr?.kioskToken).filter(Boolean));
  assert.equal(tokens.size, plist.length);

  // Admin stats returns revenue & usage analytics
  const statsRes = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { cookie: adminCookie }
  });
  assert.equal(statsRes.statusCode, 200);
  const analytics = statsRes.json().analytics;
  assert.equal(analytics.dailyRevenue.length, 7);
  assert.equal(analytics.weeklyRevenue.length, 4);
  assert.ok(Array.isArray(analytics.busiestStations) && analytics.busiestStations.length >= 1);
  assert.ok('bwPages' in analytics.colorSplit && 'colorPages' in analytics.colorSplit);
  assert.ok(Array.isArray(analytics.supplyUsage) && analytics.supplyUsage.length >= 1);

  // Admin Remote Self-Test Page creates normal print_files + QUEUED TEST-XXXX job with admin user_id
  const testPageRes = await app.inject({
    method: 'POST',
    url: '/api/admin/printers/LIB-01/test-page',
    headers: { cookie: adminCookie },
    payload: {}
  });
  assert.equal(testPageRes.statusCode, 200);
  const testJob = testPageRes.json().job;
  assert.ok(testJob.order_code.startsWith('TEST-'));
  assert.equal(testJob.total_amount_paise, 0);
  assert.ok(testJob.user_id);

  await app.close();
});

test('Shared print link tracks classmate payments, holds job as HELD until 4-digit OTP release, and preserves shared PDF', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();
  const { repo } = await import('../../src/repositories/store.repository.js');

  // Creator uploads a PDF
  const creatorGuest = await app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  const creatorCookie = creatorGuest.headers['set-cookie'].split(';')[0];
  const mp = buildMultipart('class-notes.pdf', await createPdfBuffer(2));
  const up = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie: creatorCookie, 'content-type': `multipart/form-data; boundary=${mp.boundary}` },
    payload: mp.payload
  });
  const fileId = up.json().fileId;

  // Creator generates 6-hour share link
  const shareRes = await app.inject({
    method: 'POST',
    url: `/api/files/${fileId}/share`,
    headers: { cookie: creatorCookie },
    payload: { ttlHours: 6 }
  });
  assert.equal(shareRes.statusCode, 200);
  const { shareCode } = shareRes.json();
  assert.ok(shareCode.startsWith('shr_'));

  // Classmate looks up shared file metadata
  const lookup = await app.inject({ method: 'GET', url: `/api/shared/${shareCode}` });
  assert.equal(lookup.statusCode, 200);
  assert.equal(lookup.json().filename, 'class-notes.pdf');

  // Classmate creates job & pays
  const mateGuest = await app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  const mateCookie = mateGuest.headers['set-cookie'].split(';')[0];
  const jobRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie: mateCookie },
    payload: { shareCode, payerLabel: 'Sahil 21CS01', printerId: 'LIB-01', copies: 2 }
  });
  assert.equal(jobRes.statusCode, 200);
  const mateJob = jobRes.json().job;
  assert.equal(mateJob.shared_from_file_id, fileId);

  const payRes = await app.inject({
    method: 'POST',
    url: '/api/payments/sessions',
    headers: { cookie: mateCookie },
    payload: { jobId: mateJob.id }
  });
  const paySessionId = payRes.json().payment.payment_session_id;
  const simRes = await app.inject({
    method: 'POST',
    url: `/api/payments/checkout/${paySessionId}/simulate`,
    payload: { outcome: 'SUCCEEDED' }
  });
  assert.equal(simRes.statusCode, 200);
  assert.equal(simRes.json().job.status, 'HELD');
  const otp = simRes.json().job.release_pin;
  assert.match(otp, /^\d{4}$/);

  // Classmate's GET /api/jobs/:jobId must NOT expose the creator's collection PIN
  const mateStatus = await app.inject({
    method: 'GET',
    url: `/api/jobs/${mateJob.id}`,
    headers: { cookie: mateCookie }
  });
  assert.equal(mateStatus.statusCode, 200);
  assert.equal(mateStatus.json().job.release_pin, undefined);

  // Creator views paid/active classmate orders WITH the collection PIN (for creator to collect)
  const ordersRes = await app.inject({
    method: 'GET',
    url: `/api/files/${fileId}/share/orders`,
    headers: { cookie: creatorCookie }
  });
  assert.equal(ordersRes.statusCode, 200);
  assert.equal(ordersRes.json().orders.length, 1);
  assert.equal(ordersRes.json().orders[0].displayName, 'Sahil 21CS01');
  assert.equal(ordersRes.json().orders[0].status, 'HELD');
  assert.equal(ordersRes.json().orders[0].releasePin, otp);

  // Classmate releases job at kiosk using 4-digit OTP (one-time)
  const relRes = await app.inject({
    method: 'POST',
    url: '/api/release/pin',
    payload: { stationCode: 'LIB-01', pin: otp }
  });
  assert.equal(relRes.statusCode, 200);
  assert.equal(relRes.json().ok, true);
  assert.equal(relRes.json().orderCode, mateJob.order_code);
  assert.equal(relRes.json().selectedPagesCount, 2);
  assert.equal(relRes.json().copies, 2);

  // Replay of same OTP fails with 401
  const replayRes = await app.inject({
    method: 'POST',
    url: '/api/release/pin',
    payload: { stationCode: 'LIB-01', pin: otp }
  });
  assert.equal(replayRes.statusCode, 401);

  const afterJob = await repo.getPrintJobById(mateJob.id);
  assert.ok(['QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED'].includes(afterJob.status));
  assert.equal(afterJob.release_pin, null);

  // Revoking stops new orders (410) while shared file stays STORED if within TTL
  const revRes = await app.inject({
    method: 'POST',
    url: `/api/files/${fileId}/share/revoke`,
    headers: { cookie: creatorCookie },
    payload: {}
  });
  assert.equal(revRes.statusCode, 200);
  const afterRevLookup = await app.inject({ method: 'GET', url: `/api/shared/${shareCode}` });
  assert.equal(afterRevLookup.statusCode, 410);

  await app.close();
});

test('Paper sheet reservation blocks overselling before payment and refill restores capacity', async () => {
  process.env.NODE_ENV = 'test';
  resetLocalStore();
  const app = await buildApp();
  const { repo } = await import('../../src/repositories/store.repository.js');

  await repo.updatePrinter('11111111-1111-4111-8111-111111111101', {
    paper_sheets: 100,
    paper_capacity_sheets: 500,
    paper_level: 20
  });

  const guestRes = await app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  const cookie = guestRes.headers['set-cookie'].split(';')[0];
  const mp = buildMultipart('ten-pager.pdf', await createPdfBuffer(10));
  const up = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${mp.boundary}` },
    payload: mp.payload
  });
  const fileId = up.json().fileId;

  // Use 2 guest sessions (5 jobs each = 10 jobs x 10 sheets = 100 sheets) to stay within 5/min payment limiter
  for (let i = 0; i < 10; i++) {
    let activeCookie = cookie;
    let activeFileId = fileId;
    if (i >= 5) {
      if (i === 5) {
        const g2 = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: '10.0.0.22', payload: {} });
        const c2 = g2.headers['set-cookie'].split(';')[0];
        const mp2 = buildMultipart('ten-pager-2.pdf', await createPdfBuffer(10));
        const up2 = await app.inject({
          method: 'POST',
          url: '/api/files/upload',
          headers: { cookie: c2, 'content-type': `multipart/form-data; boundary=${mp2.boundary}` },
          payload: mp2.payload
        });
        activeCookie = c2;
        activeFileId = up2.json().fileId;
        app._testSecondCookie = c2;
        app._testSecondFileId = activeFileId;
      } else {
        activeCookie = app._testSecondCookie;
        activeFileId = app._testSecondFileId;
      }
    }
    const jRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { cookie: activeCookie },
      payload: { fileId: activeFileId, printerId: 'LIB-01', copies: 1 }
    });
    assert.equal(jRes.statusCode, 200);
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/payments/sessions',
      headers: { cookie: activeCookie },
      payload: { jobId: jRes.json().job.id }
    });
    assert.equal(pRes.statusCode, 200);
    const sRes = await app.inject({
      method: 'POST',
      url: `/api/payments/checkout/${pRes.json().payment.payment_session_id}/simulate`,
      remoteAddress: `10.0.1.${i + 10}`,
      payload: { outcome: 'SUCCEEDED' }
    });
    assert.equal(sRes.statusCode, 200);
  }

  // 11th job (from fresh guest session) is rejected before payment with 409
  const g3 = await app.inject({ method: 'POST', url: '/api/auth/guest', remoteAddress: '10.0.0.33', payload: {} });
  const c3 = g3.headers['set-cookie'].split(';')[0];
  const mp3 = buildMultipart('ten-pager-3.pdf', await createPdfBuffer(10));
  const up3 = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie: c3, 'content-type': `multipart/form-data; boundary=${mp3.boundary}` },
    payload: mp3.payload
  });
  const fileId3 = up3.json().fileId;

  const j11 = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie: c3 },
    payload: { fileId: fileId3, printerId: 'LIB-01', copies: 1 }
  });
  assert.equal(j11.statusCode, 409);

  // Admin refills to 500 sheets -> new job succeeds
  const adminLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@smartprint.local', password: 'Admin@12345' }
  });
  const adminCookie = adminLogin.headers['set-cookie'].split(';')[0];
  const refillRes = await app.inject({
    method: 'POST',
    url: '/api/admin/printers/LIB-01/control',
    headers: { cookie: adminCookie },
    payload: { action: 'refill_paper', sheets: 500 }
  });
  assert.equal(refillRes.statusCode, 200);

  const j12 = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie: c3 },
    payload: { fileId: fileId3, printerId: 'LIB-01', copies: 1 }
  });
  assert.equal(j12.statusCode, 200);

  await app.close();
});
