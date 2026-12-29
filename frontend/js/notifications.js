import { showToast } from './components/toast.js';

export function notify(category, title, message, dedupKey = null) {
  showToast({ category, title, message, dedupKey });
}

export function initOfflineBanner() {
  let banner = document.getElementById('offline-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'offline-banner';
    banner.className = 'offline-banner';
    banner.setAttribute('role', 'status');
    banner.textContent = 'You appear to be offline. Live updates will resume automatically when reconnected.';
    document.body.prepend(banner);
  }

  const update = () => {
    if (navigator.onLine) {
      banner.classList.remove('visible');
    } else {
      banner.classList.add('visible');
    }
  };

  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
}
