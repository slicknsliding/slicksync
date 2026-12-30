'use client';

import { nowPlayingCounts, type FreshnessRow, type NowPlayingCounts } from '@/lib/playbackFreshness';
import { useSharedNowNumber } from '@/lib/useSharedNow';

/** How many Now Playing rows are playing and paused, on the same clock as the banners. */
export function useNowPlayingCounts(rows: readonly FreshnessRow[] | null | undefined): NowPlayingCounts {
  const watching = useSharedNowNumber((now) => nowPlayingCounts(rows, now).watching);
  const paused = useSharedNowNumber((now) => nowPlayingCounts(rows, now).paused);
  return { watching, paused };
}
