// A page that broke reports itself (Metrics > Health, "Screen crashes").
// Only four facts leave the browser: the error's class name, the page path
// (the server takes the ids out of it), the version, and a random id this
// browser keeps so the same person is counted once. Never the error text.
// No imports, so the root error page can use it with nothing else loaded.

const CLIENT_KEY = 'slicksync-crash-client';
const sent = new Set<string>();

function clientId(): string {
  try {
    let id = localStorage.getItem(CLIENT_KEY);
    if (!id || !/^[A-Za-z0-9-]{8,64}$/.test(id)) {
      id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      localStorage.setItem(CLIENT_KEY, id);
    }
    return id;
  } catch {
    return '';
  }
}

export function reportCrash(error: unknown): void {
  try {
    if (typeof window === 'undefined') return;
    const kind = error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name || 'Error') : 'Error';
    const page = window.location.pathname;
    // Once per kind and page while the tab is open: Try again that breaks
    // again is the same crash, not a new one.
    const key = `${kind} ${page}`;
    if (sent.has(key)) return;
    sent.add(key);
    const base = process.env.NEXT_PUBLIC_API_URL || '/api';
    void fetch(`${base}/crash-report`, {
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, page, version: process.env.NEXT_PUBLIC_APP_VERSION || '', client: clientId() }),
    }).catch(() => {});
  } catch {
    // Reporting must never add a second failure.
  }
}
