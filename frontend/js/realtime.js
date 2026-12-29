import { CONFIG } from './config.js';

export function subscribeRealtime(handlers = {}, onFallbackPoll = null) {
  let source = null;
  let reconnectDelay = 1000;
  let pollTimer = null;
  let closed = false;

  function startFallbackPolling() {
    if (pollTimer || !onFallbackPoll) return;
    pollTimer = setInterval(() => {
      onFallbackPoll().catch(() => {});
    }, 4000);
  }

  function stopFallbackPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function connect() {
    if (closed) return;
    try {
      source = new EventSource(`${CONFIG.API_BASE}/realtime/stream`, { withCredentials: true });
      source.onopen = () => {
        reconnectDelay = 1000;
        stopFallbackPolling();
      };

      for (const [eventName, fn] of Object.entries(handlers)) {
        source.addEventListener(eventName, (e) => {
          try {
            const parsed = JSON.parse(e.data);
            fn(parsed.payload, parsed);
          } catch {}
        });
      }

      source.onerror = () => {
        source.close();
        startFallbackPolling();
        if (!closed) {
          setTimeout(connect, reconnectDelay);
          reconnectDelay = Math.min(reconnectDelay * 2, 15000);
        }
      };
    } catch {
      startFallbackPolling();
    }
  }

  connect();

  return () => {
    closed = true;
    stopFallbackPolling();
    if (source) source.close();
  };
}
