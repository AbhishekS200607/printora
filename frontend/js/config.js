export const CONFIG = {
  API_BASE: '/api',
  PDFJS_URL: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.7.76/pdf.min.mjs',
  PDFJS_WORKER_URL: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.7.76/pdf.worker.min.mjs',
  MAX_PDF_SIZE_MB: 20
};

export function formatPaise(paise) {
  const amount = (Number(paise || 0) / 100).toFixed(2);
  return `₹${amount}`;
}

export function formatFileSize(bytes) {
  const b = Math.max(0, Number(bytes || 0));
  if (b < 1024 * 1024) {
    return `${Math.max(1, Math.round(b / 1024))} KB`;
  }
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatIndianDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

export function formatDuration(seconds) {
  const sec = Math.max(0, Number(seconds || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

export function statusBadgeClass(status) {
  const s = String(status || '').toUpperCase();
  if (['COMPLETED', 'SUCCEEDED', 'ONLINE'].includes(s)) return 'badge-success';
  if (['PRINTING', 'ASSIGNED', 'QUEUED', 'PROCESSING', 'VALIDATED'].includes(s)) return 'badge-info';
  if (['AWAITING_PAYMENT', 'PENDING', 'BUSY', 'REVIEW_REQUIRED'].includes(s)) return 'badge-warning';
  if (['FAILED', 'ERROR', 'EXPIRED', 'AMOUNT_MISMATCH', 'OFFLINE', 'CANCELLED'].includes(s)) return 'badge-error';
  return 'badge-neutral';
}
