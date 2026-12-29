import { apiFetch } from '../api.js';
import { escapeHtml } from '../auth.js';
import { formatPaise, statusBadgeClass, formatIndianDateTime } from '../config.js';
import { notify } from '../notifications.js';
import { subscribeRealtime } from '../realtime.js';
import { requireAdminPage, confirmAdminAction } from './dashboard.js';

export async function initAdminJobs() {
  const session = await requireAdminPage();
  if (!session) return;

  const tbody = document.getElementById('admin-jobs-body');
  const searchEl = document.getElementById('job-search');
  const statusEl = document.getElementById('job-status-filter');

  const urlSearch = new URLSearchParams(window.location.search).get('search');
  if (urlSearch && searchEl) searchEl.value = urlSearch;

  async function resolveJob(jobId, orderCode, resolution, { title, message, confirmLabel, danger = false }) {
    const ok = await confirmAdminAction({ title, message, confirmLabel, danger });
    if (!ok) return;
    try {
      await apiFetch(`/admin/jobs/${jobId}/resolve`, {
        method: 'POST',
        body: { resolution }
      });
      notify('SUCCESS', 'Job updated', `${orderCode} → ${resolution === 'REQUEUE' ? 'QUEUED' : resolution}`);
      await loadJobs();
    } catch (err) {
      notify('ERROR', 'Action failed', err.message);
    }
  }

  async function loadJobs() {
    tbody.innerHTML = `<tr><td colspan="6" class="admin-state-box">Loading print jobs…</td></tr>`;
    try {
      const q = new URLSearchParams();
      if (searchEl.value.trim()) q.set('search', searchEl.value.trim());
      if (statusEl.value) q.set('status', statusEl.value);

      const { items } = await apiFetch(`/admin/jobs?${q.toString()}`);
      tbody.innerHTML = items.map((j) => {
        const isFailed = ['FAILED', 'REVIEW_REQUIRED'].includes(j.status);
        return `
          <tr class="${isFailed ? 'row-review' : ''}">
            <td>
              <strong>${escapeHtml(j.order_code)}</strong>
              <div style="font-size:0.78rem;color:var(--text-secondary);">${formatIndianDateTime(j.created_at)}</div>
            </td>
            <td>
              <div>${escapeHtml(j.document_name)}</div>
              ${j.failure_reason ? `<div style="font-size:0.78rem;color:var(--error);margin-top:2px;">${escapeHtml(j.failure_reason)}</div>` : ''}
            </td>
            <td>${j.selected_pages_count} pg × ${j.copies} (${escapeHtml(j.color_mode.toUpperCase())})</td>
            <td><strong>${formatPaise(j.total_amount_paise)}</strong></td>
            <td><span class="badge ${statusBadgeClass(j.status)}">${escapeHtml(j.status)}</span></td>
            <td>
              ${isFailed ? `
                <div class="action-group">
                  <button type="button" class="btn btn-primary btn-xs" data-action="REQUEUE" data-id="${j.id}" data-code="${escapeHtml(j.order_code)}">Reprint</button>
                  <button type="button" class="btn btn-secondary btn-xs" data-action="COMPLETED" data-id="${j.id}" data-code="${escapeHtml(j.order_code)}">Mark completed</button>
                  <button type="button" class="btn btn-danger-soft btn-xs" data-action="CANCELLED" data-id="${j.id}" data-code="${escapeHtml(j.order_code)}">Cancel</button>
                </div>
              ` : `<a href="/status.html?jobId=${j.id}" class="btn btn-secondary btn-xs">View</a>`}
            </td>
          </tr>
        `;
      }).join('') || `<tr><td colspan="6" class="admin-state-box">No matching print jobs found.</td></tr>`;

      tbody.querySelectorAll('[data-action]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const { action, id, code } = btn.dataset;
          if (action === 'REQUEUE') {
            resolveJob(id, code, 'REQUEUE', {
              title: `Reprint ${code}?`,
              message: 'This clears the failure state and puts the job back into the print queue.',
              confirmLabel: 'Reprint job'
            });
          } else if (action === 'COMPLETED') {
            resolveJob(id, code, 'COMPLETED', {
              title: `Mark ${code} as completed?`,
              message: 'Use this only if the physical pages finished printing. The temporary PDF will be deleted.',
              confirmLabel: 'Mark completed'
            });
          } else if (action === 'CANCELLED') {
            resolveJob(id, code, 'CANCELLED', {
              title: `Cancel ${code}?`,
              message: 'This permanently cancels the job and deletes the temporary PDF.',
              confirmLabel: 'Cancel job',
              danger: true
            });
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6"><div class="admin-state-error">Failed to load jobs: ${escapeHtml(err.message)}</div></td></tr>`;
    }
  }

  searchEl.addEventListener('input', loadJobs);
  statusEl.addEventListener('change', loadJobs);
  await loadJobs();
  subscribeRealtime({
    'job.updated': loadJobs,
    'payment.updated': loadJobs
  }, loadJobs);
}
