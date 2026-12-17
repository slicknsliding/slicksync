'use client';

// Under SlickTrax on a person's page, after the catalog switch: "Leave out
// what Maya has watched". Their choice, off by default
// (server/utils/traxHideWatched.js); the same switch is in their own
// Settings. On, the Watchlist row on their Stremio or Nuvio home leaves out
// what they finished.

import { useEffect, useState } from 'react';
import { ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { api } from '@/lib/api';

export function TraxHideWatchedRow({ userId, name, isTV }: { userId: string; name: string; isTV?: boolean }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.getTraxHideWatched(userId).then((r) => setOn(r.on)).catch(() => setOn(null));
  }, [userId]);

  if (on === null) return null;

  const title = `Leave out what ${name} has watched`;
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.setTraxHideWatched(userId, !on);
      setOn(next.on === true);
      toast.success(next.on ? `What ${name} has watched leaves their Watchlist row` : `${name}’s Watchlist row shows everything again`);
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not change that');
    } finally {
      setBusy(false);
    }
  };

  const sw = <ToggleSwitch checked={on} onChange={toggle} disabled={busy} title={title} />;
  return (
    <div className="flex items-start justify-between gap-4 mt-3 p-3 rounded-xl ml-0 sm:ml-[52px]" style={{ background: 'var(--color-surface-hover)' }}>
      <div className="min-w-0">
        <p className="text-sm font-medium text-default">{title}</p>
        <p className="text-xs text-muted mt-0.5">
          Titles {name} has finished drop off the Watchlist row on their Stremio or Nuvio home. Nothing leaves the household watchlist, and a show stays until they reach its latest episode.
        </p>
      </div>
      <div className="shrink-0">{isTV ? <TVFocusable onEnterPress={toggle}>{sw}</TVFocusable> : sw}</div>
    </div>
  );
}
