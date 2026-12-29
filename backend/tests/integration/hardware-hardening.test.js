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
