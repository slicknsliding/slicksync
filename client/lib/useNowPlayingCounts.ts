'use client';

import { useMemo } from 'react';
import { nowPlayingCounts, peoplePlaying, personPlaying, type FreshnessRow, type NowPlayingCounts, type PersonPlaying } from '@/lib/playbackFreshness';
import { useSharedNowNumber, useSharedNowText } from '@/lib/useSharedNow';

/** How many Now Playing rows are playing and paused, on the same clock as the banners. */
export function useNowPlayingCounts(rows: readonly FreshnessRow[] | null | undefined): NowPlayingCounts {
  const watching = useSharedNowNumber((now) => nowPlayingCounts(rows, now).watching);
  const paused = useSharedNowNumber((now) => nowPlayingCounts(rows, now).paused);
  return { watching, paused };
}

/** What one person's rows say, on the same clock. */
export function usePersonPlaying<R extends FreshnessRow>(rows: readonly R[]): PersonPlaying<R> | null {
  const text = useSharedNowText((now) => {
    const p = personPlaying(rows, now);
    return p ? JSON.stringify([p.state, rows.indexOf(p.row)]) : '';
  });
  return useMemo(() => {
    if (!text) return null;
    const [state, i] = JSON.parse(text) as [PersonPlaying<R>['state'], number];
    return { state, row: rows[i] };
  }, [text, rows]);
}

/** Who is playing or paused, on the same clock. The caller re-renders only when
 *  someone's state changes. */
export function usePeoplePlaying<R extends FreshnessRow & { user: { id: string }; unknownDevice?: unknown }>(rows: readonly R[]): Map<string, PersonPlaying<R>> {
  const states = useSharedNowText((now) => JSON.stringify([...peoplePlaying(rows, now)].map(([id, p]) => [id, p.state, rows.indexOf(p.row)])));
  return useMemo(() => new Map(
    (JSON.parse(states) as [string, PersonPlaying<R>['state'], number][]).map(([id, state, i]) => [id, { state, row: rows[i] }]),
  ), [states, rows]);
}
