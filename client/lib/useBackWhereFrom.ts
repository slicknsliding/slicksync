'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { useStartPage } from '@/lib/arrange';

type Entry = { url: string | null; index: number };
type Navigation = { currentEntry: Entry | null; entries: () => Entry[] };

// The last two pages, for a browser that can't list its history.
let showing: string | null = null;
let previous: string | null = null;

/** Called by the admin layout on every page change. */
export function trackPage(pathname: string, search: string) {
  if (showing?.split('?')[0] !== pathname) previous = showing;
  showing = pathname + search;
}

/**
 * The SlickSync page behind this one: 'back' when the browser's own Back goes
 * there, its address when only we know, null for none. The browser lists only
 * our pages, with an entry at the same address for each popup opened on one
 * (lib/backCloses). Signing in doesn't count.
 */
function pageBefore(): string | null {
  const nav = (window as unknown as { navigation?: Navigation }).navigation;
  if (!nav?.currentEntry) return previous;
  const path = nav.entries().slice(0, nav.currentEntry.index).reverse()
    .map((e) => (e.url ? new URL(e.url).pathname : ''))
    .find((p) => p !== window.location.pathname);
  return path && !/^\/login(\/|$)/.test(path) ? 'back' : null;
}
const never = () => () => {};

/**
 * Back to the page somebody came from, or the Dashboard when they opened
 * `here` directly. Null when there is nowhere to go: `here` is where SlickSync
 * opens, and it just did.
 */
export function useBackWhereFrom(here: string): (() => void) | null {
  const router = useRouter();
  const { startPage } = useStartPage();
  const before = useSyncExternalStore(never, pageBefore, () => null);
  const back = useCallback(() => {
    const to = pageBefore();
    if (to === 'back') router.back(); else router.push(to || '/');
  }, [router]);
  return before || startPage !== here ? back : null;
}
