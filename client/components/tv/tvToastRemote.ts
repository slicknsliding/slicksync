'use client';

// TV only: a message with a button (Undo, Save changes) that answers what the
// remote just pressed takes the remote, so OK can press it. Messages sit
// outside every remote stop and area, so no arrow ever reached one.
//
// It takes the remote only when the message shows within 3 s of an OK press,
// and no other key has been pressed since. A message that turns up later on
// its own (the end of a long Sync All with Try again) leaves the remote where
// it is: a press meant for the page must never land on it. While it holds the
// remote the message waits instead of counting down, and the page's own ring
// steps aside so one ring shows (globals.css, data-tv-toast-held).
//
// OK presses the button, but not in the first half second: a double or held
// press can't undo by accident. Back or any arrow leaves without pressing
// anything. Either way the remote goes back to the control OK was pressed on
// (Undo brings Reset back), else where it was, else the nearest control in its
// area (Reset greys out once pressed).
//
// The Toaster loads this on a TV only, so the page's remote code stays out of
// the pages that have none.

import { ARROWS, focusStop, tvModalOpen } from './useTVModal';
import { landTVZone } from './TVControlZone';

/** The Toaster's shared timer pause. */
export type ToastPause = { start: () => void; end: () => void };
type Hold = { card: HTMLElement; at: number; okOn: HTMLElement | null; prev: HTMLElement | null; pause: ToastPause };

const ANSWER_MS = 3000;
const GUARD_MS = 500;
const BACK = new Set(['Escape', 'GoBack', 'BrowserBack']);

let okAt = -Infinity;
let okOn: HTMLElement | null = null;
let keyAt = -Infinity;
let hold: Hold | null = null;
let watching = false;

const onPage = (el: Element | null): el is HTMLElement =>
  el instanceof HTMLElement && el !== document.body && el !== document.documentElement;

function usable(el: HTMLElement | null): el is HTMLElement {
  return !!el && el.isConnected && !el.matches(':disabled') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
}

/** Lets go of the remote; with `back`, puts it back on the page. */
function release(back: boolean): boolean {
  const h = hold;
  if (!h) return false;
  hold = null;
  h.card.removeAttribute('data-tv-toast');
  document.documentElement.removeAttribute('data-tv-toast-held');
  h.pause.end();
  if (!back) return true;
  const a = document.activeElement;
  if (a && h.card.contains(a)) (a as HTMLElement).blur();
  // A moment for an Undo to bring the control it reset back.
  setTimeout(() => {
    const now = document.activeElement;
    if (onPage(now) && !h.card.contains(now)) return;
    if (usable(h.okOn)) { focusStop(h.okOn); return; }
    if (usable(h.prev)) { focusStop(h.prev); return; }
    landTVZone();
  }, 60);
  return true;
}

function take(card: HTMLElement, pause: ToastPause, shownAt: number): boolean {
  if (hold?.card === card) return true;
  // Not an answer to an OK press, or the person has moved on since it showed.
  if (shownAt - okAt > ANSWER_MS || keyAt > shownAt) return false;
  // A window that took the press may still be closing: tried again shortly.
  if (tvModalOpen()) return false;
  const button = card.querySelector<HTMLElement>('.ss-toast-btn-main');
  if (!usable(button)) return false;
  const a = document.activeElement;
  // A message taking over from another keeps the first one's way back.
  const prev = hold ? hold.prev : (onPage(a) && !card.contains(a) ? a : null);
  const from = hold ? hold.okOn : okOn;
  release(false);
  hold = { card, at: performance.now(), okOn: from, prev, pause };
  card.setAttribute('data-tv-toast', '');
  document.documentElement.setAttribute('data-tv-toast-held', '');
  pause.start();
  button.focus({ preventScroll: true });
  return true;
}

function onKey(e: KeyboardEvent) {
  const now = performance.now();
  const h = hold;
  if (h) {
    const a = document.activeElement;
    // Focus went somewhere else another way: the message no longer holds it.
    if (!a || !h.card.contains(a)) release(false);
    else if (e.key === 'Enter' || ARROWS[e.key] || BACK.has(e.key)) {
      // Never on to the page's remote or the area behind the message.
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Enter') {
        if (e.repeat || now - h.at < GUARD_MS) return;
        (a as HTMLElement).click();
      }
      keyAt = now;
      release(true);
      return;
    }
  }
  keyAt = now;
  if (e.key === 'Enter') {
    okAt = now;
    okOn = onPage(e.target as Element | null) ? (e.target as HTMLElement) : null;
  }
}

/** Starts listening for OK presses (once; on a TV only). */
export function watchTVToasts() {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  // On the way down, before the page's remote and its areas see the press.
  window.addEventListener('keydown', onKey, true);
}

/** A message with a button, while it shows: takes the remote if it answers an
 *  OK press. Returns what to do when it goes. */
export function holdTVToast(card: HTMLElement, pause: ToastPause): () => void {
  const shownAt = performance.now();
  // Its button may settle a moment later, and a window that took the press may still be closing.
  const timers = [40, 160, 400, 800].map((d) => setTimeout(() => { take(card, pause, shownAt); }, d));
  return () => {
    timers.forEach(clearTimeout);
    if (hold?.card !== card) return;
    const a = document.activeElement;
    release(!onPage(a) || card.contains(a));
  };
}

/** The remote's Back while a message holds it: back to the page. */
export function leaveTVToast(): boolean {
  return release(true);
}
