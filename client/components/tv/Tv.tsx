'use client';

import type { ReactNode } from 'react';
import { TVFocusable } from '@/components/tv/TVFocusable';

// On TV the wrapped control becomes D-pad reachable (OK = the same handler as
// its click); everywhere else it renders exactly as it did. `className` goes
// on the stop's own box, which only a TV has: what the control needs from the
// row it sits in (its gap above, hugging its words).
export function Tv({ on, onEnter, focusKey, className, children }: { on: boolean; onEnter: () => void; focusKey?: string; className?: string; children: ReactNode }) {
  return on ? <TVFocusable onEnterPress={onEnter} focusKey={focusKey} className={className}>{children}</TVFocusable> : <>{children}</>;
}
