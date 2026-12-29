import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { escapeHtml } from './auth.js';
import { formatPaise, statusBadgeClass } from './config.js';
import { subscribeRealtime } from './realtime.js';
import { initOfflineBanner, notify } from './notifications.js';
import { renderQrSvg } from './components/qr.js';
import { showModal } from './components/modal.js';
import { getStationDisplay } from './station.js';

export async function initCheckoutPage() {
  initOfflineBanner();
  await ensureGuestOrUserSession();

  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('jobId');
  if (!jobId) {
    window.location.href = '/';
    return;
  }

  const summaryEl = document.getElementById('order-summary-card');
  const qrBoxEl = document.getElementById('qr-svg-container');
  const statusRowEl = document.getElementById('payment-awaiting-row');
  const countdownEl = document.getElementById('expiry-countdown');
  const sameDeviceBtn = document.getElementById('same-device-pay-btn');
  const cancelBtn = document.getElementById('cancel-checkout-btn');

  let currentJob = null;
  let currentPayment = null;
  let countdownTimer = null;
  let qrRenderedForSession = null;

  function startCountdown(expiresAtIso) {
    if (countdownTimer) clearInterval(countdownTimer);
    const targetMs = new Date(expiresAtIso).getTime();

    const tick = () => {
      const diffSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
      const mm = String(Math.floor(diffSec / 60)).padStart(2, '0');
      const ss = String(diffSec % 60).padStart(2, '0');
      countdownEl.textContent = `${mm}:${ss}`;
      if (diffSec <= 0) {
        clearInterval(countdownTimer);
        loadOrder();
      }
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  async function loadOrder() {
    const data = await apiFetch(`/jobs/${jobId}`);
    currentJob = data.job;
    currentPayment = data.payment;

    if (['QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED'].includes(currentJob.status)) {
      window.location.href = `/status.html?jobId=${encodeURIComponent(jobId)}`;
      return;
    }

    if (!currentPayment && ['VALIDATED', 'AWAITING_PAYMENT'].includes(currentJob.status)) {
      const created = await apiFetch('/payments/sessions', {
        method: 'POST',
        body: { jobId, idempotencyKey: `pay_${jobId}` }
      });
      currentPayment = created.payment;
    }

    let stationOnline = true;
    try {
      const { printer } = await apiFetch(`/printers/${encodeURIComponent(currentJob.printer_id)}`);
      const disp = getStationDisplay(printer);
      stationOnline = disp.isOnline;
      const pillEl = document.getElementById('checkout-station-pill');
      const pillTextEl = document.getElementById('checkout-station-text');
      if (pillEl) pillEl.className = `status-pill ${disp.pillClass}`;
      if (pillTextEl) pillTextEl.textContent = disp.label;
    } catch {}

    const offlineBanner = document.getElementById('checkout-offline-banner');
    if (offlineBanner) offlineBanner.style.display = stationOnline ? 'none' : 'block';
    if (!stationOnline) {
      sameDeviceBtn.style.pointerEvents = 'none';
      sameDeviceBtn.style.opacity = '0.5';
      sameDeviceBtn.setAttribute('aria-disabled', 'true');
      document.querySelectorAll('[data-sim-outcome]').forEach((b) => { b.disabled = true; });
    } else {
      sameDeviceBtn.style.pointerEvents = 'auto';
      sameDeviceBtn.style.opacity = '1';
      sameDeviceBtn.removeAttribute('aria-disabled');
      document.querySelectorAll('[data-sim-outcome]').forEach((b) => { b.disabled = false; });
    }

    summaryEl.className = 'grouped-list';
    summaryEl.innerHTML = `
      <div class="grouped-row">
        <span style="color:var(--text-secondary);">File</span>
        <strong style="max-width:62%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(currentJob.document_name)}</strong>
      </div>
      <div class="grouped-row">
        <span style="color:var(--text-secondary);">Pages & Copies</span>
        <strong>${currentJob.selected_pages_count} pages × ${currentJob.copies}</strong>
      </div>
      <div class="grouped-row">
        <span style="color:var(--text-secondary);">Print</span>
        <strong>${currentJob.color_mode === 'color' ? 'Colour' : 'B&W'} · ${currentJob.duplex ? 'Double-sided' : 'Single-sided'}</strong>
      </div>
      <div class="grouped-row" style="font-size:1.15rem;">
        <strong>Total</strong>
        <strong style="color:var(--primary);">${formatPaise(currentJob.total_amount_paise)}</strong>
      </div>
    `;

    if (currentPayment) {
      const upiCfg = data.upiConfig || {};
      const isLive = upiCfg.environment === 'live' && upiCfg.upiUri;
      const demoUrl = `${window.location.origin}/demo-pay.html?session=${encodeURIComponent(currentPayment.payment_session_id)}`;
      const qrPayload = isLive ? upiCfg.upiUri : demoUrl;
      if (qrRenderedForSession !== currentPayment.payment_session_id) {
        qrBoxEl.innerHTML = renderQrSvg(qrPayload, { sizePx: 188 });
        qrRenderedForSession = currentPayment.payment_session_id;
      }
      const upiMetaEl = document.getElementById('upi-recipient-meta');
      if (upiMetaEl) {
        upiMetaEl.textContent = `${upiCfg.recipientName || 'Printora Test Campus'} (${upiCfg.upiId || 'printora.test@okaxis'}) · Ref: ${currentJob.order_code}`;
      }
      const envPillEl = document.getElementById('checkout-env-pill');
      if (envPillEl) {
        envPillEl.textContent = isLive ? 'Bank-Approved UPI' : 'Demo payment';
      }
      sameDeviceBtn.href = isLive ? upiCfg.upiUri : demoUrl;
      sameDeviceBtn.textContent = isLive ? 'Pay with UPI App' : 'Pay now (Demo)';

      if (currentPayment.status === 'PENDING') {
        startCountdown(currentPayment.expires_at);
        statusRowEl.innerHTML = `
          <div class="spinner-ring" aria-hidden="true"></div>
          <strong style="font-size:0.95rem;">Awaiting confirmation</strong>
        `;
      } else {
        if (countdownTimer) clearInterval(countdownTimer);
        countdownEl.textContent = currentPayment.status;
        statusRowEl.innerHTML = `
          <span class="badge ${statusBadgeClass(currentPayment.status)}">${escapeHtml(currentPayment.status)}</span>
          <span style="font-size:0.875rem;color:var(--error);">${escapeHtml(currentPayment.failure_reason || '')}</span>
        `;
      }
    }
  }

  document.querySelectorAll('[data-sim-outcome]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentPayment) return;
      const outcome = btn.getAttribute('data-sim-outcome');
      btn.disabled = true;
      try {
        const res = await apiFetch(`/payments/sessions/${currentPayment.payment_session_id}/simulate`, {
          method: 'POST',
          body: { outcome, delayMs: outcome === 'DELAYED' ? 1200 : 0 }
        });
        if (res.payment?.status === 'SUCCEEDED') {
          notify('SUCCESS', 'Payment confirmed', 'Starting print job...');
          window.location.href = `/status.html?jobId=${encodeURIComponent(jobId)}`;
        } else {
          notify('WARNING', `Payment ${res.payment?.status}`, res.payment?.failure_reason || 'Status updated.');
          await loadOrder();
        }
      } catch (err) {
        notify('ERROR', 'Simulation failed', err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });

  cancelBtn.addEventListener('click', async () => {
    if (currentJob && !['DRAFT', 'VALIDATED', 'AWAITING_PAYMENT', 'QUEUED'].includes(currentJob.status)) {
      window.location.href = '/';
      return;
    }
    const ok = await showModal({
      title: 'Cancel Checkout?',
      bodyHtml: 'Your order will be cancelled and your temporary PDF will be deleted.',
      confirmText: 'Yes, Cancel',
      danger: true
    });
    if (!ok) return;
    cancelBtn.disabled = true;
    try {
      await apiFetch(`/jobs/${jobId}/cancel`, { method: 'POST' });
      window.location.href = '/';
    } catch (err) {
      cancelBtn.disabled = false;
      if (err.status === 409) {
        window.location.href = '/';
        return;
      }
      notify('ERROR', 'Cancel failed', err.message);
    }
  });

  await loadOrder();
  subscribeRealtime(
    {
      'payment.updated': (p) => {
        if (p.job?.id === jobId || p.jobId === jobId) {
          loadOrder();
        }
      }
    },
    loadOrder
  );
}
