import { apiFetch } from '../api.js';
import { escapeHtml } from '../auth.js';
import { formatPaise, statusBadgeClass } from '../config.js';
import { notify } from '../notifications.js';
import { requireAdminPage } from './dashboard.js';

export async function initAdminJobs() {
  const session = await requireAdminPage();
  if (!session) return;

  const tbody = document.getElementById('admin-jobs-body');
  const searchEl = document.getElementById('job-search');
  const statusEl = document.getElementById('job-status-filter');

  async function loadJobs() {
    const q = new URLSearchParams();
    if (searchEl.value.trim()) q.set('search', searchEl.value.trim());
    if (statusEl.value) q.set('status', statusEl.value);

    const { items } = await apiFetch(`/admin/jobs?${q.toString()}`);
    tbody.innerHTML = items.map((j) => `
      <tr>
        <td><strong>${escapeHtml(j.order_code)}</strong></td>
        <td>${escapeHtml(j.document_name)}</td>
        <td>${j.selected_pages_count} × ${j.copies} (${j.color_mode})</td>
        <td>${formatPaise(j.total_amount_paise)}</td>
        <td><span class="badge ${statusBadgeClass(j.status)}">${escapeHtml(j.status)}</span></td>
        <td>
          ${j.status === 'REVIEW_REQUIRED'
            ? `<button class="btn btn-secondary" data-resolve="${j.id}">Mark Completed</button>`
            : `<a href="/status.html?jobId=${j.id}" class="btn btn-ghost">View</a>`}
        </td>
      </tr>
    `).join('') || `<tr><td colspan="6">No matching jobs.</td></tr>`;

    tbody.querySelectorAll('[data-resolve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiFetch(`/admin/jobs/${btn.dataset.resolve}/resolve`, {
          method: 'POST',
          body: { resolution: 'COMPLETED' }
        });
        notify('SUCCESS', 'Review resolved', 'Job marked as COMPLETED.');
        await loadJobs();
      });
    });
  }

  searchEl.addEventListener('input', loadJobs);
  statusEl.addEventListener('change', loadJobs);
  await loadJobs();
}
