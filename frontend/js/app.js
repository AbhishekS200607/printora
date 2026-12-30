import { apiFetch, ensureGuestOrUserSession } from './api.js';
import { escapeHtml } from './auth.js';
import { subscribeRealtime } from './realtime.js';
import { initOfflineBanner, notify } from './notifications.js';
import { saveLocalPdf } from './storage.js';
import { uploadPdfWithProgress } from './upload.js';
import { openBottomSheet } from './components/bottom-sheet.js';
import { renderProgress } from './components/progress.js';
import { getStationDisplay } from './station.js';
import { isSupportedImageFile, convertImageFileToPdf, getPdfPageCount, mergePdfFiles } from './image-to-pdf.js';
import { unlockEncryptedPdfIfNeeded } from './pdf.js';
import { formatFileSize } from './config.js';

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
  const scannedKioskToken = params.get('kiosk_token');
  const shareMode = params.get('mode') === 'share';

  if (shareMode) {
    const shareBanner = document.getElementById('share-mode-banner');
    if (shareBanner) shareBanner.style.display = 'flex';
    const mergeBtnEl = document.getElementById('merge-upload-btn');
    if (mergeBtnEl) mergeBtnEl.textContent = 'Merge & Share';
  }

  const sessionPromise = ensureGuestOrUserSession().then((s) => {
    renderFooterNav(s);
    if (params.get('station') && scannedKioskToken) {
      const claimKey = `sp_kiosk_claimed:${scannedKioskToken}`;
      if (!sessionStorage.getItem(claimKey)) {
        sessionStorage.setItem(claimKey, '1');
        apiFetch('/kiosk/claim-qr', {
          method: 'POST',
          body: { stationCode: requestedCode, kioskToken: scannedKioskToken }
        }).catch(() => {});
      }
    }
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
      maxSizeLabel.textContent = `PDF, PNG, JPG, WebP, DOCX, PPTX up to ${maxPdfSizeMb} MB`;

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

  const queueWrap = document.getElementById('file-queue-wrap');
  const queueListEl = document.getElementById('file-queue-list');
  const queueSummaryEl = document.getElementById('file-queue-summary');
  const mergeUploadBtn = document.getElementById('merge-upload-btn');
  const clearQueueBtn = document.getElementById('clear-queue-btn');
  const addMoreBtn = document.getElementById('add-more-btn');
  const addPhotoBtn = document.getElementById('add-photo-btn');
  const takePhotoBtn = document.getElementById('take-photo-btn');
  const multiPrintBtn = document.getElementById('multi-print-btn');
  const cameraInput = document.getElementById('camera-file-input');
  const modeSegments = document.getElementById('upload-mode-segments');
  let uploadMode = 'single';
  const mergeQueue = [];

  function isOfficeDoc(file) {
    const lower = (file?.name || '').toLowerCase();
    return lower.endsWith('.docx') || lower.endsWith('.pptx');
  }

  function renderMergeQueue() {
    if (!queueWrap || !queueListEl) return;
    if (!mergeQueue.length && uploadMode !== 'multi') {
      queueWrap.style.display = 'none';
      return;
    }
    queueWrap.style.display = 'flex';
    const totalPages = mergeQueue.reduce((s, item) => s + item.pageCount, 0);
    const totalBytes = mergeQueue.reduce((s, item) => s + item.pdfFile.size, 0);
    if (queueSummaryEl) {
      queueSummaryEl.textContent = mergeQueue.length
        ? `${mergeQueue.length} files · ${totalPages} pages · ${formatFileSize(totalBytes)}`
        : 'Add 2 or more PDFs or photos to merge into one print job';
    }
    if (mergeUploadBtn) {
      mergeUploadBtn.disabled = mergeQueue.length === 0;
      mergeUploadBtn.textContent = mergeQueue.length > 1
        ? `Merge & Print (${mergeQueue.length} files)`
        : mergeQueue.length === 1
          ? 'Continue to Print Settings (1 file)'
          : 'Add files above to Merge & Print';
    }
    queueListEl.innerHTML = mergeQueue.length ? mergeQueue.map((item, idx) => `
      <div class="grouped-row" style="border:1px solid var(--border);border-radius:14px;padding:10px 12px;background:var(--surface);">
        <div style="min-width:0;flex:1;">
          <div style="font-weight:700;font-size:0.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${idx + 1}. ${escapeHtml(item.originalName)}</div>
          <div style="font-size:0.8rem;color:var(--text-secondary);">${item.pageCount} page(s) · ${formatFileSize(item.pdfFile.size)}</div>
        </div>
        <div class="row-wrap" style="gap:4px;flex-wrap:nowrap;">
          <button type="button" class="btn btn-secondary" style="min-height:34px;padding:0 10px;font-size:0.8rem;" data-q-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
          <button type="button" class="btn btn-secondary" style="min-height:34px;padding:0 10px;font-size:0.8rem;" data-q-down="${idx}" ${idx === mergeQueue.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
          <button type="button" class="btn btn-secondary" style="min-height:34px;padding:0 10px;font-size:0.8rem;color:var(--error);" data-q-rm="${idx}" aria-label="Remove">✕</button>
        </div>
      </div>
    `).join('') : `<div style="padding:14px;text-align:center;color:var(--text-secondary);font-size:0.86rem;border:1px dashed var(--border);border-radius:12px;">No files queued yet. Tap <strong>+ Add file</strong> or <strong>+ Photo</strong>.</div>`;

    queueListEl.querySelectorAll('[data-q-up]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.qUp);
      if (i > 0) {
        [mergeQueue[i - 1], mergeQueue[i]] = [mergeQueue[i], mergeQueue[i - 1]];
        renderMergeQueue();
      }
    }));
    queueListEl.querySelectorAll('[data-q-down]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.qDown);
      if (i < mergeQueue.length - 1) {
        [mergeQueue[i + 1], mergeQueue[i]] = [mergeQueue[i], mergeQueue[i + 1]];
        renderMergeQueue();
      }
    }));
    queueListEl.querySelectorAll('[data-q-rm]').forEach((b) => b.addEventListener('click', () => {
      mergeQueue.splice(Number(b.dataset.qRm), 1);
      renderMergeQueue();
    }));
  }

  async function uploadSingleAndRedirect(pdfFile, statusLabel = 'Uploading document securely...') {
    if (pdfFile.size > maxPdfSizeMb * 1024 * 1024) {
      throw new Error(`File exceeds maximum allowed size of ${maxPdfSizeMb} MB.`);
    }
    uploadProgressWrap.style.display = 'block';
    renderProgress(uploadProgressWrap, 8, statusLabel);
    try {
      const uploaded = await uploadPdfWithProgress(pdfFile, (pct) => {
        renderProgress(uploadProgressWrap, pct, 'Uploading document securely...');
      });
      if (!isOfficeDoc(pdfFile)) {
        await saveLocalPdf(uploaded.fileId, pdfFile);
      }
      sessionStorage.setItem('sp_last_file', JSON.stringify(uploaded));
      if (shareMode) {
        window.location.href = `/share.html?fileId=${encodeURIComponent(uploaded.fileId)}`;
        return;
      }
      window.location.href = `/print.html?station=${encodeURIComponent(selectedPrinter.station_code)}&fileId=${encodeURIComponent(uploaded.fileId)}`;
    } catch (err) {
      uploadProgressWrap.style.display = 'none';
      notify('ERROR', 'Upload failed', err.message);
    }
  }

  clearQueueBtn?.addEventListener('click', () => {
    mergeQueue.length = 0;
    renderMergeQueue();
  });

  mergeUploadBtn?.addEventListener('click', async () => {
    if (!mergeQueue.length) return;
    mergeUploadBtn.disabled = true;
    try {
      const merged = await mergePdfFiles(mergeQueue.map((item) => item.pdfFile), `merged-${mergeQueue.length}-files.pdf`);
      await uploadSingleAndRedirect(merged, 'Merging & uploading PDF...');
    } catch (err) {
      notify('ERROR', 'Merge failed', err.message);
    } finally {
      mergeUploadBtn.disabled = false;
    }
  });

  function promptPdfPasswordModal(isRetry, filename) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'backdrop open';
      backdrop.innerHTML = `
        <div class="modal-dialog stack-md" role="dialog" aria-modal="true" aria-labelledby="unlock-pdf-title">
          <h3 id="unlock-pdf-title" class="section-title">Unlock Protected PDF</h3>
          <p style="font-size:0.88rem;color:var(--text-secondary);">
            <strong>${escapeHtml(filename || 'This PDF')}</strong> is password-protected. It is unlocked locally in your browser — your password is never sent to the server.
          </p>
          ${isRetry ? '<p style="font-size:0.84rem;color:var(--error);font-weight:600;">Incorrect password — please try again.</p>' : ''}
          <div style="position:relative;">
            <input id="pdf-unlock-pw" class="input" type="password" placeholder="Enter PDF password" autocomplete="off" style="padding-right:70px;" />
            <button id="pdf-unlock-toggle" type="button" class="btn btn-ghost" style="position:absolute;right:6px;top:50%;transform:translateY(-50%);min-height:32px;padding:0 10px;font-size:0.78rem;">Show</button>
          </div>
          <div class="row-wrap" style="justify-content:flex-end;">
            <button id="pdf-unlock-cancel" type="button" class="btn btn-secondary">Cancel</button>
            <button id="pdf-unlock-ok" type="button" class="btn btn-primary">Unlock &amp; Continue</button>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      const pwInput = backdrop.querySelector('#pdf-unlock-pw');
      const toggleBtn = backdrop.querySelector('#pdf-unlock-toggle');
      const finish = (val) => {
        backdrop.remove();
        resolve(val);
      };
      toggleBtn.addEventListener('click', () => {
        const show = pwInput.type === 'password';
        pwInput.type = show ? 'text' : 'password';
        toggleBtn.textContent = show ? 'Hide' : 'Show';
      });
      backdrop.querySelector('#pdf-unlock-cancel').addEventListener('click', () => finish(null));
      backdrop.querySelector('#pdf-unlock-ok').addEventListener('click', () => finish(pwInput.value));
      pwInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish(pwInput.value);
      });
      setTimeout(() => pwInput.focus(), 40);
    });
  }

  async function handleFilesSelection(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    if (!selectedPrinter || !getStationDisplay(selectedPrinter).isOnline) {
      notify('ERROR', 'Station offline', 'This station is offline. Switch to an online station to upload.');
      return;
    }

    // Single DOCX/PPTX goes straight to backend conversion endpoint
    if (files.length === 1 && mergeQueue.length === 0 && isOfficeDoc(files[0])) {
      await uploadSingleAndRedirect(files[0], 'Converting & uploading document...');
      return;
    }

    // Single PDF/image fast path when no merge queue is active and single-file mode is selected
    const forceQueue = uploadMode === 'multi';
    if (files.length === 1 && mergeQueue.length === 0 && !forceQueue) {
      const file = files[0];
      const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
      const isImg = isSupportedImageFile(file);
      if (!isPdf && !isImg) {
        notify('ERROR', 'Invalid file', 'Supported formats: PDF, PNG, JPG, WebP, DOCX, PPTX.');
        dropzone.classList.add('shake');
        setTimeout(() => dropzone.classList.remove('shake'), 350);
        return;
      }
      if (file.size > maxPdfSizeMb * 1024 * 1024) {
        notify('ERROR', 'File too large', `Maximum allowed size is ${maxPdfSizeMb} MB.`);
        return;
      }
      uploadProgressWrap.style.display = 'block';
      renderProgress(uploadProgressWrap, 8, isImg ? 'Converting image to A4 PDF...' : 'Checking & uploading PDF...');
      try {
        let pdfFile = isImg ? await convertImageFileToPdf(file) : file;
        if (isPdf) {
          const unlocked = await unlockEncryptedPdfIfNeeded(
            pdfFile,
            promptPdfPasswordModal,
            maxPdfSizeMb,
            (p, tot) => renderProgress(uploadProgressWrap, Math.round((p / tot) * 35), `Unlocking page ${p} of ${tot}...`)
          );
          pdfFile = unlocked.file;
        }
        await uploadSingleAndRedirect(pdfFile);
      } catch (err) {
        uploadProgressWrap.style.display = 'none';
        notify('ERROR', 'Upload failed', err.message);
      }
      return;
    }

    // Multi-file merge queue
    for (const file of files) {
      const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
      const isImg = isSupportedImageFile(file);
      if (!isPdf && !isImg) {
        notify('WARNING', 'Skipped unsupported file', `"${file.name}" cannot be merged client-side.`);
        continue;
      }
      try {
        let pdfFile = isImg ? await convertImageFileToPdf(file) : file;
        if (isPdf) {
          const unlocked = await unlockEncryptedPdfIfNeeded(pdfFile, promptPdfPasswordModal, maxPdfSizeMb);
          pdfFile = unlocked.file;
        }
        const pageCount = isImg ? 1 : await getPdfPageCount(pdfFile);
        mergeQueue.push({ originalName: file.name, pdfFile, pageCount });
      } catch (err) {
        notify('ERROR', `Could not read ${file.name}`, err.message);
      }
    }
    renderMergeQueue();
  }

  async function openCameraModal() {
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraInput?.click();
      return;
    }
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false
      });
    } catch {
      cameraInput?.click();
      return;
    }

    const body = document.createElement('div');
    body.className = 'stack-md';
    body.innerHTML = `
      <video id="camera-live-video" autoplay playsinline muted style="width:100%;max-height:55vh;border-radius:16px;background:#141414;object-fit:cover;"></video>
      <div class="row-wrap" style="justify-content:flex-end;gap:8px;">
        <button id="camera-cancel-btn" type="button" class="btn btn-secondary">Cancel</button>
        <button id="camera-snap-btn" type="button" class="btn btn-primary" style="font-weight:700;">Capture Photo</button>
      </div>
    `;
    const sheet = openBottomSheet({ title: 'Take Photo', contentEl: body });
    const video = body.querySelector('#camera-live-video');
    video.srcObject = stream;

    const stopStream = () => {
      stream?.getTracks().forEach((t) => t.stop());
    };
    body.querySelector('#camera-cancel-btn').addEventListener('click', () => {
      stopStream();
      sheet.close();
    });
    body.querySelector('#camera-snap-btn').addEventListener('click', () => {
      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      const c = document.createElement('canvas');
      c.width = vw;
      c.height = vh;
      c.getContext('2d').drawImage(video, 0, 0, vw, vh);
      stopStream();
      sheet.close();
      c.toBlob((blob) => {
        if (!blob) return;
        const photoFile = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
        handleFilesSelection([photoFile]);
      }, 'image/jpeg', 0.92);
    });
  }

  chooseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  multiPrintBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    uploadMode = 'multi';
    modeSegments?.querySelectorAll('button[data-upload-mode]').forEach((x) => {
      x.setAttribute('aria-pressed', String(x.dataset.uploadMode === 'multi'));
    });
    renderMergeQueue();
    fileInput.click();
  });
  takePhotoBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openCameraModal();
  });
  addMoreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  addPhotoBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openCameraModal();
  });
  modeSegments?.querySelectorAll('button[data-upload-mode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      uploadMode = btn.dataset.uploadMode;
      modeSegments.querySelectorAll('button[data-upload-mode]').forEach((x) => {
        x.setAttribute('aria-pressed', String(x === btn));
      });
      renderMergeQueue();
    });
  });
  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('label, input, button, .capsule-group')) return;
    fileInput.click();
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    handleFilesSelection(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', () => {
    handleFilesSelection(fileInput.files);
    fileInput.value = '';
  });
  cameraInput?.addEventListener('change', () => {
    handleFilesSelection(cameraInput.files);
    cameraInput.value = '';
  });

  await Promise.all([loadData(), sessionPromise]);
  subscribeRealtime({ 'printer.updated': loadData }, loadData);
}
