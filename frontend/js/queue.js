import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { escapeHtml } from './auth.js';
import { formatPaise, formatDuration, formatIndianDateTime, statusBadgeClass } from './config.js';
import { subscribeRealtime } from './realtime.js';
import { initOfflineBanner, notify } from './notifications.js';
import { showModal } from './components/modal.js';

function formatTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function renderCircularProgressSvg(pct) {
  const r = 34;
  const circ = 2 * Math.PI * r;
  const offset = circ - (Math.max(0, Math.min(100, pct)) / 100) * circ;
  return `
    <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
      <circle cx="42" cy="42" r="${r}" fill="none" stroke="var(--surface-muted)" stroke-width="6"></circle>
      <circle cx="42" cy="42" r="${r}" fill="none" stroke="var(--primary)" stroke-width="6"
              stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${offset}"
              transform="rotate(-90 42 42)" style="transition:stroke-dashoffset 220ms ease;"></circle>
      <text x="42" y="47" text-anchor="middle" font-size="15" font-weight="700" fill="var(--text)">${Math.round(pct)}%</text>
    </svg>
  `;
}

export async function initStatusPage() {
  initOfflineBanner();
  await ensureGuestOrUserSession();

  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('jobId');
  if (!jobId) {
    window.location.href = '/index.html';
    return;
  }

  const heroEl = document.getElementById('status-hero');
  const timelineEl = document.getElementById('status-timeline');
  const pagesRowEl = document.getElementById('pages-progress-row');
  const collectCardEl = document.getElementById('collect-card');
  const actionsEl = document.getElementById('status-actions');
  const receiptEl = document.getElementById('receipt-card');
  let lastNotifiedStatus = null;

  async function maybeSendPickupPush(job, printer) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (localStorage.getItem(`sp_push_job:${job.id}`) !== '1') return;
    if (lastNotifiedStatus === job.status) return;
    if (job.status !== 'COMPLETED' && job.status !== 'REVIEW_REQUIRED') return;
    lastNotifiedStatus = job.status;
    localStorage.removeItem(`sp_push_job:${job.id}`);

    const title = job.status === 'COMPLETED'
      ? `Print Ready · ${job.order_code}`
      : `Action Needed · ${job.order_code}`;
    const body = job.status === 'COMPLETED'
      ? `Collect "${job.document_name}" from ${printer?.name || 'the printer tray'}.`
      : (job.failure_reason || 'Your print job requires admin review.');
    const reg = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
    if (reg?.showNotification) {
      reg.showNotification(title, {
        body,
        icon: '/assets/icons/favicon-512.png',
        data: { url: `/status.html?jobId=${encodeURIComponent(job.id)}` }
      }).catch(() => {});
    } else {
      new Notification(title, { body });
    }
  }

  async function loadStatus() {
    const data = await apiFetch(`/jobs/${jobId}`);
    const { job, printer, events, payment, receipt } = data;
    const totalPages = job.selected_pages_count * job.copies;
    const pct = totalPages > 0 ? Math.round((job.pages_printed / totalPages) * 100) : 0;
    const canCancel = ['DRAFT', 'VALIDATED', 'AWAITING_PAYMENT', 'HELD', 'QUEUED'].includes(job.status);

    await maybeSendPickupPush(job, printer);

    // Hero Section
    if (job.status === 'COMPLETED') {
      heroEl.innerHTML = `
        <svg class="success-check" viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r="28"></circle>
          <path d="M20 33 L29 42 L45 24"></path>
        </svg>
        <h2 style="font-size:1.45rem;font-weight:800;letter-spacing:-0.02em;">Printing complete</h2>
        <p style="color:var(--text-secondary);font-size:0.9375rem;">Order #${escapeHtml(job.order_code)}</p>
      `;
    } else if (['FAILED', 'REVIEW_REQUIRED', 'CANCELLED', 'EXPIRED'].includes(job.status)) {
      heroEl.innerHTML = `
        <span class="badge ${statusBadgeClass(job.status)}" style="font-size:0.95rem;padding:8px 16px;">${escapeHtml(job.status)}</span>
        <h2 style="font-size:1.3rem;font-weight:700;">Order #${escapeHtml(job.order_code)}</h2>
        <p style="color:var(--error);font-size:0.9rem;">${escapeHtml(job.failure_reason || 'This print job did not complete.')}</p>
      `;
    } else if (job.status === 'HELD') {
      if (job.release_pin) {
        heroEl.innerHTML = `
          <span class="demo-pill" style="font-size:0.85rem;padding:6px 14px;">Held Until At Station</span>
          <h2 style="font-size:1.35rem;font-weight:800;margin-top:6px;">Order #${escapeHtml(job.order_code)}</h2>
          <p style="color:var(--text-secondary);font-size:0.92rem;max-width:320px;">
            Enter this 4-digit Collection PIN on the Kiosk screen at <strong>${escapeHtml(printer?.name || 'the printer')}</strong>, or release now.
          </p>
          <div class="card" style="width:100%;max-width:260px;padding:16px;margin-top:6px;background:var(--primary-soft,#FFF0E6);border:1.5px solid rgba(242,107,15,0.35);">
            <div style="font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--text-secondary);">4-Digit Collection PIN</div>
            <div style="font-size:2.3rem;font-weight:800;letter-spacing:0.18em;color:var(--text);font-variant-numeric:tabular-nums;">${escapeHtml(job.release_pin)}</div>
          </div>
          <div class="row-wrap" style="justify-content:center;margin-top:8px;">
            <button type="button" id="release-qr-btn" class="btn btn-primary">I'm at the printer — Release Now</button>
            <a href="/release.html?station=${encodeURIComponent(printer?.station_code || 'LIB-01')}" class="btn btn-secondary">Open PIN Keypad</a>
          </div>
        `;
        document.getElementById('release-qr-btn')?.addEventListener('click', async () => {
          try {
            await apiFetch(`/jobs/${job.id}/release`, { method: 'POST', body: {} });
            notify('SUCCESS', 'Released to printer', 'Your job is now in the print queue.');
            await loadStatus();
          } catch (err) {
            notify('ERROR', 'Release failed', err.message);
          }
        });
      } else {
        heroEl.innerHTML = `
          <span class="demo-pill" style="font-size:0.85rem;padding:6px 14px;">Paid &amp; Held for Collection</span>
          <h2 style="font-size:1.35rem;font-weight:800;margin-top:6px;">Order #${escapeHtml(job.order_code)}</h2>
          <p style="color:var(--text-secondary);font-size:0.92rem;max-width:320px;">
            Your payment is confirmed. The link creator has the 4-digit Collection PIN to release &amp; print your copy at <strong>${escapeHtml(printer?.name || 'the printer')}</strong>.
          </p>
        `;
      }
    } else {
      const subText = job.status === 'QUEUED'
        ? `Queue #${job.queue_position || 1} · Est. wait ${formatDuration(job.estimated_wait_seconds)}`
        : 'Virtual printer is processing your document...';
      heroEl.innerHTML = `
        ${renderCircularProgressSvg(pct)}
        <h2 style="font-size:1.35rem;font-weight:800;">${job.status === 'PRINTING' ? 'Printing...' : 'Queued for print'}</h2>
        <p style="color:var(--text-secondary);font-size:0.9375rem;">Order #${escapeHtml(job.order_code)} · ${subText}</p>
      `;
    }

    // 3-step Reference Timeline
    const paidAt = payment?.confirmed_at || events.find((e) => e.to_status === 'QUEUED')?.created_at;
    const printingAt = job.started_at || events.find((e) => e.to_status === 'PRINTING')?.created_at;
    const completedAt = job.completed_at || events.find((e) => e.to_status === 'COMPLETED')?.created_at;

    const paidLabel = receipt?.summary_json?.statusLabel === 'Payment observed — demo mode'
      ? 'Payment observed — demo mode'
      : 'Payment confirmed';
    const steps = [
      { label: paidLabel, done: Boolean(paidAt), time: formatTime(paidAt) },
      { label: 'Printing', done: Boolean(printingAt) || job.status === 'COMPLETED', time: formatTime(printingAt) },
      { label: 'Completed', done: job.status === 'COMPLETED', time: formatTime(completedAt) }
    ];

    timelineEl.innerHTML = steps.map((s) => `
      <div class="timeline-item">
        <div class="timeline-left">
          <span class="timeline-dot ${s.done ? '' : 'pending'}">${s.done ? '✓' : '•'}</span>
          <span style="font-weight:${s.done ? '600' : '400'};color:${s.done ? 'var(--text)' : 'var(--text-secondary)'};">${s.label}</span>
        </div>
        <span style="font-size:0.875rem;color:var(--text-secondary);font-variant-numeric:tabular-nums;">${s.time || '—'}</span>
      </div>
    `).join('');

    pagesRowEl.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
      <span>${job.status === 'COMPLETED' ? totalPages : job.pages_printed} of ${totalPages} pages</span>
    `;

    // Collect your document mint card
    if (job.status === 'COMPLETED') {
      collectCardEl.style.display = 'flex';
      collectCardEl.innerHTML = `
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;">
          <polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>
        </svg>
        <div>
          <strong style="color:var(--primary);display:block;">Collect your document</strong>
          <span style="font-size:0.875rem;color:var(--text-secondary);">Your printout is ready at ${escapeHtml(printer?.name || '')} (${escapeHtml(printer?.location || '')}).</span>
        </div>
      `;
    } else if (job.status === 'HELD') {
      if (job.release_pin) {
        heroEl.innerHTML = `
          <span class="demo-pill" style="font-size:0.85rem;padding:6px 14px;">Held Until At Station</span>
          <h2 style="font-size:1.35rem;font-weight:800;margin-top:6px;">Order #${escapeHtml(job.order_code)}</h2>
          <p style="color:var(--text-secondary);font-size:0.92rem;max-width:320px;">
            Enter this 4-digit Collection PIN on the Kiosk screen at <strong>${escapeHtml(printer?.name || 'the printer')}</strong>, or release now.
          </p>
          <div class="card" style="width:100%;max-width:260px;padding:16px;margin-top:6px;background:var(--primary-soft,#FFF0E6);border:1.5px solid rgba(242,107,15,0.35);">
            <div style="font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:var(--text-secondary);">4-Digit Collection PIN</div>
            <div style="font-size:2.3rem;font-weight:800;letter-spacing:0.18em;color:var(--text);font-variant-numeric:tabular-nums;">${escapeHtml(job.release_pin)}</div>
          </div>
          <div class="row-wrap" style="justify-content:center;margin-top:8px;">
            <button type="button" id="release-qr-btn" class="btn btn-primary">I'm at the printer — Release Now</button>
            <a href="/release.html?station=${encodeURIComponent(printer?.station_code || 'LIB-01')}" class="btn btn-secondary">Open PIN Keypad</a>
          </div>
        `;
        document.getElementById('release-qr-btn')?.addEventListener('click', async () => {
          try {
            await apiFetch(`/jobs/${job.id}/release`, { method: 'POST', body: {} });
            notify('SUCCESS', 'Released to printer', 'Your job is now in the print queue.');
            await loadStatus();
          } catch (err) {
            notify('ERROR', 'Release failed', err.message);
          }
        });
      } else {
        heroEl.innerHTML = `
          <span class="demo-pill" style="font-size:0.85rem;padding:6px 14px;">Paid &amp; Held for Collection</span>
          <h2 style="font-size:1.35rem;font-weight:800;margin-top:6px;">Order #${escapeHtml(job.order_code)}</h2>
          <p style="color:var(--text-secondary);font-size:0.92rem;max-width:320px;">
            Your payment is confirmed. The link creator has the 4-digit Collection PIN to release &amp; print your copy at <strong>${escapeHtml(printer?.name || 'the printer')}</strong>.
          </p>
        `;
      }
    } else {
      collectCardEl.style.display = 'none';
    }

    // Actions
    const isPushPending = ['HELD', 'QUEUED', 'ASSIGNED', 'PRINTING'].includes(job.status);
    const pushSupported = 'Notification' in window && Notification.permission !== 'denied';
    const pushEnabled = localStorage.getItem(`sp_push_job:${job.id}`) === '1' && Notification.permission === 'granted';
    const isLinkCreator = Boolean(
      job.shared_from_file_id &&
      (job.release_pin || localStorage.getItem('sp_last_shared_file_id') === job.shared_from_file_id)
    );
    actionsEl.innerHTML = `
      ${isLinkCreator ? `<a href="/share.html?fileId=${encodeURIComponent(job.shared_from_file_id)}" class="btn btn-secondary btn-block">Back to Class Share Hub (Who Paid &amp; PINs)</a>` : ''}
      <a href="/index.html" class="btn btn-primary btn-block">Done</a>
      <div class="row-wrap" style="justify-content:center;">
        ${isPushPending && pushSupported ? `<button type="button" id="notify-pickup-btn" class="btn btn-secondary">${pushEnabled ? 'Alerts On ✓' : 'Notify me when ready'}</button>` : ''}
        ${receipt ? `<button type="button" id="print-receipt-btn" class="btn btn-ghost">Print Receipt</button>` : ''}
        ${canCancel ? `<button type="button" id="cancel-job-btn" class="btn btn-ghost" style="color:var(--error);">Cancel Job</button>` : ''}
      </div>
    `;

    document.getElementById('notify-pickup-btn')?.addEventListener('click', async () => {
      if (!('Notification' in window)) return;
      const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      if (perm === 'granted') {
        localStorage.setItem(`sp_push_job:${job.id}`, '1');
        notify('SUCCESS', 'Pickup alerts enabled', 'We will notify you when printing completes.');
        await loadStatus();
      } else {
        notify('WARNING', 'Notifications blocked', 'Allow notifications in browser settings to receive pickup alerts.');
      }
    });

    document.getElementById('print-receipt-btn')?.addEventListener('click', () => window.print());
    document.getElementById('cancel-job-btn')?.addEventListener('click', async () => {
      const ok = await showModal({
        title: 'Cancel Print Job?',
        bodyHtml: 'Your temporary PDF will be permanently deleted.',
        confirmText: 'Yes, Cancel',
        danger: true
      });
      if (!ok) return;
      try {
        await apiFetch(`/jobs/${job.id}/cancel`, { method: 'POST' });
        notify('SUCCESS', 'Job cancelled', 'Temporary PDF deleted.');
        await loadStatus();
      } catch (err) {
        notify('ERROR', 'Cancel failed', err.message);
      }
    });

    if (receipt) {
      const colorText = job.color_mode === 'auto'
        ? `Smart Split (${job.color_pages_count || 0}C / ${job.bw_pages_count || 0}B&W)`
        : (job.color_mode === 'color' ? 'Colour' : 'B&W');
      const sidesText = job.duplex ? 'Double-sided' : 'Single-sided';
      const nUpText = `${job.pages_per_sheet || 1}-up`;
      const orientText = (job.orientation || 'portrait') === 'landscape' ? 'Landscape' : 'Portrait';
      const statusBadge = receipt.summary_json?.statusLabel || (receipt.is_simulated ? 'Demo Paid' : 'Paid');
      const paymentMethod = receipt.is_simulated
        ? 'Demo Checkout (Simulated)'
        : (payment?.utr ? `UPI · UTR ${payment.utr}` : 'UPI Payment');

      receiptEl.style.display = 'flex';
      receiptEl.innerHTML = `
        <div class="receipt-head">
          <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;">
            <span class="brand-wordmark" style="font-size:1.2rem;white-space:nowrap;">printora<span class="brand-wordmark-dot">.</span></span>
            <span class="brand-tagline">Printing, Simplified.</span>
          </div>
          <span class="demo-pill" style="font-size:0.74rem;padding:3px 10px;">${escapeHtml(statusBadge)}</span>
        </div>

        <hr class="receipt-divider" />

        <div class="receipt-meta-grid">
          <div>
            <span class="receipt-meta-label">Receipt No</span>
            <span class="receipt-meta-value">${escapeHtml(receipt.receipt_number)}</span>
          </div>
          <div style="text-align:right;">
            <span class="receipt-meta-label">Order Code</span>
            <span class="receipt-meta-value">${escapeHtml(job.order_code || '—')}</span>
          </div>
          <div>
            <span class="receipt-meta-label">Issued</span>
            <span class="receipt-meta-value">${escapeHtml(formatIndianDateTime(receipt.issued_at))}</span>
          </div>
          <div style="text-align:right;">
            <span class="receipt-meta-label">Station</span>
            <span class="receipt-meta-value">${escapeHtml(printer?.station_code || printer?.name || '—')}</span>
          </div>
        </div>

        <hr class="receipt-divider" />

        <div class="receipt-rows">
          <div class="receipt-row">
            <span class="receipt-row-label">Document</span>
            <span class="receipt-row-value">${escapeHtml(job.document_name)}</span>
          </div>
          <div class="receipt-row">
            <span class="receipt-row-label">Pages &amp; Copies</span>
            <span class="receipt-row-value">${totalPages} page${totalPages === 1 ? '' : 's'} × ${job.copies || 1} cop${(job.copies || 1) === 1 ? 'y' : 'ies'}</span>
          </div>
          <div class="receipt-row">
            <span class="receipt-row-label">Colour</span>
            <span class="receipt-row-value">${escapeHtml(colorText)}</span>
          </div>
          <div class="receipt-row">
            <span class="receipt-row-label">Layout</span>
            <span class="receipt-row-value">${escapeHtml(`${sidesText} · ${nUpText} · ${orientText} · ${job.paper_size || 'A4'}`)}</span>
          </div>
          <div class="receipt-row">
            <span class="receipt-row-label">Payment</span>
            <span class="receipt-row-value">${escapeHtml(paymentMethod)}</span>
          </div>
        </div>

        <div class="receipt-total-bar">
          <span class="receipt-total-label">Total Paid</span>
          <span class="receipt-total-amount">${formatPaise(receipt.amount_paise)}</span>
        </div>

        <div class="receipt-foot">
          <div class="receipt-barcode" aria-hidden="true"></div>
          <span>${escapeHtml(printer?.name || 'Printora Station')}${printer?.location ? ` · ${escapeHtml(printer.location)}` : ''}</span>
        </div>
      `;
    }
  }

  await loadStatus();
  subscribeRealtime(
    {
      'job.updated': (j) => { if (j.id === jobId) loadStatus(); },
      'job.progress': (p) => { if (p.jobId === jobId) loadStatus(); },
      'queue.updated': loadStatus
    },
    loadStatus
  );
}
