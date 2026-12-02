// Pages and cards → Half-filled windows come back. An Add window closed by
// accident (a tap outside, Esc, Back) keeps what had been typed in it, for
// this browser tab, and opens with it next time, under a "Picked up where you
// left off · Start over" line. Passwords, keys and anything that may hold
// them are never kept: each window strips them before anything is saved.
// Saving it, pressing Cancel or Start over drops it.

import { useEffect, useLayoutEffect, useRef } from 'react';

const PREFIX = 'slicksync-draft:';
// Older than this, a draft is forgotten.
const KEEP_MS = 12 * 60 * 60 * 1000;

export function readDraft<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(PREFIX + key);
    if (!raw) return null;
    const v = JSON.parse(raw) as { at?: number; values?: T };
    if (!v || typeof v.at !== 'number' || Date.now() - v.at > KEEP_MS || !v.values) { sessionStorage.removeItem(PREFIX + key); return null; }
    return v.values;
  } catch { return null; }
}

export function writeDraft<T>(key: string, values: T): void {
  try { sessionStorage.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), values })); } catch { /* storage blocked or full */ }
}

export function dropDraft(key: string): void {
  try { sessionStorage.removeItem(PREFIX + key); } catch { /* storage blocked */ }
}

/**
 * Keeps a window's typing while it is open: saved as it changes (already
 * stripped of anything secret by the caller), dropped when it is emptied.
 * The first pass after it opens is skipped, so opening an empty window never
 * wipes a draft that is about to be put back.
 */
export function useDraftSaver<T>(key: string, active: boolean, values: T, isEmpty: (v: T) => boolean, on: boolean): void {
  const skip = useRef(true);
  const emptyRef = useRef(isEmpty);
  useLayoutEffect(() => { emptyRef.current = isEmpty; });
  useEffect(() => {
    if (!active) { skip.current = true; return; }
    if (!on) return;
    if (skip.current) { skip.current = false; return; }
    if (emptyRef.current(values)) dropDraft(key); else writeDraft(key, values);
  }, [key, active, values, on]);
}
