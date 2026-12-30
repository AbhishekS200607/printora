import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { getCurrentOwnerKey } from './storage.js';
import { escapeHtml } from './auth.js';
import { formatPaise, formatIndianDateTime, statusBadgeClass } from './config.js';
import { initOfflineBanner, notify } from './notifications.js';
import { subscribeRealtime } from './realtime.js';
import { openBottomSheet } from './components/bottom-sheet.js';
import { mountBottomNav } from './components/bottom-nav.js';
import { fetchSelectedStation, getStationDisplay } from './station.js';

function getTimeGreeting() {
  const hr = new Date().getHours();
  if (hr < 12) return 'Good morning';
  if (hr < 17) return 'Good afternoon';
  return 'Good evening';
}

export async function initHomeDashboard() {
  initOfflineBanner();

  const greetingEl = document.getElementById('home-greeting');
  const avatarEl = document.getElementById('home-avatar-link');
  const stationNameEl = document.getElementById('station-name');
  const stationLocEl = document.getElementById('station-location');
  const statusPillEl = document.getElementById('printer-status-pill');
  const statusTextEl = document.getElementById('printer-status-text');
  const queueCountEl = document.getElementById('station-queue-count');
  const switchBtn = document.getElementById('switch-station-btn');
  const errWrap = document.getElementById('station-error-wrap');
  const errMsgEl = document.getElementById('station-error-msg');
  const retryBtn = document.getElementById('retry-home-btn');
  const jobsCountEl = document.getElementById('stat-jobs-count');
  const totalSpendEl = document.getElementById('stat-total-spend');
  const lowerSectionEl = document.getElementById('home-lower-section');
  const navEl = document.getElementById('mobile-bottom-nav');

  let printers = [];
  let selectedPrinter = null;

  mountBottomNav(navEl, 'home');

  // Claim rotating kiosk QR token if user scanned a dynamic kiosk QR
  const homeParams = new URLSearchParams(window.location.search);
  const scannedStation = homeParams.get('station');
  const scannedKioskToken = homeParams.get('kiosk_token');
  if (scannedStation && scannedKioskToken) {
    sessionStorage.setItem('sp_scanned_station', scannedStation.toUpperCase());
    const claimKey = `sp_kiosk_claimed:${scannedKioskToken}`;
    if (!sessionStorage.getItem(claimKey)) {
      sessionStorage.setItem(claimKey, '1');
      ensureGuestOrUserSession()
        .then(() => apiFetch('/kiosk/claim-qr', {
          method: 'POST',
          body: { stationCode: scannedStation, kioskToken: scannedKioskToken }
        }))
        .catch(() => {});
    }
  }

  function renderSelectedPrinter() {
    if (!selectedPrinter) return;
    localStorage.setItem('sp_station_code', selectedPrinter.station_code);
    localStorage.setItem('sp_printer_id', selectedPrinter.id);

    stationNameEl.textContent = selectedPrinter.name;
    stationLocEl.textContent = `${selectedPrinter.location} · ${selectedPrinter.station_code}`;

    const disp = getStationDisplay(selectedPrinter);
    queueCountEl.textContent = disp.queueText;
    statusPillEl.className = `status-pill ${disp.pillClass}`;
    statusTextEl.textContent = disp.label;
  }

  function renderLowerSection(jobs) {
    if (!lowerSectionEl) return;
    if (jobs && jobs.length > 0) {
      const recent = jobs.slice(0, 2);
      lowerSectionEl.innerHTML = `
        <div class="row-between">
          <span style="font-size:0.875rem;font-weight:600;color:var(--text-secondary);">Recent jobs</span>
          <a href="/history.html" class="btn btn-secondary" style="min-height:34px;padding:0 14px;font-size:0.82rem;">View all</a>
        </div>
        <div class="stack-sm">
          ${recent.map((j) => {
            const href = ['VALIDATED', 'AWAITING_PAYMENT'].includes(j.status)
              ? `/checkout.html?jobId=${encodeURIComponent(j.id)}`
              : `/status.html?jobId=${encodeURIComponent(j.id)}`;
            return `
              <a href="${href}" class="card stack-sm" style="text-decoration:none;padding:14px 16px;gap:6px;">
                <div class="row-between">
                  <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:65%;">${escapeHtml(j.document_name)}</strong>
                  <strong>${formatPaise(j.total_amount_paise)}</strong>
                </div>
                <div class="row-between" style="font-size:0.82rem;color:var(--text-secondary);">
                  <span>${escapeHtml(formatIndianDateTime(j.created_at))}</span>
                  <span class="badge ${statusBadgeClass(j.status)}">${escapeHtml(j.status)}</span>
                </div>
              </a>
            `;
          }).join('')}
        </div>
      `;
    } else {
      lowerSectionEl.innerHTML = `
        <span style="font-size:0.875rem;font-weight:600;color:var(--text-secondary);">How it works</span>
        <div class="grouped-list">
          <div class="grouped-row">
            <div style="display:flex;align-items:center;gap:12px;">
              <span style="width:26px;height:26px;border-radius:50%;background:var(--primary);color:var(--primary-ink);display:grid;place-items:center;font-weight:800;font-size:0.82rem;flex-shrink:0;">1</span>
              <span style="font-weight:600;font-size:0.92rem;">Choose a PDF & print options</span>
            </div>
          </div>
          <div class="grouped-row">
            <div style="display:flex;align-items:center;gap:12px;">
              <span style="width:26px;height:26px;border-radius:50%;background:var(--surface-dark);color:var(--text-on-dark);display:grid;place-items:center;font-weight:800;font-size:0.82rem;flex-shrink:0;">2</span>
              <span style="font-weight:600;font-size:0.92rem;">Confirm & pay cleanly via QR</span>
            </div>
          </div>
          <div class="grouped-row">
            <div style="display:flex;align-items:center;gap:12px;">
              <span style="width:26px;height:26px;border-radius:50%;background:var(--surface-dark);color:var(--text-on-dark);display:grid;place-items:center;font-weight:800;font-size:0.82rem;flex-shrink:0;">3</span>
              <span style="font-weight:600;font-size:0.92rem;">Collect printout at the station</span>
            </div>
          </div>
        </div>
      `;
    }
  }

  function applyDashboardData(session, stationRes, jobs) {
    if (session?.authenticated && session.user) {
      const firstName = (session.user.fullName || session.user.email || 'User').trim().split(/\s+/)[0];
      greetingEl.textContent = `${getTimeGreeting()}, ${firstName}`;
      avatarEl.textContent = firstName.charAt(0).toUpperCase();
    } else {
      greetingEl.textContent = 'Hello, Guest';
      avatarEl.textContent = 'G';
    }

    printers = stationRes.printers || [];
    selectedPrinter = stationRes.selected;
    if (!selectedPrinter) {
      stationNameEl.textContent = 'No stations available';
      stationLocEl.textContent = 'Check back shortly';
      queueCountEl.textContent = 'Queue: 0 jobs';
      statusPillEl.className = 'status-pill offline';
      statusTextEl.textContent = 'Offline';
    } else {
      renderSelectedPrinter();
    }

    jobsCountEl.textContent = String(jobs.length);
    const paidStatuses = new Set(['QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED']);
    const totalPaise = jobs
      .filter((j) => paidStatuses.has(j.status))
      .reduce((acc, j) => acc + Number(j.total_amount_paise || 0), 0);
    totalSpendEl.textContent = formatPaise(totalPaise);

    renderLowerSection(jobs);

    const activeJob = jobs.find((j) => ['PRINTING', 'ASSIGNED', 'QUEUED', 'AWAITING_PAYMENT'].includes(j.status)) || jobs[0];
    mountBottomNav(navEl, 'home', { latestJobId: activeJob?.id || null });
  }

  async function loadAll() {
    errWrap.style.display = 'none';
    const initialOwnerKey = getCurrentOwnerKey();
    if (initialOwnerKey !== 'anon') {
      try {
        const cached = JSON.parse(sessionStorage.getItem(`sp_home_cache:${initialOwnerKey}`) || 'null');
        if (cached && cached.stationRes && Array.isArray(cached.jobs)) {
          applyDashboardData(cached.session, cached.stationRes, cached.jobs);
        }
      } catch {}
    }

    try {
      const [session, stationRes, jobsRes] = await Promise.all([
        ensureGuestOrUserSession(),
        fetchSelectedStation(),
        apiFetch('/jobs').catch(() => ({ jobs: [] }))
      ]);

      const jobs = jobsRes.jobs || [];
      applyDashboardData(session, stationRes, jobs);

      const ownerKey = session?.authenticated && session.user?.id
        ? `user:${session.user.id}`
        : session?.sessionId
          ? `guest:${session.sessionId}`
          : null;
      if (ownerKey) {
        try {
          sessionStorage.setItem(`sp_home_cache:${ownerKey}`, JSON.stringify({
            session,
            stationRes,
            jobs,
            cachedAt: Date.now()
          }));
        } catch {}
      }
    } catch (err) {
      errWrap.style.display = 'flex';
      errMsgEl.textContent = err.message || 'Could not load station data.';
      jobsCountEl.textContent = '0';
      totalSpendEl.textContent = '₹0.00';
      renderLowerSection([]);
    }
  }

  switchBtn.addEventListener('click', () => {
    if (!printers.length) {
      notify('WARNING', 'No stations', 'No print stations are currently registered.');
      return;
    }
    const body = document.createElement('div');
    body.className = 'stack-sm';
    printers.forEach((p) => {
      const disp = getStationDisplay(p);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary row-between';
      btn.style.width = '100%';
      btn.style.padding = '12px 16px';
      btn.style.borderRadius = '18px';
      btn.innerHTML = `
        <div style="text-align:left;">
          <div style="font-weight:700;">${escapeHtml(p.name)}</div>
          <div style="font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(p.location)} · ${disp.queueText}</div>
        </div>
        <span class="status-pill ${disp.pillClass}">
          <span class="status-pill-dot"></span>${disp.label}
        </span>
      `;
      btn.addEventListener('click', () => {
        selectedPrinter = p;
        renderSelectedPrinter();
        sheet.close();
      });
      body.appendChild(btn);
    });
    const sheet = openBottomSheet({ title: 'Select print station', contentEl: body });
  });

  retryBtn.addEventListener('click', loadAll);

  subscribeRealtime('printer_update', (p) => {
    const idx = printers.findIndex((item) => item.id === p.id);
    if (idx >= 0) printers[idx] = { ...printers[idx], ...p };
    if (selectedPrinter && selectedPrinter.id === p.id) {
      selectedPrinter = { ...selectedPrinter, ...p };
      renderSelectedPrinter();
    }
  });

  await loadAll();
}
