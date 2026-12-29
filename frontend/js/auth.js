import { apiFetch, clearSessionCache } from './api.js';
import { clearAllLocalPdfs } from './storage.js';

export async function getCurrentSession() {
  return apiFetch('/auth/me');
}

export async function login(email, password) {
  clearSessionCache();
  await clearAllLocalPdfs().catch(() => {});
  navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_CACHE' });
  return apiFetch('/auth/login', {
    method: 'POST',
    body: { email, password }
  });
}

export async function register(email, password, fullName) {
  clearSessionCache();
  await clearAllLocalPdfs().catch(() => {});
  navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_CACHE' });
  return apiFetch('/auth/register', {
    method: 'POST',
    body: { email, password, fullName }
  });
}

export async function logout() {
  clearSessionCache();
  await clearAllLocalPdfs().catch(() => {});
  navigator.serviceWorker?.controller?.postMessage({ type: 'CLEAR_CACHE' });
  return apiFetch('/auth/logout', { method: 'POST' });
}

export async function updateProfile(payload) {
  return apiFetch('/auth/profile', {
    method: 'PATCH',
    body: payload
  });
}

export function renderAuthNav(container, session) {
  if (!container) return;
  if (session?.authenticated && session.user) {
    container.innerHTML = `
      <a class="btn btn-ghost" href="/history.html">History</a>
      <a class="btn btn-secondary" href="/profile.html">${escapeHtml(session.user.fullName || session.user.email)}</a>
    `;
  } else {
    container.innerHTML = `
      <span class="badge badge-neutral">Guest Mode</span>
      <a class="btn btn-ghost" href="/history.html">My Jobs</a>
      <a class="btn btn-secondary" href="/login.html">Sign in</a>
    `;
  }
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
