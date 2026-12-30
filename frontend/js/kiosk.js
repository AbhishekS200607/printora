import { apiFetch } from './api.js';
import { escapeHtml } from './auth.js';
import { renderQrSvg } from './components/qr.js';
import { subscribeRealtime } from './realtime.js';

const AUTO_ROTATE_SECONDS = 60;

export async function initKioskBoard() {
  const params = new URLSearchParams(window.location.search);
  let stationCode = (params.get('station') || localStorage.getItem('sp_kiosk_station') || 'LIB-01').toUpperCase();

  const metaEl = document.getElementById('kiosk-station-meta');
  const statusPillEl = document.getElementById('kiosk-status-pill');
  const selectEl = document.getElementById('kiosk-station-select');
  const fsBtn = document.getElementById('kiosk-fullscreen-btn');
  const nowCodeEl = document.getElementById('kiosk-now-code');
  const nowSubEl = document.getElementById('kiosk-now-sub');
  const nowProgWrap = document.getElementById('kiosk-now-progress-wrap');
  const nowProgBar = document.getElementById('kiosk-now-progress-bar');
  const queueCountEl = document.getElementById('kiosk-queue-count');
  const upNextEl = document.getElementById('kiosk-up-next');
  const readyListEl = document.getElementById('kiosk-ready-list');
  const qrBoxEl = document.getElementById('kiosk-qr-box');
  const scanIdEl = document.getElementById('kiosk-scan-id');
  const countdownEl = document.getElementById('kiosk-qr-countdown');
  const otpForm = document.getElementById('kiosk-otp-form');
  const otpInput = document.getElementById('kiosk-otp-input');
  const otpMsg = document.getElementById('kiosk-otp-msg');

  let currentToken = '';
  let secondsLeft = AUTO_ROTATE_SECONDS;
  let rotating = false;

  function renderQr(qr) {
    if (!qr?.qrUrl) return;
    qrBoxEl.innerHTML = renderQrSvg(qr.qrUrl, { sizePx: 230 });
    const shortId = String(qr.kioskToken || '').slice(0, 12);
    scanIdEl.textContent = `Scan ID: ${shortId}`;
    if (qr.kioskToken && qr.kioskToken !== currentToken) {
      currentToken = qr.kioskToken;
      secondsLeft = AUTO_ROTATE_SECONDS;
      countdownEl.textContent = `Next auto-refresh in ${secondsLeft}s`;
    }
  }

  async function autoRotateQr() {
    if (rotating) return;
    rotating = true;
    try {
      const { qr } = await apiFetch(`/kiosk/${encodeURIComponent(stationCode)}/rotate-qr`, { method: 'POST', body: {} });
      renderQr(qr);
    } catch {
      secondsLeft = AUTO_ROTATE_SECONDS;
    } finally {
      rotating = false;
    }
  }

  async function loadStations() {
    try {
      const { printers } = await apiFetch('/printers');
      if (printers.length > 0 && !printers.some((p) => p.station_code === stationCode)) {
        stationCode = printers[0].station_code;
      }
      selectEl.innerHTML = printers
        .map((p) => `<option value="${escapeHtml(p.station_code)}" ${p.station_code === stationCode ? 'selected' : ''}>${escapeHtml(p.station_code)} · ${escapeHtml(p.name)}</option>`)
        .join('');
    } catch {}
  }

  async function loadBoard() {
    try {
      const data = await apiFetch(`/kiosk/${encodeURIComponent(stationCode)}`);
      const { printer, nowPrinting, upNext, readyForPickup, qr } = data;
      localStorage.setItem('sp_kiosk_station', printer.station_code);

      metaEl.textContent = `${printer.station_code} · ${printer.name} (${printer.location})`;
      const isOnline = printer.status === 'online' || printer.status === 'printing';
      statusPillEl.className = `badge ${isOnline ? 'badge-success' : 'badge-error'}`;
      statusPillEl.textContent = `${isOnline ? 'ONLINE' : printer.status.toUpperCase()} · Paper ${printer.paper_level ?? 100}%`;

      if (nowPrinting) {
        nowCodeEl.textContent = nowPrinting.order_code;
        const printed = Number(nowPrinting.pages_printed || 0);
        const total = Math.max(1, Number(nowPrinting.selected_pages_count || 1));
        const pct = Math.min(100, Math.round((printed / total) * 100));
        nowSubEl.textContent = `Printing ${printed} of ${total} pages`;
        nowProgWrap.style.display = 'block';
        nowProgBar.style.width = `${pct}%`;
      } else {
        nowCodeEl.textContent = 'Ready';
        nowSubEl.textContent = isOnline ? 'Scan the QR code to start printing' : (printer.status_message || 'Station offline');
        nowProgWrap.style.display = 'none';
      }

      queueCountEl.textContent = `${printer.queueLength || 0} waiting`;
      upNextEl.innerHTML = upNext.length
        ? upNext.map((j) => `<span class="kiosk-token-pill">${escapeHtml(j.order_code)}</span>`).join('')
        : '<div class="kiosk-empty">Queue is empty</div>';

      readyListEl.innerHTML = readyForPickup.length
        ? readyForPickup.map((j) => `<span class="kiosk-pickup-pill">${escapeHtml(j.order_code)}</span>`).join('')
        : '<div class="kiosk-empty">No recent pickups</div>';

      renderQr(qr);
    } catch {
      metaEl.textContent = `Station ${stationCode}`;
      statusPillEl.className = 'badge badge-error';
      statusPillEl.textContent = 'OFFLINE';
    }
  }

  selectEl.addEventListener('change', () => {
    stationCode = selectEl.value;
    currentToken = '';
    const url = new URL(window.location.href);
    url.searchParams.set('station', stationCode);
    window.history.replaceState({}, '', url);
    loadBoard();
  });

  fsBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  otpForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const otp = String(otpInput?.value || '').trim();
    if (!/^\d{4}$/.test(otp)) {
      if (otpMsg) {
        otpMsg.style.color = '#DC2626';
        otpMsg.textContent = 'Enter a valid 4-digit OTP.';
      }
      return;
    }
    try {
      const res = await apiFetch('/release/pin', {
        method: 'POST',
        body: { stationCode, pin: otp }
      });
      if (otpInput) otpInput.value = '';
      if (otpMsg) {
        otpMsg.style.color = '#15803D';
        otpMsg.textContent = `Released ${res.orderCode} (${res.selectedPagesCount}p × ${res.copies}) · Queue #${res.queuePosition}!`;
      }
      await loadBoard();
    } catch (err) {
      if (otpMsg) {
        otpMsg.style.color = '#DC2626';
        otpMsg.textContent = err.message || 'Invalid OTP.';
      }
    }
  });

  await loadStations();
  await loadBoard();

  subscribeRealtime(
    {
      'job.updated': loadBoard,
      'job.progress': loadBoard,
      'queue.updated': loadBoard,
      'printer.updated': loadBoard,
      'kiosk.qr_rotated': (payload) => {
        if (String(payload?.stationCode || '').toUpperCase() === stationCode) {
          renderQr(payload);
        }
      }
    },
    loadBoard
  );

  // Automatic 60s QR rotation + 12s board refresh fallback
  setInterval(() => {
    secondsLeft -= 1;
    if (secondsLeft <= 0) {
      autoRotateQr();
    } else {
      countdownEl.textContent = `Next auto-refresh in ${secondsLeft}s`;
    }
  }, 1000);

  setInterval(loadBoard, 12000);
}
