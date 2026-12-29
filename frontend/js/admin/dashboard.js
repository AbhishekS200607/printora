import { apiFetch } from '../api.js';
import { getCurrentSession, escapeHtml } from '../auth.js';
import { formatPaise } from '../config.js';
import { subscribeRealtime } from '../realtime.js';

export async function requireAdminPage() {
  const session = await getCurrentSession();
  if (!session.authenticated || session.user?.role !== 'admin') {
    window.location.href = '/login.html';
    return null;
  }
  return session;
}

export async function initAdminDashboard() {
  const session = await requireAdminPage();
  if (!session) return;

  const statsEl = document.getElementById('admin-stats');
  async function loadStats() {
    const s = await apiFetch('/admin/stats');
    statsEl.innerHTML = `
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Total Print Jobs</div><div class="stat-value">${s.totalJobs}</div></div>
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Completed</div><div class="stat-value" style="color:var(--success);">${s.completedJobs}</div></div>
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Failed / Review</div><div class="stat-value" style="color:var(--error);">${s.failedJobs}</div></div>
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Active Queue</div><div class="stat-value">${s.activeQueueCount}</div></div>
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Online Printers</div><div class="stat-value">${s.availablePrinters} / ${s.totalPrinters}</div></div>
      <div class="card"><div style="color:var(--text-secondary);font-size:0.875rem;">Simulated Revenue</div><div class="stat-value" style="color:var(--primary);">${formatPaise(s.simulatedRevenuePaise)}</div></div>
    `;
    const maintBadge = document.getElementById('maint-indicator');
    if (maintBadge) {
      maintBadge.textContent = s.maintenanceMode?.enabled ? 'MAINTENANCE ON' : 'SYSTEM NORMAL';
      maintBadge.className = `badge ${s.maintenanceMode?.enabled ? 'badge-warning' : 'badge-success'}`;
    }
  }

  await loadStats();
  subscribeRealtime({
    'job.updated': loadStats,
    'printer.updated': loadStats,
    'payment.updated': loadStats
  }, loadStats);
}
