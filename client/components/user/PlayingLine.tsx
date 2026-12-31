'use client';

import { pausedAge, pausedLine, type FreshnessRow } from '@/lib/playbackFreshness';
import { useSharedNowText } from '@/lib/useSharedNow';

export type PlayingNow = { state: 'watching' | 'paused'; title: string; row: FreshnessRow };

/**
 * One line saying what a person is playing: "Watching Severance" with a live
 * dot, or "Paused Dune: Part Two · 3 min" with a still one. The classic card
 * and the classic person page show it; the new design has its own status.
 */
export function PlayingLine({ playing, className = '' }: { playing: PlayingNow; className?: string }) {
  const pausedFor = useSharedNowText((now) => pausedAge(playing.row, now) ?? '');
  const paused = playing.state === 'paused';
  const words = paused ? pausedLine(playing.title, pausedFor || null) : playing.title ? `Watching ${playing.title}` : 'Watching now';
  return (
    <span className={`playing-line ${paused ? 'playing-line-paused' : 'playing-line-live'} ${className}`} title={words}>
      <span className="playing-line-dot" aria-hidden="true" />
      <span className="truncate">{words}</span>
    </span>
  );
}
