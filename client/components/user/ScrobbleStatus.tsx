'use client';

// Under "Scrobble from other apps" in a person's own Settings: when the last
// play from a scrobbling app arrived and what it was, and, when no TMDb key is
// set, that apps sending only a TMDb or TVDB number can't be recorded yet
// (server/routes/scrobble.js, /public-library/scrobble-status).

import { useEffect, useState } from 'react';
import { userSync } from '@/lib/user-api';

/** "today at 8:14 PM", "yesterday at 9:02 AM", "on Dec 12 at 6:12 PM". */
function arrivedWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today at ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `yesterday at ${time}`;
  const day = d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
  return `on ${day} at ${time}`;
}

export function ScrobbleStatus({ userId, authKey, className = '' }: { userId: string | null | undefined; authKey: string | null | undefined; className?: string }) {
  const [status, setStatus] = useState<{ last: { at: string; title: string } | null; tmdbKey: boolean } | null>(null);

  useEffect(() => {
    if (!userId || !authKey) return;
    userSync.getScrobbleStatus(userId, authKey).then(setStatus).catch(() => setStatus(null));
  }, [userId, authKey]);

  if (!status || (!status.last && status.tmdbKey)) return null;
  return (
    <div className={`text-[12.5px] leading-[1.45] ${className}`} style={{ color: 'var(--color-text-muted)' }}>
      {status.last && (
        <div><b style={{ color: 'var(--color-text)' }}>Last play arrived {arrivedWhen(status.last.at)}:</b> {status.last.title}.</div>
      )}
      {!status.tmdbKey && (
        <div className={status.last ? 'mt-[3px]' : ''}>Apps that send only a TMDb or TVDB number can’t be recorded until whoever runs SlickSync adds a TMDb key.</div>
      )}
    </div>
  );
}
