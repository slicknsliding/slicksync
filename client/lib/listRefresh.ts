// Pages and cards → Lists refresh when you come back. The list pages (Users,
// Groups, Addons, Invitations, Vault, Catalogs) register one quiet refetch
// here. It runs when the app comes back after a little while away, and when
// you pull down on a phone (instead of reloading the whole app). It waits
// whenever refreshing would move something under the person: a selection, a
// drag, Arrange mode, an open window or menu, typing in a form.

import { useEffect, useRef } from 'react';
import { helperOn } from '@/lib/effects';

/** How long the app has to have been away before coming back refreshes. */
const AWAY_MS = 30_000;
/** How often a held refresh checks whether the page is free. */
const RETRY_MS = 1500;

type Entry = { run: () => Promise<void>; busy: () => boolean };

let entry: Entry | null = null;
let running = false;
let pending = false;
let hiddenAt: number | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let listening = false;

const WINDOW_OPEN = '[role="dialog"], [aria-modal="true"], [role="menu"], .popup-panel, .arrange-bar, [aria-roledescription="sortable"][aria-pressed="true"]';

/** Is something open or in hand that a refresh would move? */
function pageBusy(): boolean {
  if (!entry || entry.busy()) return true;
  if (document.querySelector(WINDOW_OPEN)) return true;
  const a = document.activeElement as HTMLElement | null;
  // Typing in a form that has not been saved.
  if (a && a.closest?.('form') && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && (a as HTMLInputElement).value !== ''))) return true;
  return false;
}

async function run(): Promise<boolean> {
  if (!entry) return false;
  running = true;
  try { await entry.run(); return true; } catch { return false; } finally { running = false; }
}

function settle() {
  if (retry) { clearTimeout(retry); retry = null; }
  if (!pending || !entry || document.visibilityState !== 'visible') return;
  if (running) { retry = setTimeout(settle, RETRY_MS); return; }
  if (pageBusy()) { retry = setTimeout(settle, RETRY_MS); return; }
  pending = false;
  void run();
}

function onVisibility() {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  const away = hiddenAt !== null && Date.now() - hiddenAt >= AWAY_MS;
  hiddenAt = null;
  if (!away || !entry || !helperOn('listrefresh')) return;
  pending = true;
  settle();
}

/**
 * Pull down: refetch this page's list. True when it worked; false means
 * there is nothing to refetch (or it failed) and the caller reloads the app.
 */
export async function pullRefreshList(): Promise<boolean> {
  if (typeof document === 'undefined' || !entry || !helperOn('listrefresh')) return false;
  // One at a time: wait for the one already going, then take what it fetched.
  while (running) await new Promise((r) => setTimeout(r, 100));
  pending = false;
  return run();
}

/** Registers this page's quiet refetch (it throws when the fetch fails). `busy`: something is picked or being loaded. */
export function useListRefresh(fn: () => Promise<void>, opts?: { busy?: boolean }) {
  const fnRef = useRef(fn);
  const busyRef = useRef(!!opts?.busy);
  useEffect(() => { fnRef.current = fn; busyRef.current = !!opts?.busy; });
  useEffect(() => {
    const mine: Entry = { run: () => fnRef.current(), busy: () => busyRef.current };
    entry = mine;
    if (!listening) { listening = true; document.addEventListener('visibilitychange', onVisibility); }
    return () => {
      if (entry === mine) { entry = null; pending = false; if (retry) { clearTimeout(retry); retry = null; } }
    };
  }, []);
}
