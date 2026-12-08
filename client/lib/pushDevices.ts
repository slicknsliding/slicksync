// What the push rows share: the friendly name of a device that was never given
// one, and what a test push reports for each device.

// Best-effort friendly guess from a stored User-Agent string, for a device
// that's never been given a custom label. Rough on purpose - this is a
// fallback shown alongside a rename control, not a full UA parser.
export function guessDeviceName(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  const ua = userAgent;
  const isIOS = /iPhone|iPad|iPod/.test(ua);
  const isAndroid = /Android/.test(ua);
  const isMac = /Macintosh/.test(ua);
  const isWindows = /Windows/.test(ua);
  const browser = /Firefox/.test(ua) ? 'Firefox'
    : /Edg\//.test(ua) ? 'Edge'
    : /Chrome/.test(ua) ? 'Chrome'
    : /Safari/.test(ua) ? 'Safari'
    : 'Browser';
  if (isIOS) return `${/iPad/.test(ua) ? 'iPad' : 'iPhone'} - ${browser}`;
  if (isAndroid) return `Android - ${browser}`;
  if (isMac) return `Mac - ${browser}`;
  if (isWindows) return `Windows - ${browser}`;
  return browser;
}

/** One device's answer to a test push. */
export interface PushTestResult {
  id: string;
  label: string | null;
  userAgent: string | null;
  /** The push service accepted it. */
  ok: boolean;
  /** The subscription was dead and has been removed. */
  removed: boolean;
  /** Plain words for what went wrong; null when ok. */
  reason: string | null;
}
