const activeToasts = new Map();

function ensureContainer() {
  let el = document.getElementById('toast-container');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast-container';
    el.className = 'toast-container';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-label', 'Notifications');
    document.body.appendChild(el);
  }
  return el;
}

const CATEGORY_LABELS = {
  SUCCESS: 'Success',
  ERROR: 'Error',
  WARNING: 'Warning',
  INFORMATION: 'Info'
};

export function showToast({ category = 'INFORMATION', title, message, dedupKey = null, durationMs = 4500 }) {
  const key = dedupKey || `${category}:${title}:${message}`;
  if (activeToasts.has(key)) return;

  const container = ensureContainer();
  const toast = document.createElement('div');
  toast.className = `toast toast-${category} page-enter`;
  toast.setAttribute('role', category === 'ERROR' ? 'alert' : 'status');

  const body = document.createElement('div');
  body.className = 'stack-sm';
  body.style.gap = '2px';

  const heading = document.createElement('strong');
  heading.textContent = `${CATEGORY_LABELS[category] || 'Notice'}: ${title}`;

  const desc = document.createElement('span');
  desc.style.fontSize = '0.9rem';
  desc.style.color = 'var(--text-secondary)';
  desc.textContent = message || '';

  body.append(heading, desc);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn btn-ghost';
  closeBtn.style.minHeight = '36px';
  closeBtn.style.padding = '0 8px';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '×';

  const dismiss = () => {
    activeToasts.delete(key);
    toast.remove();
  };

  closeBtn.addEventListener('click', dismiss);
  toast.append(body, closeBtn);
  container.appendChild(toast);
  activeToasts.set(key, toast);

  if (durationMs > 0) {
    setTimeout(dismiss, durationMs);
  }
}
