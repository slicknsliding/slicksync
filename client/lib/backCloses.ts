// Pages and cards → Back closes the open window. While a window is open, one
// history entry stands for it, on top of the page's own: Back steps off it and
// the window closes, leaving the page where it was. Closed any other way (its
// X, Escape, a tap outside, Save, a link inside it), the window leaves its
// entry behind rather than stepping back itself - stepping back then would
// cancel a page change the same press started - and the entry is passed over
// when Back or Forward reaches it, so Back still goes to the page before.
//
// The entries carry `slickWindow` (the window's entry) and `slickBase` (the
// entry under it), both the window's token. A token stays open only while its
// window is open on this page; a reload forgets them all.
//
// No imports: tests load it directly. The listening part (watchBackCloses,
// openWindowEntry) runs in the browser; useBackCloses is the windows' hook.

export interface WindowMarks {
  slickWindow?: string;
  slickBase?: string;
}

export type BackStep = 'close' | 'back' | 'forward' | null;

/**
 * What a step through history means, from the entry that was showing to the
 * one it landed on:
 *  - off an open window's entry onto the one under it: 'close' that window;
 *  - off a closed window's entry the person was on (it looks just like the page
 *    under it): one more step 'back', so Back goes to the page before;
 *  - onto a closed window's entry: on past it, 'forward' when coming up from
 *    under it, otherwise 'back' (one after another, for several in a row);
 *  - anything else: null, an ordinary trip between pages.
 * `skipping`: this step was one of these passes, so a page reached by it is
 * where the person was going and is not passed over again.
 */
export function backStep(from: WindowMarks | null | undefined, to: WindowMarks | null | undefined, isOpen: (token: string) => boolean, skipping = false): BackStep {
  const left = from?.slickWindow;
  if (left && to?.slickBase === left) {
    if (isOpen(left)) return 'close';
    if (!skipping) return 'back';
    // Passing over: stop here unless this is a closed window's entry too.
  }
  const landed = to?.slickWindow;
  if (landed && !isOpen(landed)) return from?.slickBase === landed ? 'forward' : 'back';
  return null;
}

/** A step between a window's entry and the page under it: no page changes. */
export function isWindowStep(from: WindowMarks | null | undefined, to: WindowMarks | null | undefined): boolean {
  const left = from?.slickWindow;
  return (!!left && to?.slickBase === left) || (!!to?.slickWindow && from?.slickBase === to.slickWindow);
}

type Marked = WindowMarks & Record<string, unknown>;

/** The windows open now: token → how to close it. */
const open = new Map<string, () => void>();
/** The entry showing, as far as this knows: what each step left. */
let showing: Marked | null = null;
let skipping = false;
/** The passes began on this page, over windows closed on it: they go on until it is left. */
let leaving = false;
let skipTimer = 0;
let seq = 0;
const steps = new WeakMap<Event, boolean>();

const stateOf = (s: unknown): Marked => (s && typeof s === 'object' ? (s as Marked) : {});

/**
 * Was this Back or Forward only a window's entry and the page under it? Other
 * listeners (where the page scrolls back to) leave such a step alone. Right
 * whichever listener asks first.
 */
export function windowStep(e: PopStateEvent): boolean {
  const known = steps.get(e);
  if (known !== undefined) return known;
  const v = isWindowStep(showing ?? stateOf(window.history.state), stateOf(e.state));
  steps.set(e, v);
  return v;
}

/** Listens to Back and Forward for every window. Returns the undo. */
export function watchBackCloses(): () => void {
  showing = stateOf(window.history.state);
  const pop = (e: PopStateEvent) => {
    windowStep(e);
    const from = showing;
    const to = stateOf(e.state);
    showing = to;
    const wasSkipping = skipping;
    skipping = false;
    const step = backStep(from, to, (t) => open.has(t), wasSkipping && !leaving);
    leaving = step === 'back' && (leaving || !wasSkipping) && !!from?.slickWindow && to.slickBase === from.slickWindow;
    if (step === 'close') {
      const token = from?.slickWindow as string;
      const close = open.get(token);
      open.delete(token);
      close?.();
    } else if (step) {
      skipping = true;
      // A step that goes nowhere (no entry that way) mustn't leave the next real one counted as a pass.
      window.clearTimeout(skipTimer);
      skipTimer = window.setTimeout(() => { skipping = false; }, 800);
      if (step === 'forward') window.history.forward(); else window.history.back();
    }
  };
  window.addEventListener('popstate', pop);
  return () => window.removeEventListener('popstate', pop);
}

/**
 * Opens a window's entry: the page's own entry learns it is under the window,
 * and the window gets one of its own at the same address, so nothing about the
 * page changes. Returns the undo for when the window closes, or null when the
 * browser refused. Closed any other way than Back, its entry stays behind and
 * is passed over.
 */
export function openWindowEntry(close: () => void): (() => void) | null {
  const token = `w${Date.now().toString(36)}${(++seq).toString(36)}`;
  const base = stateOf(window.history.state);
  const mine: Marked = { ...base, slickWindow: token };
  delete mine.slickBase;
  try {
    window.history.replaceState({ ...base, slickBase: token }, '');
    window.history.pushState(mine, '');
  } catch {
    return null;
  }
  showing = mine;
  open.set(token, close);
  return () => { open.delete(token); };
}
