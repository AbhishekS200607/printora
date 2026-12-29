import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { escapeHtml } from './auth.js';
import { subscribeRealtime } from './realtime.js';
import { initOfflineBanner, notify } from './notifications.js';
import { saveLocalPdf } from './storage.js';
import { uploadPdfWithProgress } from './upload.js';
import { openBottomSheet } from './components/bottom-sheet.js';
import { renderProgress } from './components/progress.js';
import { getStationDisplay } from './station.js';
import { isSupportedImageFile, convertImageFileToPdf } from './image-to-pdf.js';

export async function initHomePage() {
  initOfflineBanner();

  const statusPill = document.getElementById('printer-status-pill');
  const statusText = document.getElementById('printer-status-text');
  const stationNameEl = document.getElementById('station-name');
  const stationLocEl = document.getElementById('station-location');
  const maxSizeLabel = document.getElementById('max-size-label');
  const dropzone = document.getElementById('upload-dropzone');
  const fileInput = document.getElementById('pdf-file-input');
  const chooseBtn = document.getElementById('choose-pdf-btn');
  const uploadProgressWrap = document.getElementById('upload-progress-wrap');
  const switchBtn = document.getElementById('switch-station-btn');
  const footerNav = document.getElementById('home-footer-nav');

  let printers = [];
  let selectedPrinter = null;
  let maxPdfSizeMb = 20;

  const params = new URLSearchParams(window.location.search);
  const requestedCode = params.get('station') || localStorage.getItem('sp_station_code') || 'LIB-01';

  const sessionPromise = ensureGuestOrUserSession().then((s) => {
    renderFooterNav(s);
    return s;
  });

  function renderFooterNav(sess) {
    if (!footerNav) return;
    if (sess?.authenticated && sess.user) {
      footerNav.innerHTML = `
        <a href="/history.html" class="btn btn-ghost">My Prints</a>
        <a href="/profile.html" class="btn btn-ghost">${escapeHtml(sess.user.fullName || sess.user.email)}</a>
      `;
    } else {
      footerNav.innerHTML = `
        <a href="/login.html" class="btn btn-ghost" style="color:var(--text-secondary);">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          <span>Sign in <span style="font-weight:400;">(optional)</span></span>
        </a>
        <a href="/history.html" class="btn btn-ghost" style="font-size:0.875rem;">My Jobs</a>
      `;
    }
  }

  function renderSelectedPrinter() {
    if (!selectedPrinter) return;
    localStorage.setItem('sp_station_code', selectedPrinter.station_code);
    stationNameEl.textContent = selectedPrinter.name;
    stationLocEl.textContent = `${selectedPrinter.location} · ${selectedPrinter.station_code}`;

    const disp = getStationDisplay(selectedPrinter);
    statusPill.className = `status-pill ${disp.pillClass}`;
    statusText.textContent = disp.label;

    const offlineBanner = document.getElementById('upload-offline-banner');
    if (!disp.isOnline) {
      if (offlineBanner) offlineBanner.style.display = 'block';
      if (chooseBtn) chooseBtn.disabled = true;
      dropzone.style.opacity = '0.55';
      dropzone.style.pointerEvents = 'none';
    } else {
      if (offlineBanner) offlineBanner.style.display = 'none';
      if (chooseBtn) chooseBtn.disabled = false;
      dropzone.style.opacity = '1';
      dropzone.style.pointerEvents = 'auto';
    }
  }

  async function loadData() {
    try {
      const [{ printers: list }, pricing] = await Promise.all([
        apiFetch('/printers'),
        apiFetch('/pricing')
      ]);
      printers = list;
      maxPdfSizeMb = pricing.maxPdfSizeMb || 20;
      maxSizeLabel.textContent = `PDF, PNG, JPG, or WebP up to ${maxPdfSizeMb} MB`;

      selectedPrinter =
        printers.find((p) => p.station_code.toUpperCase() === requestedCode.toUpperCase()) ||
        printers.find((p) => p.status === 'online') ||
        printers[0] ||
        null;

      renderSelectedPrinter();
    } catch (err) {
      notify('ERROR', 'Connection issue', err.message);
    }
  }

  switchBtn?.addEventListener('click', () => {
    const content = document.createElement('div');
    content.className = 'stack-md';
    content.innerHTML = `
      <div class="row-wrap">
        <input id="sheet-station-code" class="input" type="text" placeholder="Enter station code (e.g. LIB-01)" style="flex:1;" />
        <button id="sheet-code-go" type="button" class="btn btn-primary">Go</button>
      </div>
      <div class="stack-sm">
        ${printers.map((p) => `
          <button type="button" class="station-card" data-pick-station="${escapeHtml(p.station_code)}" style="border:1px solid var(--border);cursor:pointer;width:100%;text-align:left;">
            <div>
              <strong>${escapeHtml(p.name)}</strong>
              <div style="font-size:0.85rem;color:var(--text-secondary);">${escapeHtml(p.location)} · ${escapeHtml(p.station_code)}</div>
            </div>
            <span class="status-pill ${p.status === 'online' ? 'online' : 'offline'}">
              <span class="status-pill-dot"></span>${escapeHtml(p.status)}
            </span>
          </button>
        `).join('')}
      </div>
    `;

    const { close } = openBottomSheet({ title: 'Select Print Station', contentEl: content });

    content.querySelectorAll('[data-pick-station]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-pick-station');
        selectedPrinter = printers.find((p) => p.station_code === code) || selectedPrinter;
        renderSelectedPrinter();
        close();
      });
    });

    content.querySelector('#sheet-code-go')?.addEventListener('click', () => {
      const code = content.querySelector('#sheet-station-code').value.trim().toUpperCase();
      const found = printers.find((p) => p.station_code.toUpperCase() === code);
      if (found) {
        selectedPrinter = found;
        renderSelectedPrinter();
        close();
      } else {
        notify('WARNING', 'Station not found', `No active station matched "${code}".`);
      }
    });
  });

  async function handleFileSelection(file) {
    if (!file) return;
    if (!selectedPrinter || !getStationDisplay(selectedPrinter).isOnline) {
      notify('ERROR', 'Station offline', 'This station is offline. Switch to an online station to upload.');
      return;
    }
    const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
    const isImg = isSupportedImageFile(file);
    if (!isPdf && !isImg) {
      notify('ERROR', 'Invalid file', 'Only PDF, PNG, JPG, and WebP files are supported.');
      dropzone.classList.add('shake');
      setTimeout(() => dropzone.classList.remove('shake'), 350);
      return;
    }
    if (file.size > maxPdfSizeMb * 1024 * 1024) {
      notify('ERROR', 'File too large', `Maximum allowed size is ${maxPdfSizeMb} MB.`);
      return;
    }

    uploadProgressWrap.style.display = 'block';
    renderProgress(uploadProgressWrap, 8, isImg ? 'Converting image to A4 PDF...' : 'Validating & uploading PDF...');

    try {
      const pdfFile = isImg ? await convertImageFileToPdf(file) : file;
      if (pdfFile.size > maxPdfSizeMb * 1024 * 1024) {
        throw new Error(`Converted PDF exceeds ${maxPdfSizeMb} MB.`);
      }
      const uploaded = await uploadPdfWithProgress(pdfFile, (pct) => {
        renderProgress(uploadProgressWrap, pct, 'Uploading document securely...');
      });
      await saveLocalPdf(uploaded.fileId, pdfFile);
      sessionStorage.setItem('sp_last_file', JSON.stringify(uploaded));
      window.location.href = `/print.html?station=${encodeURIComponent(selectedPrinter.station_code)}&fileId=${encodeURIComponent(uploaded.fileId)}`;
    } catch (err) {
      uploadProgressWrap.style.display = 'none';
      notify('ERROR', 'Upload failed', err.message);
    }
  }

  chooseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    handleFileSelection(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', () => handleFileSelection(fileInput.files[0]));

  await Promise.all([loadData(), sessionPromise]);
  subscribeRealtime({ 'printer.updated': loadData }, loadData);
}
