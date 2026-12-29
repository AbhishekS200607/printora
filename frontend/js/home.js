import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { escapeHtml } from './auth.js';
import { formatPaise } from './config.js';
import { initOfflineBanner, notify } from './notifications.js';
import { subscribeRealtime } from './realtime.js';
import { openBottomSheet } from './components/bottom-sheet.js';
import { mountBottomNav } from './components/bottom-nav.js';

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
  const navEl = document.getElementById('mobile-bottom-nav');

  let printers = [];
  let selectedPrinter = null;

  const params = new URLSearchParams(window.location.search);
  const requestedCode = params.get('station') || localStorage.getItem('sp_station_code') || 'LIB-01';

  mountBottomNav(navEl, 'home');

  function renderSelectedPrinter() {
    if (!selectedPrinter) return;
    localStorage.setItem('sp_station_code', selectedPrinter.station_code);
    localStorage.setItem('sp_printer_id', selectedPrinter.id);

    stationNameEl.textContent = selectedPrinter.name;
    stationLocEl.textContent = `${selectedPrinter.location} · ${selectedPrinter.station_code}`;

    const qLen = Number(selectedPrinter.queueLength || 0);
    queueCountEl.textContent = `${qLen} ${qLen === 1 ? 'job' : 'jobs'} in queue`;

    const isOnline = selectedPrinter.status === 'ONLINE';
    const isBusy = selectedPrinter.status === 'BUSY';
    statusPillEl.className = `status-pill ${isOnline ? 'online' : (isBusy ? 'busy' : 'offline')}`;
    statusTextEl.textContent = isOnline ? 'Online' : (isBusy ? 'Busy' : 'Offline');
  }

  async function loadAll() {
    errWrap.style.display = 'none';
    try {
      const [session, printersRes, jobsRes] = await Promise.all([
        ensureGuestOrUserSession(),
        apiFetch('/printers'),
        apiFetch('/jobs').catch(() => ({ jobs: [] }))
      ]);

      if (session?.authenticated && session.user) {
        const firstName = (session.user.fullName || session.user.email || 'User').trim().split(/\s+/)[0];
        greetingEl.textContent = `${getTimeGreeting()}, ${firstName}`;
        avatarEl.textContent = firstName.charAt(0).toUpperCase();
      } else {
        greetingEl.textContent = 'Hello, Guest';
        avatarEl.textContent = 'G';
      }

      printers = printersRes.printers || [];
      if (!printers.length) {
        stationNameEl.textContent = 'No stations available';
        stationLocEl.textContent = 'Check back shortly';
        queueCountEl.textContent = '0 jobs';
        statusPillEl.className = 'status-pill offline';
        statusTextEl.textContent = 'Offline';
      } else {
        selectedPrinter = printers.find((p) => p.station_code === requestedCode) || printers[0];
        renderSelectedPrinter();
      }

      const jobs = jobsRes.jobs || [];
      jobsCountEl.textContent = String(jobs.length);
      const paidStatuses = new Set(['QUEUED', 'ASSIGNED', 'PRINTING', 'COMPLETED']);
      const totalPaise = jobs
        .filter((j) => paidStatuses.has(j.status))
        .reduce((acc, j) => acc + Number(j.total_amount_paise || 0), 0);
      totalSpendEl.textContent = formatPaise(totalPaise);

      const activeJob = jobs.find((j) => ['PRINTING', 'ASSIGNED', 'QUEUED', 'AWAITING_PAYMENT'].includes(j.status)) || jobs[0];
      mountBottomNav(navEl, 'home', { latestJobId: activeJob?.id || null });
    } catch (err) {
      errWrap.style.display = 'flex';
      errMsgEl.textContent = err.message || 'Could not load station data.';
      jobsCountEl.textContent = '0';
      totalSpendEl.textContent = '₹0.00';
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
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary row-between';
      btn.style.width = '100%';
      btn.style.padding = '12px 16px';
      btn.style.borderRadius = '18px';
      btn.innerHTML = `
        <div style="text-align:left;">
          <div style="font-weight:700;">${escapeHtml(p.name)}</div>
          <div style="font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(p.location)} · ${p.queueLength || 0} in queue</div>
        </div>
        <span class="status-pill ${p.status === 'ONLINE' ? 'online' : 'offline'}">
          <span class="status-pill-dot"></span>${escapeHtml(p.status)}
        </span>
      `;
      btn.addEventListener('click', () => {
        selectedPrinter = p;
        renderSelectedPrinter();
        sheet.close();
      });
      body.appendChild(btn);
    });
    const sheet = openBottomSheet({ title: 'Select print station', content: body });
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
