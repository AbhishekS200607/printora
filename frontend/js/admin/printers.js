import { apiFetch } from '../api.js';
import { escapeHtml } from '../auth.js';
import { statusBadgeClass } from '../config.js';
import { notify } from '../notifications.js';
import { subscribeRealtime } from '../realtime.js';
import { renderQrSvg } from '../components/qr.js';
import { requireAdminPage } from './dashboard.js';

export async function initAdminPrinters() {
  const session = await requireAdminPage();
  if (!session) return;

  const listEl = document.getElementById('admin-printers-list');

  async function loadPrinters() {
    const { printers } = await apiFetch('/admin/printers');
    listEl.innerHTML = printers.map((p) => {
      const stationUrl = p.qr?.qrUrl || `${window.location.origin}/?station=${encodeURIComponent(p.station_code)}`;
      const scanId = p.qr?.kioskToken || '—';
      return `
        <article class="card stack-md">
          <div class="row-between" style="flex-wrap:wrap;">
            <div>
              <strong>${escapeHtml(p.station_code)} — ${escapeHtml(p.name)}</strong>
              <div style="font-size:0.875rem;color:var(--text-secondary);">${escapeHtml(p.location)} • Paper: ${p.paper_level}% (${p.availableSheets ?? p.paperSheets ?? 500} / ${p.paperCapacitySheets ?? p.paper_capacity_sheets ?? 500} sheets avail) • Toner: ${p.toner_level}%</div>
            </div>
            <span class="badge ${statusBadgeClass(p.status)}">${escapeHtml(p.status.toUpperCase())}</span>
          </div>
          <div class="row-wrap" style="align-items:center;">
            <div aria-label="QR for ${escapeHtml(p.station_code)}" style="width:92px;height:92px;padding:4px;background:#FFFFFF;border:1px solid var(--border);border-radius:10px;display:grid;place-items:center;flex-shrink:0;">
              ${renderQrSvg(stationUrl, { sizePx: 82 })}
            </div>
            <div class="stack-sm" style="flex:1;">
              <div style="font-size:0.8rem;color:var(--text-secondary);">Active Scan ID: <code>${escapeHtml(scanId)}</code> · Target: <code>${escapeHtml(stationUrl)}</code></div>
              <div class="row-wrap">
                <button class="btn btn-secondary" data-pid="${p.id}" data-act="set_online">Set Online</button>
                <button class="btn btn-secondary" data-pid="${p.id}" data-act="set_offline">Set Offline</button>
                <button class="btn btn-secondary" data-pid="${p.id}" data-act="refill_paper" data-cap="${p.paperCapacitySheets ?? 500}">Refill Paper</button>
                <button class="btn btn-secondary" data-pid="${p.id}" data-act="clear_jam">Clear Jam</button>
                <button class="btn btn-danger" data-pid="${p.id}" data-act="paper_jam">Inject Jam</button>
                <button class="btn btn-danger" data-pid="${p.id}" data-act="paper_empty">Inject Paper Empty</button>
                <button class="btn btn-secondary" data-rotate-qr="${escapeHtml(p.station_code)}">Rotate QR</button>
                <button class="btn btn-secondary" data-test-page="${p.id}">Print Test Page</button>
                <button class="btn btn-primary" data-rotate="${p.id}">Rotate Agent Token</button>
                <a class="btn btn-secondary" href="/kiosk.html?station=${encodeURIComponent(p.station_code)}" target="_blank" rel="noopener">Kiosk Display ↗</a>
              </div>
            </div>
          </div>
        </article>
      `;
    }).join('');

    listEl.querySelectorAll('[data-rotate-qr]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.rotateQr;
        await apiFetch(`/kiosk/${encodeURIComponent(code)}/rotate-qr`, { method: 'POST', body: {} });
        notify('SUCCESS', 'QR rotated', `Generated fresh backend QR for ${code}.`);
        await loadPrinters();
      });
    });

    listEl.querySelectorAll('[data-test-page]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await apiFetch(`/admin/printers/${btn.dataset.testPage}/test-page`, { method: 'POST', body: {} });
          notify('SUCCESS', 'Test page queued', `Calibration job ${res.orderCode} queued.`);
        } catch (err) {
          notify('ERROR', 'Test page failed', err.message);
        } finally {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-rotate]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiFetch(`/admin/printers/${btn.dataset.rotate}/rotate-token`, { method: 'POST' });
        alert(`New Agent Token for ${res.stationCode} (copy now — shown once):\n\n${res.agentToken}`);
        notify('SUCCESS', 'Token rotated', `New agent token generated for ${res.stationCode}.`);
      });
    });

    listEl.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const body = { action: btn.dataset.act };
        if (btn.dataset.act === 'refill_paper') {
          const cap = btn.dataset.cap || '500';
          const entered = window.prompt('Enter paper sheet count after refill:', cap);
          if (entered === null) return;
          const num = Number(entered);
          if (Number.isFinite(num) && num > 0) body.sheets = Math.round(num);
        }
        await apiFetch(`/admin/printers/${btn.dataset.pid}/control`, {
          method: 'POST',
          body
        });
        notify('SUCCESS', 'Printer updated', `Action "${btn.dataset.act}" applied.`);
        await loadPrinters();
      });
    });
  }

  await loadPrinters();
  subscribeRealtime({ 'printer.updated': loadPrinters, 'kiosk.qr_rotated': loadPrinters }, loadPrinters);
}
