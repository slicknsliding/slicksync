'use client';

import { useEffect } from 'react';
import { startAdaptivePoll } from '@/lib/adaptivePoll';

/**
 * Keeps a page's Now Playing current, as the Dashboard does: every 30 s (every
 * 3 minutes while live updates are connected), at once when a stream starting
 * or stopping is pushed, and every 20 s while there is a row to follow, since a
 * pause isn't always pushed. Never while the tab is hidden.
 *
 * `refresh` asks for Now Playing alone; `poll` is what the slow timer runs, for
 * a page that also shows the feed. Both must be stable (useCallback).
 */
export function useNowPlayingRefresh(refresh: () => void, following: boolean, poll: () => void = refresh): void {
  useEffect(() => {
    const stopPoll = startAdaptivePoll(poll, 30000, 180000);
    // Several devices starting at once send a burst: one refresh for it.
    let liveTimer: ReturnType<typeof setTimeout> | null = null;
    const onLive = () => {
      if (liveTimer) clearTimeout(liveTimer);
      liveTimer = setTimeout(() => { liveTimer = null; refresh(); }, 1500);
    };
    window.addEventListener('slicksync:live-nowplaying', onLive);
    return () => { stopPoll(); if (liveTimer) clearTimeout(liveTimer); window.removeEventListener('slicksync:live-nowplaying', onLive); };
  }, [refresh, poll]);

  useEffect(() => {
    if (!following) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 20000);
    return () => clearInterval(id);
  }, [following, refresh]);
}

/** The rows already held when the new ones say the same, so nothing re-renders. */
export function sameOr<T>(held: T, next: T): T {
  return JSON.stringify(held) === JSON.stringify(next) ? held : next;
}
