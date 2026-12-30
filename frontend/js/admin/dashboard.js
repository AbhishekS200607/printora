import { apiFetch } from '../api.js';
import { getCurrentSession, escapeHtml } from '../auth.js';
import { formatPaise, statusBadgeClass, formatIndianDateTime } from '../config.js';
import { subscribeRealtime } from '../realtime.js';

export function confirmAdminAction({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const existing = document.getElementById('admin-confirm-modal');
    if (existing) existing.remove();

    const backdrop = document.createElement('div');
    backdrop.id = 'admin-confirm-modal';
    backdrop.className = 'admin-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'admin-modal-title');
    backdrop.innerHTML = `
      <div class="admin-modal">
        <h2 id="admin-modal-title" class="admin-modal-title">${escapeHtml(title)}</h2>
        <p class="admin-modal-body">${escapeHtml(message)}</p>
        <div class="admin-modal-actions">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? 'btn-danger-soft' : 'btn-primary'}" data-modal-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;

    const close = (result) => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(false);
    };

    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    backdrop.querySelector('[data-modal-cancel]').addEventListener('click', () => close(false));
    backdrop.querySelector('[data-modal-confirm]').addEventListener('click', () => close(true));
    document.body.appendChild(backdrop);
    backdrop.querySelector('[data-modal-confirm]').focus();
  });
}

export async function requireAdminPage() {
  document.documentElement.setAttribute('data-theme', 'light');
  document.body.classList.add('admin-body');

  const session = await getCurrentSession();
  if (!session.authenticated || session.user?.role !== 'admin') {
    window.location.href = '/login.html';
    return null;
  }

  const nameEl = document.getElementById('admin-user-name');
  if (nameEl && session.user?.fullName) {
    nameEl.textContent = `Hi, ${session.user.fullName.split(' ')[0]}`;
  }

  const logoutBtn = document.getElementById('admin-logout-btn');
  if (logoutBtn && !logoutBtn.dataset.bound) {
    logoutBtn.dataset.bound = '1';
    logoutBtn.addEventListener('click', async () => {
      await apiFetch('/auth/logout', { method: 'POST' }).catch(() => {});
      window.location.href = '/login.html';
    });
  }

  const globalSearch = document.getElementById('admin-global-search');
  if (globalSearch && !globalSearch.dataset.bound) {
    globalSearch.dataset.bound = '1';
    globalSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && globalSearch.value.trim()) {
        e.preventDefault();
        window.location.href = `/admin/jobs.html?search=${encodeURIComponent(globalSearch.value.trim())}`;
      }
    });
  }

  return session;
}

const SPARK_SVG = `
  <svg class="stat-spark" viewBox="0 0 60 28" fill="none" aria-hidden="true">
    <path d="M2 22 C12 10, 20 24, 32 14 C42 6, 48 16, 58 6" stroke="#F26B0F" stroke-width="2" stroke-linecap="round"/>
  </svg>
`;

export async function initAdminDashboard() {
  const session = await requireAdminPage();
  if (!session) return;

  const statsEl = document.getElementById('admin-stats');
  const stripEl = document.getElementById('admin-printer-strip');
  const queueEl = document.getElementById('admin-queue-list');
  const detailEl = document.getElementById('admin-detail-panel');

  let selectedJobId = null;
  let cachedJobs = [];
  let revenuePeriod = 'daily';
  let latestAnalytics = null;

  function renderAnalytics(analytics) {
    const gridEl = document.getElementById('admin-analytics-grid');
    if (!gridEl || !analytics) return;
    latestAnalytics = analytics;

    // 1. Daily / Weekly Revenue Bar Chart (Inline SVG)
    const series = revenuePeriod === 'weekly' ? (analytics.weeklyRevenue || []) : (analytics.dailyRevenue || []);
    const maxRev = Math.max(100, ...series.map((d) => Number(d.revenuePaise || 0)));
    const totalPeriodRev = series.reduce((sum, d) => sum + Number(d.revenuePaise || 0), 0);
    const totalPeriodJobs = series.reduce((sum, d) => sum + Number(d.jobsCount || 0), 0);

    const chartW = 320;
    const chartH = 126;
    const barSlot = series.length ? chartW / series.length : 40;
    const barW = Math.min(28, Math.max(14, barSlot * 0.56));
    const barsSvg = series.map((d, idx) => {
      const val = Number(d.revenuePaise || 0);
      const h = val > 0 ? Math.max(6, Math.round((val / maxRev) * 78)) : 3;
      const x = Math.round(idx * barSlot + (barSlot - barW) / 2);
      const y = 92 - h;
      const fill = val > 0 ? '#F26B0F' : '#EAE3DE';
      const rupees = (val / 100).toFixed(0);
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="6" fill="${fill}">
            <title>${escapeHtml(d.label)}: ₹${(val / 100).toFixed(2)} (${d.jobsCount} jobs)</title>
          </rect>
          ${val > 0 ? `<text x="${x + barW / 2}" y="${y - 4}" text-anchor="middle" font-size="9" font-weight="700" fill="#141414">₹${rupees}</text>` : ''}
          <text x="${x + barW / 2}" y="114" text-anchor="middle" font-size="9.5" font-weight="600" fill="#6B6B73">${escapeHtml(d.label)}</text>
        </g>
      `;
    }).join('');

    // 2. Busiest Stations
    const stations = analytics.busiestStations || [];
    const maxStJobs = Math.max(1, ...stations.map((st) => Number(st.jobsCount || 0)));
    const stationsHtml = stations.length
      ? stations.slice(0, 4).map((st) => {
        const pct = Math.round((Number(st.jobsCount || 0) / maxStJobs) * 100);
        return `
          <div class="analytics-bar-row">
            <div class="analytics-bar-head">
              <strong>${escapeHtml(st.stationCode)}</strong>
              <span>${st.jobsCount} jobs · ${formatPaise(st.revenuePaise)}</span>
            </div>
            <div class="analytics-bar-track">
              <div class="analytics-bar-fill" style="width:${pct}%;"></div>
            </div>
          </div>
        `;
      }).join('')
      : '<div class="admin-state-box">No station usage yet.</div>';

    // 3. B&W vs Colour Split Donut (Inline SVG)
    const cs = analytics.colorSplit || { bwJobs: 0, colorJobs: 0, autoJobs: 0, bwPages: 0, colorPages: 0 };
    const totalPages = Math.max(0, Number(cs.bwPages || 0) + Number(cs.colorPages || 0));
    const colorPct = totalPages > 0 ? Math.round((cs.colorPages / totalPages) * 100) : 0;
    const bwPct = totalPages > 0 ? 100 - colorPct : 0;
    const r = 34;
    const circ = 2 * Math.PI * r;
    const colorDash = totalPages > 0 ? (cs.colorPages / totalPages) * circ : 0;
    const bwDash = totalPages > 0 ? circ - colorDash : circ;

    // 4. Paper & Toner Usage
    const supplies = analytics.supplyUsage || [];
    const supplyHtml = supplies.length
      ? supplies.slice(0, 4).map((sp) => {
        const pLow = sp.paperLevel < 20;
        const tLow = sp.tonerLevel < 20;
        return `
          <div class="analytics-bar-row">
            <div class="analytics-bar-head">
              <strong>${escapeHtml(sp.stationCode)}</strong>
              <span>Paper ${sp.paperLevel}% · Toner ${sp.tonerLevel}%</span>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <div class="analytics-bar-track" title="Paper ${sp.paperLevel}%">
                <div class="analytics-bar-fill" style="width:${sp.paperLevel}%;background:${pLow ? '#DC2626' : '#141414'};"></div>
              </div>
              <div class="analytics-bar-track" title="Toner ${sp.tonerLevel}%">
                <div class="analytics-bar-fill" style="width:${sp.tonerLevel}%;background:${tLow ? '#DC2626' : '#F26B0F'};"></div>
              </div>
            </div>
          </div>
        `;
      }).join('')
      : '<div class="admin-state-box">No enabled stations.</div>';

    gridEl.innerHTML = `
      <article class="analytics-card">
        <div class="analytics-card-head">
          <div>
            <div class="analytics-card-title">${revenuePeriod === 'weekly' ? 'Weekly Revenue (4w)' : 'Daily Revenue (7d)'}</div>
            <div class="analytics-card-sub">${formatPaise(totalPeriodRev)} · ${totalPeriodJobs} jobs</div>
          </div>
        </div>
        <svg viewBox="0 0 ${chartW} ${chartH}" style="width:100%;height:auto;display:block;" role="img" aria-label="Revenue bar chart">
          ${barsSvg}
        </svg>
      </article>

      <article class="analytics-card">
        <div class="analytics-card-head">
          <div>
            <div class="analytics-card-title">Busiest Stations</div>
            <div class="analytics-card-sub">Ranked by job volume</div>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">${stationsHtml}</div>
      </article>

      <article class="analytics-card">
        <div class="analytics-card-head">
          <div>
            <div class="analytics-card-title">B&amp;W vs Colour Split</div>
            <div class="analytics-card-sub">${totalPages} total printed pages</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:18px;">
          <svg width="92" height="92" viewBox="0 0 92 92" role="img" aria-label="B&W vs Colour split chart" style="flex-shrink:0;">
            <circle cx="46" cy="46" r="${r}" fill="none" stroke="#141414" stroke-width="12" stroke-dasharray="${bwDash.toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 46 46)" />
            ${colorDash > 0 ? `<circle cx="46" cy="46" r="${r}" fill="none" stroke="#F26B0F" stroke-width="12" stroke-dasharray="${colorDash.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="-${bwDash.toFixed(2)}" transform="rotate(-90 46 46)" />` : ''}
            <text x="46" y="50" text-anchor="middle" font-size="12" font-weight="800" fill="#141414">${totalPages > 0 ? `${colorPct}%` : '0%'}</text>
          </svg>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:0.82rem;flex:1;">
            <div class="analytics-legend-item"><span class="analytics-dot" style="background:#141414;"></span><span>B&amp;W: <strong>${cs.bwPages}p</strong> (${bwPct}%)</span></div>
            <div class="analytics-legend-item"><span class="analytics-dot" style="background:#F26B0F;"></span><span>Colour: <strong>${cs.colorPages}p</strong> (${colorPct}%)</span></div>
            <div style="color:var(--text-secondary);font-size:0.76rem;">Jobs: ${cs.bwJobs} B&amp;W · ${cs.colorJobs} Colour · ${cs.autoJobs} Auto</div>
          </div>
        </div>
      </article>

      <article class="analytics-card">
        <div class="analytics-card-head">
          <div>
            <div class="analytics-card-title">Paper &amp; Toner Levels</div>
            <div class="analytics-card-sub">Black: Paper · Orange: Toner</div>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">${supplyHtml}</div>
      </article>
    `;
  }

  document.querySelectorAll('[data-rev-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      revenuePeriod = btn.dataset.revPeriod;
      document.querySelectorAll('[data-rev-period]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.revPeriod === revenuePeriod);
      });
      if (latestAnalytics) renderAnalytics(latestAnalytics);
    });
  });

  function renderDetail(job) {
    if (!detailEl) return;
    if (!job) {
      detailEl.innerHTML = `
        <div class="detail-art-box">
          <img src="/assets/images/landing/step-collect.webp" alt="Printora station ready" />
        </div>
        <h2 style="font-size:1.15rem;font-weight:800;">No print jobs yet</h2>
        <p style="font-size:0.9rem;color:var(--text-secondary);">Once customers upload PDFs and confirm payment, their live job details will appear here.</p>
      `;
      return;
    }

    const bannerText = job.status === 'FAILED' || job.status === 'REVIEW_REQUIRED'
      ? (job.failure_reason || 'Needs admin attention')
      : job.status === 'COMPLETED'
        ? 'Printed and temporary PDF purged'
        : `Status: ${job.status}`;

    detailEl.innerHTML = `
      <div class="detail-art-box">
        <img src="/assets/images/landing/step-collect.webp" alt="Print job preview" />
      </div>
      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <h2 style="font-size:1.15rem;font-weight:800;word-break:break-word;">${escapeHtml(job.document_name)}</h2>
          <span class="badge ${statusBadgeClass(job.status)}">${escapeHtml(job.status)}</span>
        </div>
        <p style="font-size:0.84rem;color:var(--text-secondary);margin-top:4px;">${escapeHtml(job.order_code)} · ${formatIndianDateTime(job.created_at)}</p>
      </div>
      <div class="detail-banner">${escapeHtml(bannerText)}</div>
      <div class="detail-spec-box">
        <div class="detail-spec-row"><span>Pages &amp; Copies</span><span>${job.selected_pages_count} pg × ${job.copies}</span></div>
        <div class="detail-spec-row"><span>Colour &amp; Sides</span><span>${job.color_mode === 'bw' ? 'B&amp;W' : 'Colour'} · ${job.duplex ? 'Double-sided' : 'Single-sided'}</span></div>
        <div class="detail-spec-row"><span>Paper Size</span><span>${escapeHtml(job.paper_size || 'A4')}</span></div>
        <div class="detail-spec-row"><span>Amount</span><span>${formatPaise(job.total_amount_paise)}</span></div>
      </div>
      <div class="detail-file-row">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(job.document_name)}</span>
        <a href="/admin/jobs.html?search=${encodeURIComponent(job.order_code)}" style="color:#F26B0F;font-weight:700;white-space:nowrap;">Open in Jobs ↗</a>
      </div>
    `;
  }

  function renderJobList(items) {
    if (!queueEl) return;
    if (!items.length) {
      queueEl.innerHTML = `<div class="admin-state-box">No print jobs recorded yet.</div>`;
      return;
    }

    queueEl.innerHTML = items.slice(0, 6).map((j) => `
      <button type="button" class="admin-job-row ${j.id === selectedJobId ? 'is-selected' : ''}" data-job-select="${j.id}">
        <div class="admin-job-thumb" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        </div>
        <div class="admin-job-info">
          <div class="admin-job-meta">${escapeHtml(j.order_code)} · ${formatIndianDateTime(j.created_at)}</div>
          <div class="admin-job-title">${escapeHtml(j.document_name)}</div>
        </div>
        <span class="badge ${statusBadgeClass(j.status)}">${escapeHtml(j.status)}</span>
      </button>
    `).join('');

    queueEl.querySelectorAll('[data-job-select]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedJobId = btn.dataset.jobSelect;
        renderJobList(cachedJobs);
        renderDetail(cachedJobs.find((x) => x.id === selectedJobId));
      });
    });
  }

  async function loadStats() {
    try {
      const [s, jobsRes, printersRes, paymentsRes] = await Promise.all([
        apiFetch('/admin/stats'),
        apiFetch('/admin/jobs?pageSize=25'),
        apiFetch('/admin/printers'),
        apiFetch('/admin/payments')
      ]);

      cachedJobs = jobsRes.items || [];
      const printers = printersRes.printers || [];
      const payments = paymentsRes.payments || [];
      const todayStr = new Date().toDateString();
      const jobsToday = cachedJobs.filter((j) => new Date(j.created_at).toDateString() === todayStr).length;
      const failedOrReviewPayments = payments.filter((p) => ['FAILED', 'EXPIRED', 'AMOUNT_MISMATCH', 'REVIEW_REQUIRED'].includes(p.status));
      const reviewPaymentsCount = payments.filter((p) => ['AMOUNT_MISMATCH', 'REVIEW_REQUIRED'].includes(p.status)).length;

      if (!selectedJobId || !cachedJobs.some((j) => j.id === selectedJobId)) {
        selectedJobId = cachedJobs[0]?.id || null;
      }

      statsEl.innerHTML = `
        <div class="stat-card">
          <div>
            <div class="stat-value-row">
              <span class="stat-icon-mini"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/></svg></span>
              <span class="stat-value">${jobsToday}</span>
            </div>
            <div class="stat-label">Jobs Today (${s.totalJobs} total)</div>
          </div>
          ${SPARK_SVG}
        </div>
        <div class="stat-card">
          <div>
            <div class="stat-value-row">
              <span class="stat-icon-mini"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg></span>
              <span class="stat-value">${s.completedJobs}</span>
            </div>
            <div class="stat-label">Completed · ${formatPaise(s.simulatedRevenuePaise)}</div>
          </div>
          ${SPARK_SVG}
        </div>
        <div class="stat-card">
          <div>
            <div class="stat-value-row">
              <span class="stat-icon-mini"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></span>
              <span class="stat-value">${s.activeQueueCount}</span>
            </div>
            <div class="stat-label">Queue · ${s.failedJobs} job / ${failedOrReviewPayments.length} pay issues</div>
          </div>
          ${SPARK_SVG}
        </div>
      `;

      let alertEl = document.getElementById('admin-payment-alert');
      if (!alertEl && statsEl?.parentNode) {
        alertEl = document.createElement('div');
        alertEl.id = 'admin-payment-alert';
        statsEl.parentNode.insertBefore(alertEl, statsEl);
      }
      if (alertEl) {
        if (failedOrReviewPayments.length > 0) {
          const latest = failedOrReviewPayments[0];
          alertEl.innerHTML = `
            <a href="/admin/payments.html" class="detail-banner" style="justify-content:space-between;text-decoration:none;">
              <span>${reviewPaymentsCount > 0 ? `${reviewPaymentsCount} payment(s) need review` : `${failedOrReviewPayments.length} failed/expired payment(s)`} — Latest: ${escapeHtml(latest.order_code || latest.payment_session_id)} (${escapeHtml(latest.status)}${latest.failure_reason ? `: ${escapeHtml(latest.failure_reason)}` : ''})</span>
              <span style="white-space:nowrap;">Open Payments ↗</span>
            </a>
          `;
        } else {
          alertEl.innerHTML = '';
        }
      }

      let supplyEl = document.getElementById('admin-low-supply-alert');
      if (!supplyEl && statsEl?.parentNode) {
        supplyEl = document.createElement('div');
        supplyEl.id = 'admin-low-supply-alert';
        statsEl.parentNode.insertBefore(supplyEl, statsEl);
      }
      if (supplyEl) {
        const lowAlerts = s.lowSupplyAlerts || [];
        if (lowAlerts.length > 0 && !sessionStorage.getItem('sp_dismiss_low_supply')) {
          const summary = lowAlerts.map((a) => `${escapeHtml(a.stationCode)} (Paper ${a.paperLevel}%, Toner ${a.tonerLevel}%)`).join(' · ');
          supplyEl.innerHTML = `
            <div class="detail-banner" style="justify-content:space-between;background:#FEF3C7;color:#92400E;">
              <span>Low supplies: ${summary}</span>
              <span style="display:inline-flex;align-items:center;gap:10px;white-space:nowrap;">
                <a href="/admin/printers.html" style="color:#92400E;font-weight:800;text-decoration:underline;">Refill / Manage ↗</a>
                <button type="button" id="dismiss-supply-alert" aria-label="Dismiss low supply alert" style="background:none;border:none;color:#92400E;font-weight:800;cursor:pointer;padding:2px 6px;">✕</button>
              </span>
            </div>
          `;
          document.getElementById('dismiss-supply-alert')?.addEventListener('click', () => {
            sessionStorage.setItem('sp_dismiss_low_supply', '1');
            supplyEl.innerHTML = '';
          });
        } else {
          supplyEl.innerHTML = '';
        }
      }

      const maintBadge = document.getElementById('maint-indicator');
      if (maintBadge) {
        maintBadge.textContent = s.maintenanceMode?.enabled ? 'MAINTENANCE ON' : 'SYSTEM NORMAL';
        maintBadge.className = `badge ${s.maintenanceMode?.enabled ? 'badge-warning' : 'badge-success'}`;
      }

      if (stripEl) {
        stripEl.innerHTML = printers.length
          ? printers.map((p) => {
            const online = p.is_enabled && p.status === 'online';
            return `
              <div class="station-pill-card ${online ? 'is-online' : ''}">
                <div class="station-pill-code">${escapeHtml(p.station_code || p.code || '')}</div>
                <div class="station-pill-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</div>
                <div class="station-pill-state">${online ? 'ONLINE' : escapeHtml((p.status || 'offline').toUpperCase())}</div>
              </div>
            `;
          }).join('')
          : `<div class="admin-state-box">No printer stations configured.</div>`;
      }

      renderJobList(cachedJobs);
      renderDetail(cachedJobs.find((x) => x.id === selectedJobId));
      if (s.analytics) renderAnalytics(s.analytics);
    } catch (err) {
      statsEl.innerHTML = `<div class="admin-state-error" style="grid-column:1/-1;">Could not load dashboard metrics: ${escapeHtml(err.message)}</div>`;
    }
  }

  await loadStats();
  subscribeRealtime({
    'job.updated': loadStats,
    'printer.updated': loadStats,
    'printer.low_supply': loadStats,
    'payment.updated': loadStats,
    'payment.queue_updated': loadStats,
    'gmail.observation': loadStats
  }, loadStats);
}
