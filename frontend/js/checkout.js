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
    window.location.href = '/index.html';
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
        <strong>${currentJob.color_mode === 'auto' ? `Smart Split (${currentJob.color_pages_count || 0}C / ${currentJob.bw_pages_count || 0}B&W)` : (currentJob.color_mode === 'color' ? 'Colour' : 'B&W')} · ${currentJob.duplex ? 'Double-sided' : 'Single-sided'}</strong>
      </div>
      <div class="grouped-row" style="font-size:1.15rem;">
        <strong>Total</strong>
        <strong style="color:var(--primary);">${formatPaise(currentJob.total_amount_paise)}</strong>
      </div>
    `;

    const qrDetailsEl = document.getElementById('checkout-qr-details');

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

      if (currentPayment.status === 'SUCCEEDED') {
        if (countdownTimer) clearInterval(countdownTimer);
        countdownEl.textContent = 'PAID';
        statusRowEl.style.flexDirection = 'column';
        statusRowEl.innerHTML = `
          <div style="width:44px;height:44px;border-radius:9999px;background:var(--success-soft);color:var(--success);display:grid;place-items:center;font-size:1.25rem;font-weight:800;">✓</div>
          <strong style="font-size:1.05rem;color:var(--success);">Payment confirmed!</strong>
          <span style="font-size:0.86rem;color:var(--text-secondary);">Redirecting to live print status…</span>
        `;
        setTimeout(() => {
          window.location.href = `/status.html?jobId=${encodeURIComponent(jobId)}`;
        }, 700);
      } else if (currentPayment.status === 'PENDING') {
        startCountdown(currentPayment.expires_at);
        if (qrDetailsEl) qrDetailsEl.style.display = 'block';
        sameDeviceBtn.style.display = 'inline-flex';
        const isQueued = currentPayment.slot_status === 'QUEUED' && currentPayment.queue_position > 1;
        statusRowEl.style.flexDirection = isQueued ? 'column' : 'row';
        statusRowEl.innerHTML = isQueued
          ? `
            <div class="row-wrap" style="justify-content:center;gap:8px;">
              <div class="spinner-ring" aria-hidden="true"></div>
              <strong style="font-size:0.98rem;">Payment pending (Queue #${currentPayment.queue_position})</strong>
            </div>
            <span style="font-size:0.84rem;color:var(--text-secondary);">Waiting for the active checkout ahead of you to finish.</span>
          `
          : `
            <div class="spinner-ring" aria-hidden="true"></div>
            <strong style="font-size:0.95rem;">Awaiting confirmation</strong>
          `;
      } else {
        if (countdownTimer) clearInterval(countdownTimer);
        const st = currentPayment.status;
        countdownEl.textContent = st;
        if (qrDetailsEl) qrDetailsEl.style.display = 'none';
        sameDeviceBtn.style.display = 'none';

        const isReview = ['REVIEW_REQUIRED', 'AMOUNT_MISMATCH'].includes(st);
        const title = st === 'EXPIRED'
          ? 'Payment session expired'
          : isReview
            ? 'Payment under review'
            : 'Payment failed';
        const fallbackMsg = st === 'EXPIRED'
          ? 'This checkout timer ran out before payment was confirmed.'
          : isReview
            ? 'An admin is checking this transaction before releasing your print.'
            : 'Your payment did not go through. No print job was queued.';

        statusRowEl.style.flexDirection = 'column';
        statusRowEl.innerHTML = `
          <div style="width:44px;height:44px;border-radius:9999px;background:${isReview ? 'var(--warning-soft)' : 'var(--error-soft)'};color:${isReview ? 'var(--warning)' : 'var(--error)'};display:grid;place-items:center;font-size:1.2rem;font-weight:800;">!</div>
          <strong style="font-size:1.05rem;color:${isReview ? 'var(--warning)' : 'var(--error)'};">${title}</strong>
          <span style="font-size:0.875rem;color:var(--text-secondary);max-width:340px;">${escapeHtml(currentPayment.failure_reason || fallbackMsg)}</span>
          ${!isReview ? `<button id="retry-payment-btn" type="button" class="btn btn-primary" style="margin-top:6px;min-height:42px;padding:0 22px;">Try payment again</button>` : ''}
        `;

        document.getElementById('retry-payment-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          btn.textContent = 'Starting new session…';
          try {
            const created = await apiFetch('/payments/sessions', {
              method: 'POST',
              body: { jobId, idempotencyKey: `pay_${jobId}_${Date.now()}` }
            });
            currentPayment = created.payment;
            qrRenderedForSession = null;
            notify('INFORMATION', 'New checkout ready', 'Please complete payment before the timer expires.');
            await loadOrder();
          } catch (err) {
            btn.disabled = false;
            btn.textContent = 'Try payment again';
            notify('ERROR', 'Could not retry payment', err.message);
          }
        });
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
      window.location.href = '/index.html';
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
      window.location.href = '/index.html';
    } catch (err) {
      cancelBtn.disabled = false;
      if (err.status === 409) {
        window.location.href = '/index.html';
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
