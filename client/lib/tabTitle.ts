'use client';

// The browser tab's name, in one place. Two things want to change it: the
// unread notifications put "(3) " in front of it, and a running Sync All
// swaps the page's name for how far it got ("Syncing 3 of 6 · SlickSync", then
// how it went for a moment). Both go through here so they cannot fight over
// document.title: this holds the page's own title, and writes the combined
// one - the count in front, the progress in place of the name.
//
// Pages set their own titles ("SlickSync - Sam") and Next.js swaps the <title>
// element whenever they do, so the combined title cannot be written once. This
// watches the head and puts it back together after whatever the page chose.
// The write only happens when the title is not already right, so it cannot
// chase its own change.

import { useEffect, useRef } from 'react';
import { useHelperOn } from '@/lib/arrange';
import { COUNT_PREFIX, composeTitle, progressText, syncDoneText } from '@/lib/quickHelpers';

let unread = 0;
let progress: string | null = null;
// The page's own title, and what was last written over it.
let plain = '';
let applied: string | null = null;
let watch: MutationObserver | null = null;

function apply() {
  const now = document.title;
  // Anything other than what was last written is the page's own title: it has just changed it.
  if (applied === null || now !== applied) plain = now.replace(COUNT_PREFIX, '');
  const next = composeTitle(plain, unread, progress);
  if (now !== next) document.title = next;
  applied = next;
}

function refresh() {
  if (typeof document === 'undefined') return;
  if (unread > 0 || progress !== null) {
    if (!watch) {
      watch = new MutationObserver(apply);
      watch.observe(document.head, { childList: true, subtree: true, characterData: true });
    }
    apply();
    return;
  }
  // Nothing to say: the page's own title comes back.
  if (watch) { watch.disconnect(); watch = null; }
  if (applied !== null && document.title === applied) document.title = plain;
  applied = null;
}

/** How many notifications are unread (0 for none). */
export function setUnreadCount(n: number) {
  unread = n;
  refresh();
}

/** What a running sync says ("Syncing 3 of 6"), or null for nothing. */
export function setSyncProgress(text: string | null) {
  progress = text;
  refresh();
}

/**
 * Helpers → Sync progress in the tab name: while Sync All runs, the tab says
 * how far it got, then how it went for a moment ("All synced", "Synced 4 of 6",
 * "Sync failed"). Pass the page's own count while it runs ({ done, total,
 * worked }: worked = how many have synced so far), null otherwise. The last
 * count before null decides what it says, so report the final one at the end.
 */
export function useSyncTitle(at: { done: number; total: number; worked?: number } | null) {
  const on = useHelperOn('tabtitle');
  const ran = useRef(false);
  const last = useRef<{ worked?: number; total: number }>({ total: 0 });
  const timer = useRef<number>(0);
  const done = at?.done;
  const total = at?.total;
  const worked = at?.worked;
  useEffect(() => {
    if (!on) { ran.current = false; setSyncProgress(null); return; }
    if (done !== undefined && total !== undefined) {
      window.clearTimeout(timer.current);
      ran.current = true;
      last.current = { worked, total };
      setSyncProgress(progressText(done, total));
      return;
    }
    if (ran.current) {
      ran.current = false;
      setSyncProgress(syncDoneText(last.current.worked, last.current.total));
      timer.current = window.setTimeout(() => setSyncProgress(null), 2500);
    }
  }, [on, done, total, worked]);
  // Leaving the page takes it away.
  useEffect(() => () => { window.clearTimeout(timer.current); setSyncProgress(null); }, []);
}
