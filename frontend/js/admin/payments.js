import { apiFetch } from '../api.js';
import { escapeHtml } from '../auth.js';
import { formatPaise, statusBadgeClass, formatIndianDateTime } from '../config.js';
import { notify } from '../notifications.js';
import { subscribeRealtime } from '../realtime.js';
import { requireAdminPage } from './dashboard.js';

export async function initAdminPayments() {
  const session = await requireAdminPage();
  if (!session) return;

  const tbody = document.getElementById('admin-payments-body');
  const recBody = document.getElementById('reconciliation-body');
  const gmailObsBody = document.getElementById('gmail-obs-body');
  const gmailStatusText = document.getElementById('gmail-status-text');
  gmailStatusText?.closest('section')?.setAttribute('hidden', '');
  const gmailConnectBtn = document.getElementById('gmail-connect-btn');
  const gmailPollBtn = document.getElementById('gmail-poll-btn');
  const settingsForm = document.getElementById('payment-settings-form');
  const upiConfigForm = document.getElementById('upi-config-form');
  const gmailSettingsForm = document.getElementById('gmail-settings-form');
  const healthPillsEl = document.getElementById('payment-health-pills');
  const observeForm = document.getElementById('observe-form');

  async function loadAll() {
    const [{ payments }, { settings }, { config: upiConfig }, { transactions }, gmailStatus, { observations }] = await Promise.all([
      apiFetch('/admin/payments'),
      apiFetch('/admin/payment-settings'),
      apiFetch('/admin/upi-config'),
      apiFetch('/admin/reconciliation'),
      apiFetch('/admin/gmail/status'),
      apiFetch('/admin/gmail/observations')
    ]);

    document.getElementById('upi-recipient').value = upiConfig.recipientName || '';
    document.getElementById('upi-id').value = upiConfig.upiId || '';
    document.getElementById('upi-env').value = upiConfig.environment || 'test';
    document.getElementById('upi-approved').checked = Boolean(upiConfig.bankApprovedMerchant);

    gmailStatusText.textContent = gmailStatus.connected
      ? `Connected test mailbox: ${gmailStatus.mailboxEmail}`
      : gmailStatus.configured
        ? 'OAuth configured — click Connect Test Gmail to authorize test mailbox.'
        : 'Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env to connect a test mailbox.';
    gmailPollBtn.disabled = !gmailStatus.connected;

    if (gmailStatus.settings) {
      document.getElementById('gm-query').value = gmailStatus.settings.testQuery || 'is:unread';
      document.getElementById('gm-grace').value = gmailStatus.settings.delayedEmailGraceMinutes ?? 15;
    }

    if (gmailStatus.health && healthPillsEl) {
      const h = gmailStatus.health;
      healthPillsEl.innerHTML = `
        <span class="badge ${h.database === 'connected' ? 'badge-success' : 'badge-info'}">DB: ${escapeHtml(h.database)}</span>
        <span class="badge ${h.gmailOAuth === 'connected' ? 'badge-success' : 'badge-warning'}">Gmail: ${escapeHtml(h.gmailOAuth)}</span>
        <span class="badge ${h.verification?.authoritativeApiAvailable ? 'badge-success' : 'badge-neutral'}">Verify: ${escapeHtml(h.verification?.adapter || 'manual')}</span>
        <span class="badge ${h.virtualPrintersOnline > 0 ? 'badge-success' : 'badge-error'}">Printers Online: ${h.virtualPrintersOnline}</span>
      `;
    }

    document.getElementById('ps-ttl').value = settings.sessionTtlMinutes;
    document.getElementById('ps-fifo').checked = Boolean(settings.fifoExclusiveSlot);
    document.getElementById('ps-mock').checked = Boolean(settings.allowMockPayments);

    const sortedPayments = [...payments].sort((a, b) => {
      const aRev = ['REVIEW_REQUIRED', 'AMOUNT_MISMATCH'].includes(a.status) ? 0 : ['FAILED', 'EXPIRED'].includes(a.status) ? 1 : 2;
      const bRev = ['REVIEW_REQUIRED', 'AMOUNT_MISMATCH'].includes(b.status) ? 0 : ['FAILED', 'EXPIRED'].includes(b.status) ? 1 : 2;
      if (aRev !== bRev) return aRev - bRev;
      return new Date(b.created_at) - new Date(a.created_at);
    });

    tbody.innerHTML = sortedPayments.map((p) => {
      const needsReview = ['REVIEW_REQUIRED', 'AMOUNT_MISMATCH'].includes(p.status);
      const isFailure = needsReview || ['FAILED', 'EXPIRED'].includes(p.status);
      return `
        <tr class="${isFailure ? 'row-review' : ''}">
          <td>
            <strong>${escapeHtml(p.order_code || '—')}</strong>
            <div style="font-size:0.76rem;color:var(--text-secondary);">${formatIndianDateTime(p.created_at)}</div>
          </td>
          <td style="font-family:var(--font-mono);font-size:0.8rem;">${escapeHtml(p.payment_session_id)}</td>
          <td>${p.queue_position ? `#${p.queue_position} (${escapeHtml(p.slot_status || 'ACTIVE')})` : escapeHtml(p.slot_status || 'DONE')}</td>
          <td><strong>${formatPaise(p.amount_paise)}</strong></td>
          <td><span class="badge ${statusBadgeClass(p.status)}">${escapeHtml(p.status)}</span></td>
          <td style="font-size:0.825rem;color:${isFailure ? 'var(--error)' : 'var(--text-secondary)'};max-width:260px;">${escapeHtml(p.failure_reason || '—')}</td>
          <td>
            ${needsReview ? `<button class="btn btn-primary btn-xs" data-resolve-pay="${p.id}">Mark as resolved</button>` : `<span style="font-size:0.8rem;color:var(--text-secondary);">${p.is_simulated ? 'Demo' : 'Live'}</span>`}
          </td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="7" class="admin-state-box">No payment records yet.</td></tr>`;

    tbody.querySelectorAll('[data-resolve-pay]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/admin/payments/${btn.dataset.resolvePay}/resolve`, {
          method: 'POST',
          body: { resolution: 'REFUNDED', note: 'Marked as resolved by admin' }
        });
        notify('SUCCESS', 'Payment resolved', 'Payment marked as resolved.');
        await loadAll();
      });
    });

    recBody.innerHTML = transactions.map((t) => `
      <tr>
        <td style="font-family:var(--font-mono);font-size:0.85rem;">${escapeHtml(t.transaction_id)}</td>
        <td>${escapeHtml(t.source)}</td>
        <td><strong>${formatPaise(t.observed_amount_paise)}</strong></td>
        <td><span class="badge ${t.reconciliation_status === 'MATCHED' ? 'badge-success' : 'badge-warning'}">${escapeHtml(t.reconciliation_status)}</span></td>
        <td style="font-size:0.85rem;color:var(--text-secondary);">${escapeHtml(t.notes)}</td>
        <td>${new Date(t.observed_at).toLocaleString()}</td>
      </tr>
    `).join('') || `<tr><td colspan="6">No synthetic observations yet.</td></tr>`;

    gmailObsBody.innerHTML = observations.map((o) => {
      const canReconcile = ['PENDING_RECONCILIATION', 'AMBIGUOUS_REVIEW', 'DELAYED_REVIEW'].includes(o.status) && o.matched_payment_id;
      return `
        <tr>
          <td style="font-family:var(--font-mono);font-size:0.8rem;">${escapeHtml(o.gmail_message_id)}</td>
          <td style="font-family:var(--font-mono);font-size:0.85rem;">${escapeHtml(o.utr_number || 'Missing')}</td>
          <td style="font-size:0.85rem;">${escapeHtml(o.sender)}</td>
          <td><strong>${o.received_amount_paise != null ? formatPaise(o.received_amount_paise) : '—'}</strong></td>
          <td style="font-size:0.85rem;">${o.transaction_timestamp ? new Date(o.transaction_timestamp).toLocaleString() : '—'}</td>
          <td><span class="badge ${o.status === 'RECONCILED' ? 'badge-success' : o.status === 'PENDING_RECONCILIATION' ? 'badge-info' : 'badge-warning'}">${escapeHtml(o.notes?.includes('Payment observed — demo mode') ? 'Payment observed — demo mode' : o.status)}</span></td>
          <td>
            ${canReconcile ? `
              <div class="row-wrap">
                <button class="btn btn-primary" style="min-height:34px;padding:0 10px;font-size:0.8rem;" data-g-rec="${o.id}" data-dec="APPROVE">Reconcile</button>
                <button class="btn btn-secondary" style="min-height:34px;padding:0 10px;font-size:0.8rem;" data-g-rec="${o.id}" data-dec="REJECT">Reject</button>
              </div>
            ` : `<span style="font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(o.notes)}</span>`}
          </td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="7">No Gmail observations yet.</td></tr>`;

    gmailObsBody.querySelectorAll('[data-g-rec]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/admin/gmail/observations/${btn.dataset.gRec}/reconcile`, {
          method: 'POST',
          body: { decision: btn.dataset.dec }
        });
        notify('SUCCESS', 'Observation updated', `Decision: ${btn.dataset.dec}`);
        await loadAll();
      });
    });
  }

  gmailConnectBtn.addEventListener('click', async () => {
    try {
      const { url } = await apiFetch('/admin/gmail/auth-url');
      window.location.href = url;
    } catch (err) {
      notify('ERROR', 'Gmail OAuth', err.message);
    }
  });

  gmailPollBtn.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/admin/gmail/poll', { method: 'POST' });
      notify('INFORMATION', 'Mailbox polled', `Checked ${res.polledCount} messages.`);
      await loadAll();
    } catch (err) {
      notify('ERROR', 'Poll failed', err.message);
    }
  });

  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/admin/payment-settings', {
      method: 'PUT',
      body: {
        sessionTtlMinutes: Number(document.getElementById('ps-ttl').value),
        fifoExclusiveSlot: document.getElementById('ps-fifo').checked,
        allowMockPayments: document.getElementById('ps-mock').checked
      }
    });
    notify('SUCCESS', 'Settings saved', 'Payment settings updated.');
    await loadAll();
  });

  upiConfigForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/admin/upi-config', {
        method: 'PUT',
        body: {
          recipientName: document.getElementById('upi-recipient').value,
          upiId: document.getElementById('upi-id').value,
          environment: document.getElementById('upi-env').value,
          bankApprovedMerchant: document.getElementById('upi-approved').checked
        }
      });
      notify('SUCCESS', 'UPI Config saved', 'Dynamic UPI checkout configuration updated.');
      await loadAll();
    } catch (err) {
      notify('ERROR', 'Validation / Policy error', err.message);
    }
  });

  gmailSettingsForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/admin/gmail/settings', {
      method: 'PUT',
      body: {
        testQuery: document.getElementById('gm-query').value,
        delayedEmailGraceMinutes: Number(document.getElementById('gm-grace').value)
      }
    });
    notify('SUCCESS', 'Observer config saved', 'Gmail observer settings updated.');
    await loadAll();
  });

  observeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await apiFetch('/admin/reconciliation/observe', {
      method: 'POST',
      body: {
        transactionId: document.getElementById('obs-tx-id').value.trim(),
        observedAmountPaise: Number(document.getElementById('obs-amount').value),
        source: 'admin_synthetic_observer'
      }
    });
    notify('INFORMATION', `Reconciliation: ${res.reconciliationStatus}`, res.transaction?.notes || 'Processed');
    await loadAll();
  });

  await loadAll();
  subscribeRealtime({
    'job.updated': loadAll,
    'payment.updated': loadAll,
    'payment.queue_updated': loadAll,
    'gmail.observation': loadAll
  }, loadAll);
}
