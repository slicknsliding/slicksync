'use client';

import type { ReactNode } from 'react';
import { TVFocusable } from '@/components/tv/TVFocusable';

// On TV the wrapped control becomes D-pad reachable (OK = the same handler as
// its click); everywhere else it renders exactly as it did.
export function Tv({ on, onEnter, focusKey, children }: { on: boolean; onEnter: () => void; focusKey?: string; children: ReactNode }) {
  return on ? <TVFocusable onEnterPress={onEnter} focusKey={focusKey}>{children}</TVFocusable> : <>{children}</>;
}
