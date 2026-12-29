import { CONFIG } from './config.js';

export class ApiClientError extends Error {
  constructor({ code, message, requestId, retryable, status }) {
    super(message || 'Request failed');
    this.code = code || 'API_ERROR';
    this.requestId = requestId || '';
    this.retryable = Boolean(retryable);
    this.status = status || 500;
  }
}

export async function apiFetch(path, options = {}) {
  const url = path.startsWith('http') ? path : `${CONFIG.API_BASE}${path}`;
  const headers = { ...(options.headers || {}) };
  const method = (options.method || 'GET').toUpperCase();
  let body = options.body;

  if (body === undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    body = {};
  }

  if (body !== undefined && !(body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  let response;
  try {
    response = await fetch(url, {
      credentials: 'include',
      ...options,
      headers,
      body: body !== undefined && !(body instanceof FormData) && typeof body !== 'string'
        ? JSON.stringify(body)
        : body
    });
  } catch {
    throw new ApiClientError({
      code: 'NETWORK_UNAVAILABLE',
      message: 'Network connection lost. Please check your internet and retry.',
      retryable: true,
      status: 0
    });
  }

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : await response.text();

  if (!response.ok) {
    const errPayload = data?.error || {};
    throw new ApiClientError({
      code: errPayload.code || 'HTTP_ERROR',
      message: errPayload.message || `Request failed with status ${response.status}`,
      requestId: errPayload.requestId || '',
      retryable: errPayload.retryable ?? response.status >= 500,
      status: response.status
    });
  }

  return data;
}

export function clearSessionCache() {
  try {
    sessionStorage.removeItem('sp_session_v1');
    sessionStorage.removeItem('sp_last_file');
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('sp_home_cache:')) sessionStorage.removeItem(k);
    }
    localStorage.removeItem('sp_last_file');
    localStorage.removeItem('sp_draft_job');
  } catch {}
}

export async function ensureGuestOrUserSession() {
  try {
    const cached = JSON.parse(sessionStorage.getItem('sp_session_v1') || 'null');
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  } catch {}

  const me = await apiFetch('/auth/me');
  let resolved = me;
  if (me.mode === 'anonymous') {
    const guest = await apiFetch('/auth/guest', { method: 'POST', body: {} });
    resolved = { authenticated: false, mode: 'guest', sessionId: guest.sessionId };
  }
  try {
    sessionStorage.setItem('sp_session_v1', JSON.stringify({ data: resolved, expiresAt: Date.now() + 45000 }));
  } catch {}
  return resolved;
}
