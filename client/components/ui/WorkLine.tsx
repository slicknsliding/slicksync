'use client';

import { useEffect, useState } from 'react';

/**
 * The working line (Effects → Working line): a thin line that runs along the
 * top of a card while it syncs or is being checked, then fills and settles
 * when it is done. It sits inside a card that is `position: relative` and
 * draws nothing at all when the effect is off (the stylesheet decides), so a
 * card can always carry one. It leaves the page by itself after it settles.
 */
export function WorkLine({ on }: { on: boolean }) {
  const [phase, setPhase] = useState<'idle' | 'run' | 'done'>(on ? 'run' : 'idle');
  const [was, setWas] = useState(on);
  // Follows the prop while rendering: working starts the line, finished fills it.
  if (was !== on) {
    setWas(on);
    setPhase(on ? 'run' : phase === 'run' ? 'done' : 'idle');
  }
  useEffect(() => {
    if (phase !== 'done') return;
    // The fill takes 0.35s, it holds a moment and then fades (see .fx-work).
    const t = window.setTimeout(() => setPhase('idle'), 700);
    return () => window.clearTimeout(t);
  }, [phase]);
  if (phase === 'idle') return null;
  return <div className="fx-work" data-phase={phase} aria-hidden="true" />;
}
