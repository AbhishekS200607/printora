import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetLocalStore, localStore } from '../../src/config/supabase.js';
import { repo } from '../../src/repositories/store.repository.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('Fix 1: 007_fix_claim_next_print_job returns id column and localStore claim returns id', async () => {
  const sql = fs.readFileSync(
    path.resolve(__dirname, '../../../supabase/migrations/007_fix_claim_next_print_job.sql'),
    'utf8'
  );
  assert.match(sql, /RETURNS TABLE\s*\(\s*id UUID,/i);

  resetLocalStore();
  const job = await repo.createPrintJob({
    order_code: 'SP-FIX1-001',
    printer_id: '11111111-1111-4111-8111-111111111101',
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    guest_session_id: null,
    status: 'QUEUED',
    document_name: 'test.pdf',
    total_pdf_pages: 1,
    page_range: 'all',
    selected_pages_count: 1,
    copies: 1,
    color_mode: 'bw',
    paper_size: 'A4',
    duplex: false,
    unit_price_paise: 200,
    total_amount_paise: 200,
    queued_at: new Date().toISOString()
  });

  const claimed = await repo.claimNextPrintJob('11111111-1111-4111-8111-111111111101', 'lease_abc', 90);
  assert.ok(claimed.id);
  assert.equal(claimed.id, job.id);
  assert.equal(localStore.printers.get('11111111-1111-4111-8111-111111111101').active_lease_job_id, job.id);
});

test('Fix 2: Admin rotates station agent token and agent authenticates with new token only', async () => {
  const { buildApp } = await import('../../src/app.js');
  const { sha256 } = await import('../../src/utils/crypto.js');
  resetLocalStore();
  const app = await buildApp();

  // Admin login
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@smartprint.local', password: 'Admin@12345' }
  });
  const rawCookie = loginRes.headers['set-cookie'];
  const adminCookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie).split(';')[0];

  const rotRes = await app.inject({
    method: 'POST',
    url: '/api/admin/printers/LIB-01/rotate-token',
    headers: { cookie: adminCookie }
  });
  assert.equal(rotRes.statusCode, 200);
  const { agentToken } = rotRes.json();
  assert.ok(agentToken.startsWith('pnt_'));
  assert.equal(localStore.printers.get('11111111-1111-4111-8111-111111111101').agent_token_hash, sha256(agentToken));

  // Old token rejected
  const badHb = await app.inject({
    method: 'POST',
    url: '/api/agent/heartbeat',
    headers: { 'x-printer-station': 'LIB-01', 'x-printer-token': 'agent-secret-lib-01' },
    payload: { status: 'online' }
  });
  assert.equal(badHb.statusCode, 401);

  // New token accepted
  const goodHb = await app.inject({
    method: 'POST',
    url: '/api/agent/heartbeat',
    headers: { 'x-printer-station': 'LIB-01', 'x-printer-token': agentToken },
    payload: { status: 'online' }
  });
  assert.equal(goodHb.statusCode, 200);

  await app.close();
});

test('Fix 4: Failed/REVIEW_REQUIRED job blocks queue and heartbeat cannot overwrite error status until admin resolves', async () => {
  const { buildApp } = await import('../../src/app.js');
  resetLocalStore();
  const app = await buildApp();

  const headers = { 'x-printer-station': 'LIB-01', 'x-printer-token': 'agent-secret-lib-01' };

  const j1 = await repo.createPrintJob({
    order_code: 'SP-FIX4-1', printer_id: '11111111-1111-4111-8111-111111111101',
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', guest_session_id: null,
    status: 'QUEUED', document_name: 'a.pdf', total_pdf_pages: 2, page_range: 'all',
    selected_pages_count: 2, copies: 1, color_mode: 'bw', paper_size: 'A4', duplex: false,
    unit_price_paise: 200, total_amount_paise: 400, queued_at: new Date(Date.now() - 2000).toISOString()
  });
  const j2 = await repo.createPrintJob({
    order_code: 'SP-FIX4-2', printer_id: '11111111-1111-4111-8111-111111111101',
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', guest_session_id: null,
    status: 'QUEUED', document_name: 'b.pdf', total_pdf_pages: 2, page_range: 'all',
    selected_pages_count: 2, copies: 1, color_mode: 'bw', paper_size: 'A4', duplex: false,
    unit_price_paise: 200, total_amount_paise: 400, queued_at: new Date().toISOString()
  });

  // Agent claims j1 and reports hardware fault -> REVIEW_REQUIRED + printer status 'error'
  const c1 = await app.inject({ method: 'POST', url: '/api/agent/claim', headers });
  assert.equal(c1.json().job.id, j1.id);

  await app.inject({
    method: 'POST',
    url: `/api/agent/jobs/${j1.id}/status`,
    headers,
    payload: { status: 'REVIEW_REQUIRED', failureReason: 'Paper jam' }
  });
  assert.equal(localStore.printers.get('11111111-1111-4111-8111-111111111101').status, 'error');

  // Heartbeat claiming 'online' MUST NOT overwrite 'error'
  const hb = await app.inject({ method: 'POST', url: '/api/agent/heartbeat', headers, payload: { status: 'online' } });
  assert.equal(hb.json().printer.status, 'error');

  // Next claim MUST be blocked while j1 is unresolved
  const c2 = await app.inject({ method: 'POST', url: '/api/agent/claim', headers });
  assert.equal(c2.json().job, null);

  // Admin cancels j1 -> printer returns to 'online' and j2 can now be claimed
  const loginRes = await app.inject({
    method: 'POST', url: '/api/auth/login',
    payload: { email: 'admin@smartprint.local', password: 'Admin@12345' }
  });
  const rawCookie = loginRes.headers['set-cookie'];
  const adminCookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie).split(';')[0];

  await app.inject({
    method: 'POST',
    url: `/api/admin/jobs/${j1.id}/resolve`,
    headers: { cookie: adminCookie },
    payload: { resolution: 'CANCELLED' }
  });
  assert.equal(localStore.printers.get('11111111-1111-4111-8111-111111111101').status, 'online');

  const c2After = await app.inject({ method: 'POST', url: '/api/agent/claim', headers });
  assert.equal(c2After.json().job.id, j2.id);

  await app.close();
});

test('Fix 5: Long-running job renews lease, prevents double-claim, and Pi reboot recovers without auto-reprinting', async () => {
  const { buildApp } = await import('../../src/app.js');
  const { runPrinterHealthPass } = await import('../../src/workers/printer-health.worker.js');
  resetLocalStore();
  const app = await buildApp();

  const cupsPrinter = localStore.printers.get('11111111-1111-4111-8111-111111111102');
  cupsPrinter.driver_type = 'cups';
  const headers = { 'x-printer-station': 'ENG-02', 'x-printer-token': 'agent-secret-eng-02' };

  const j1 = await repo.createPrintJob({
    order_code: 'SP-FIX5-1', printer_id: cupsPrinter.id,
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', guest_session_id: null,
    status: 'QUEUED', document_name: 'long.pdf', total_pdf_pages: 50, page_range: 'all',
    selected_pages_count: 50, copies: 1, color_mode: 'bw', paper_size: 'A4', duplex: false,
    unit_price_paise: 200, total_amount_paise: 10000, queued_at: new Date(Date.now() - 2000).toISOString()
  });
  const j2 = await repo.createPrintJob({
    order_code: 'SP-FIX5-2', printer_id: cupsPrinter.id,
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', guest_session_id: null,
    status: 'QUEUED', document_name: 'second.pdf', total_pdf_pages: 1, page_range: 'all',
    selected_pages_count: 1, copies: 1, color_mode: 'bw', paper_size: 'A4', duplex: false,
    unit_price_paise: 200, total_amount_paise: 200, queued_at: new Date().toISOString()
  });

  // Claim j1 -> FIFO picks j1
  const c1 = await app.inject({ method: 'POST', url: '/api/agent/claim', headers });
  assert.equal(c1.json().job.id, j1.id);
  const leaseToken = c1.json().leaseToken;

  // Simulate 90s passing while agent is still actively sending PRINTING progress -> renews lease
  cupsPrinter.lease_expires_at = new Date(Date.now() - 1000).toISOString();
  await app.inject({
    method: 'POST',
    url: `/api/agent/jobs/${j1.id}/status`,
    headers,
    payload: { status: 'PRINTING', pagesPrinted: 25, leaseToken }
  });
  assert.ok(new Date(cupsPrinter.lease_expires_at).getTime() > Date.now() + 60000);

  // Second claim must return null while j1 is PRINTING
  const c2 = await app.inject({ method: 'POST', url: '/api/agent/claim', headers });
  assert.equal(c2.json().job, null);

  // Simulate Pi reboot mid-print (lease expires without renewal) -> health pass flags REVIEW_REQUIRED (never auto-reprints)
  cupsPrinter.lease_expires_at = new Date(Date.now() - 1000).toISOString();
  await runPrinterHealthPass();
  assert.equal(localStore.print_jobs.get(j1.id).status, 'REVIEW_REQUIRED');
  assert.equal(cupsPrinter.status, 'offline');
  // j2 stays safely QUEUED
  assert.equal(localStore.print_jobs.get(j2.id).status, 'QUEUED');

  await app.close();
});

test('Fix 6: Mock simulate endpoints are blocked in production and when opt-in is false', async () => {
  const { buildApp } = await import('../../src/app.js');
  const { env } = await import('../../src/config/env.js');
  resetLocalStore();
  const app = await buildApp();

  const prevEnv = env.nodeEnv;
  const prevAllow = env.allowMockPayments;
  try {
    env.nodeEnv = 'production';
    env.allowMockPayments = false;

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/payments/checkout/ps_any/simulate',
      payload: { outcome: 'SUCCEEDED' }
    });
    assert.equal(r1.statusCode, 403);

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/payments/sessions/ps_any/simulate',
      payload: { outcome: 'SUCCEEDED' }
    });
    assert.equal(r2.statusCode, 403);
  } finally {
    env.nodeEnv = prevEnv;
    env.allowMockPayments = prevAllow;
    await app.close();
  }
});

test('Fix 7: validateProductionConfig refuses startup with default secrets, localDevMode, or mock payments', async () => {
  const { validateProductionConfig } = await import('../../src/config/env.js');

  assert.throws(
    () => validateProductionConfig({
      nodeEnv: 'production',
      localDevMode: true,
      supabaseUrl: 'https://x.supabase.co',
      supabaseAnonKey: 'a',
      supabaseServiceRoleKey: 'b',
      cookieSecret: 'x'.repeat(40),
      csrfSecret: 'y'.repeat(40),
      allowMockPayments: false
    }),
    /LOCAL_DEV_MODE/
  );

  assert.throws(
    () => validateProductionConfig({
      nodeEnv: 'production',
      localDevMode: false,
      supabaseUrl: 'https://x.supabase.co',
      supabaseAnonKey: 'a',
      supabaseServiceRoleKey: 'b',
      cookieSecret: 'smartprint-dev-cookie-secret-change-in-prod-32chars',
      csrfSecret: 'y'.repeat(40),
      allowMockPayments: false
    }),
    /COOKIE_SECRET/
  );

  const prevAllowMock = process.env.ALLOW_MOCK_PAYMENTS;
  delete process.env.ALLOW_MOCK_PAYMENTS;
  try {
    assert.doesNotThrow(() => validateProductionConfig({
      nodeEnv: 'production',
      localDevMode: false,
      supabaseUrl: 'https://x.supabase.co',
      supabaseAnonKey: 'anon-key',
      supabaseServiceRoleKey: 'service-key',
      cookieSecret: 'a9f8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0',
      csrfSecret: 'b9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0',
      allowMockPayments: false
    }));
  } finally {
    if (prevAllowMock !== undefined) process.env.ALLOW_MOCK_PAYMENTS = prevAllowMock;
  }
});

test('Fix 8: Agent reports real capabilities and backend rejects unsupported options', async () => {
  const { buildApp } = await import('../../src/app.js');
  const { PDFDocument } = await import('pdf-lib');
  resetLocalStore();
  const app = await buildApp();

  const headers = { 'x-printer-station': 'LIB-01', 'x-printer-token': 'agent-secret-lib-01' };

  // Real printer reports it is B/W-only, no duplex, A4-only
  const capRes = await app.inject({
    method: 'POST',
    url: '/api/agent/capabilities',
    headers,
    payload: {
      supports_color: false,
      supports_bw: true,
      supports_duplex: false,
      supported_paper_sizes: ['A4']
    }
  });
  assert.equal(capRes.statusCode, 200);
  assert.equal(capRes.json().capabilities.supports_color, false);

  // Guest uploads PDF and tries to request color -> rejected with UNSUPPORTED_OPTION
  const g = await app.inject({ method: 'POST', url: '/api/auth/guest' });
  const rawC = g.headers['set-cookie'];
  const cookie = (Array.isArray(rawC) ? rawC[0] : rawC).split(';')[0];

  const doc = await PDFDocument.create(); doc.addPage();
  const buf = Buffer.from(await doc.save());
  const b = '----Fix8Bound';
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="t.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${b}--\r\n`)
  ]);
  const up = await app.inject({
    method: 'POST',
    url: '/api/files/upload',
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${b}` },
    payload
  });

  const badJob = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { cookie },
    payload: { fileId: up.json().fileId, printerId: 'LIB-01', colorMode: 'color' }
  });
  assert.equal(badJob.statusCode, 400);
  assert.equal(badJob.json().error.code, 'UNSUPPORTED_OPTION');

  await app.close();
});
