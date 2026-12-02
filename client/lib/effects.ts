'use client';

// Effects (Themes → Layout → Effects): the small motions that answer a press,
// a removal, a cleared list, a pop-up, a finished sync and a switch. Each has
// its own switch, saved to the account in the arrangement; everything is on by
// default. They are all off on a TV (Long names slide is the one that also
// runs there), and whenever motion is Reduced (the account's choice, or the
// device's when the account follows it).
//
// The stylesheet reads <html data-fx-off="..."> (the ones switched off); the
// helpers here read the same attribute, so a component never needs the
// arrangement to know whether to move.

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { isRecent, listChange, nameSlide, needsJump, slideDirection } from '@/lib/motionRules';
import { HELPERS, fitScrollLeft, foldScroll, helperChoice, type HelperChoices, type HelperId } from '@/lib/quickHelpers';

export const EFFECTS = [
  { id: 'press', title: 'Pressing things', line: 'Cards that open and buttons dip while you press them', on: true },
  { id: 'remove', title: 'Removing and putting back', line: 'Cards shrink away, the rest glide over, and a ring shows what came back', on: true },
  { id: 'clear', title: 'Clearing lists', line: 'Notifications sweep away and a tick confirms it', on: true },
  { id: 'popups', title: 'Pop-ups', line: 'Pop-ups that open from a pill grow out of its pointer', on: true },
  { id: 'sync', title: 'Sync result', line: 'One ring on the dot when a sync lands, one nudge when it can’t', on: true },
  { id: 'switches', title: 'Sliding switches', line: 'The highlight slides to your choice', on: true },
  { id: 'loading', title: 'Opening a page', line: 'The new page glides up into place, and a thin line shows across the top when it is slow. Nothing fades or dims', on: true },
  { id: 'vibrate', title: 'Vibrate on Android phones', line: 'A tiny buzz on press-and-hold and on deleting. iPhones don’t allow it', on: true },
  { id: 'holdring', title: 'Press-and-hold ring', line: 'On a phone, a small ring fills around your finger while you hold a card, and its menu opens when the ring is full', on: true },
  { id: 'splash', title: 'Opening the app', line: 'The SlickSync mark comes together, then moves into its place on the page. Once each time the app starts', on: true },
  { id: 'numbers', title: 'Counting numbers', line: 'Big figures roll up when a page opens and roll over when they change, and the counts on tabs roll over too', on: true },
  { id: 'poster', title: 'Poster to detail', line: 'A details window opened from a poster grows out of that poster and goes back into it', on: true },
  { id: 'drag', title: 'Drag and drop', line: 'What you pick up lifts a little, and lands with a small settle', on: true },
  { id: 'toggles', title: 'On/off switches', line: 'The knob slides with a slight overshoot and a tiny stretch', on: true },
  { id: 'bell', title: 'Bell nudge', line: 'The bell rocks once and the count pops in when a notification arrives while you are looking', on: true },
  { id: 'marks', title: 'Marks', line: 'Watchlist, Watched, Follow and the thumbs pop as you set them, and a tick draws itself', on: true },
  { id: 'nowplaying', title: 'Now Playing', line: 'Banners slide in and out as people start and stop, and the progress bar moves smoothly', on: true },
  { id: 'arrive', title: 'Cards arrive in order', line: 'When a list first appears, its first cards rise into place one after another. Nothing fades', on: true },
  { id: 'charts', title: 'Charts draw themselves', line: 'A chart line draws from left to right the first time you see it, never on a background refresh', on: true },
  { id: 'cardpage', title: 'Card to page', line: 'A person’s card grows into the top of their page and goes back into it when you leave', on: true },
  { id: 'sheetdrag', title: 'Drag a window down', line: 'On a phone, a window follows your finger when you pull it down and closes when you let go', on: true },
  { id: 'fold', title: 'Folds glide open', line: 'Folded cards and sections slide open and closed instead of popping', on: true },
  { id: 'moves', title: 'Lists rearrange smoothly', line: 'When a search, filter or sort changes a list, the cards glide to their new places', on: true },
  { id: 'working', title: 'Working line', line: 'A thin line runs along the top of a card while it syncs or checks, then settles', on: true },
  { id: 'arrival', title: 'Jump to what you added', line: 'After you add something, the page glides to it and a ring marks it', on: true },
  { id: 'diff', title: 'Show what a sync changed', line: 'After a sync, new addons get a green edge and removed ones say Removed before they go', on: true },
  { id: 'theme', title: 'Theme spreads from your pick', line: 'A new theme spreads out in a circle from the one you picked', on: true },
  { id: 'tabslide', title: 'Tabs slide', line: 'The list slides in from the side of the tab you picked', on: true },
  { id: 'fields', title: 'Wrong entry shake', line: 'A wrong PIN or field shakes once and its message drops in', on: true },
  { id: 'toastswipe', title: 'Swipe messages away', line: 'Swipe a message aside to close it, or press and hold it to pause its timer', on: true },
  { id: 'names', title: 'Long names slide', line: 'A name cut short slides to show the rest when you point at it, or once as it comes into view on a phone', on: true },
  { id: 'tabview', title: 'Picked tab comes into view', line: 'A tab you pick that sits under the edge of its row glides into view, and the menu shows the page you are on', on: true },
  { id: 'foldview', title: 'Opened sections come into view', line: 'Opening a section near the bottom of the screen glides the page up to show it', on: true },
  { id: 'lift', title: 'Cards rise under the pointer', line: 'On a computer, a card that opens rises a little while the mouse rests on it', on: true },
  { id: 'barfill', title: 'Progress bars fill in', line: 'On Continue Watching, each bar grows to where they stopped the first time it comes into view', on: true },
] as const;

export type EffectId = typeof EFFECTS[number]['id'];
export type EffectChoices = Partial<Record<EffectId, boolean>>;

const DEFAULTS = Object.fromEntries(EFFECTS.map((e) => [e.id, e.on])) as Record<EffectId, boolean>;

/** A saved choice, or the default. */
export function effectChoice(saved: EffectChoices | undefined, id: EffectId): boolean {
  const v = saved?.[id];
  return typeof v === 'boolean' ? v : DEFAULTS[id];
}

/** The saved choices with one changed; only what differs from the default is kept. */
export function withEffect(saved: EffectChoices | undefined, id: EffectId, on: boolean): EffectChoices | undefined {
  const out: EffectChoices = { ...(saved || {}) };
  if (on === DEFAULTS[id]) delete out[id]; else out[id] = on;
  return Object.keys(out).length ? out : undefined;
}

/** How many effects differ from their default. A saved key that is no longer an effect doesn't count. */
export function effectsChanged(saved: EffectChoices | undefined): number {
  return EFFECTS.filter((e) => effectChoice(saved, e.id) !== DEFAULTS[e.id]).length;
}

function deviceReduces(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** Writes the choices onto <html> for the stylesheet and for fxOn. Returns the undo. */
export function applyEffects(saved: EffectChoices | undefined, motion: 'reduced' | 'full' | undefined): () => void {
  const root = document.documentElement;
  const write = () => {
    const still = motion === 'reduced' || (motion !== 'full' && deviceReduces());
    const off = EFFECTS.filter((e) => still || !effectChoice(saved, e.id)).map((e) => e.id);
    if (off.length) root.setAttribute('data-fx-off', off.join(' ')); else root.removeAttribute('data-fx-off');
  };
  write();
  const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  media?.addEventListener?.('change', write);
  return () => { media?.removeEventListener?.('change', write); root.removeAttribute('data-fx-off'); };
}

/** The one effect that also runs on a TV: a remote has no other way to read a long name. */
const ALSO_ON_TV: EffectId = 'names';

/** Is this effect on, here and now? Never on a TV, except Long names slide. */
export function fxOn(id: EffectId): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  if (root.hasAttribute('data-tv') && id !== ALSO_ON_TV) return false;
  const off = root.getAttribute('data-fx-off');
  if (off === null) return DEFAULTS[id] && !(root.dataset.motion !== 'full' && (root.dataset.motion === 'reduced' || deviceReduces()));
  return !off.split(' ').includes(id);
}

/** A tiny buzz, where the phone allows it and the switch is on. */
export function fxBuzz(ms = 10): void {
  if (!fxOn('vibrate')) return;
  try { navigator.vibrate?.(ms); } catch { /* not allowed here */ }
}

const canAnimate = (el: Element | null | undefined): el is HTMLElement => !!el && typeof (el as HTMLElement).animate === 'function';

function finished(a: Animation): Promise<void> {
  return new Promise((resolve) => { a.onfinish = () => resolve(); a.oncancel = () => resolve(); });
}

/**
 * A row leaving a list for good: 'away' slides it off to the side (it went
 * back where it came from), 'gone' tints it red (deleted). Either way it then
 * closes up so the rows under it rise instead of jumping. Resolves when the
 * row can be taken out; straight away when the effect is off.
 */
export async function fxLeaveRow(el: HTMLElement | null | undefined, how: 'away' | 'gone'): Promise<void> {
  if (!canAnimate(el) || !fxOn('remove')) return;
  const height = el.offsetHeight;
  const next = el.nextElementSibling as HTMLElement | null;
  const gap = next ? parseFloat(getComputedStyle(next).marginTop) || 0 : (el.previousElementSibling ? parseFloat(getComputedStyle(el).marginTop) || 0 : 0);
  const red = 'color-mix(in srgb, var(--color-error, #ef4444) 16%, transparent)';
  el.style.pointerEvents = 'none';
  await finished(el.animate(
    how === 'away' ? [{ transform: 'none', opacity: 1 }, { transform: 'translateX(40px)', opacity: 0 }] : [{ background: red, opacity: 1 }, { background: red, opacity: 0.35 }],
    { duration: 150, easing: 'ease-in', fill: 'forwards' },
  ));
  el.style.overflow = 'hidden';
  await finished(el.animate(
    [{ height: `${height}px`, opacity: how === 'away' ? 0 : 0.35 }, { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginBottom: `${-gap}px`, opacity: 0 }],
    { duration: 190, easing: 'ease-in', fill: 'forwards' },
  ));
}

/**
 * A row that is going for good closes up so the rows under it rise (Show what
 * a sync changed: a removed addon, after it has said "Removed"). Resolves when
 * the row can be taken out; straight away when the effect is off.
 */
export async function fxCollapseRow(el: HTMLElement | null | undefined): Promise<void> {
  if (!canAnimate(el) || !fxOn('diff')) return;
  const cs = getComputedStyle(el);
  el.style.overflow = 'hidden';
  el.style.pointerEvents = 'none';
  await finished(el.animate(
    [
      { height: `${el.offsetHeight}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom },
      { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px' },
    ],
    { duration: 300, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
  ));
}

// Progress bars fill in: the bars that have already filled this visit, by
// card, so scrolling away and back, a background refresh (even one that moves
// the bar) or coming back to the page leaves them be.
const filledBars = new Set<string>();
let fillRun = { at: 0, n: 0 };

/**
 * Effects and motion → Progress bars fill in: a Continue Watching bar grows
 * from nothing to where they stopped the first time it comes into view. Bars
 * that come into view together follow one another a little. Only the bar
 * moves (a transform); with the effect off, reduced motion or on a TV it is
 * simply there.
 */
export function useBarFill(ref: RefObject<HTMLElement | null>, key: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!canAnimate(el) || filledBars.has(key) || !fxOn('barfill') || typeof IntersectionObserver === 'undefined') return;
    el.style.transformOrigin = 'left center';
    el.style.transform = 'scaleX(0)';
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      filledBars.add(key);
      const now = performance.now();
      fillRun = now - fillRun.at < 80 ? { at: fillRun.at, n: fillRun.n + 1 } : { at: now, n: 0 };
      el.style.transform = '';
      el.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 900, delay: 120 + Math.min(fillRun.n, 3) * 90, easing: 'cubic-bezier(0.25, 0.8, 0.25, 1)', fill: 'backwards' });
    }, { threshold: 0.9 });
    io.observe(el);
    return () => { io.disconnect(); if (!filledBars.has(key)) el.style.transform = ''; };
  }, [ref, key]);
}

/**
 * A pop-up that opens from a pill grows out of its pointer and, when it
 * closes, a copy of it fades away a little faster. `origin` is where the
 * pointer touches the panel, as a CSS transform-origin.
 */
export function usePopEffect(ref: RefObject<HTMLElement | null>, shown: boolean, origin?: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!shown || !canAnimate(el) || !fxOn('popups')) return;
    if (origin) el.style.transformOrigin = origin;
    const opening = el.animate(
      [{ opacity: 0, transform: 'scale(0.94) translateY(-4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 130, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.15)' },
    );
    const born = performance.now();
    return () => {
      opening.cancel();
      // Too young to have been seen (a remount): nothing to fade.
      if (performance.now() - born < 180 || !fxOn('popups')) return;
      const ghost = el.cloneNode(true) as HTMLElement;
      ghost.removeAttribute('role');
      ghost.removeAttribute('aria-label');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.setAttribute('inert', '');
      ghost.style.pointerEvents = 'none';
      document.body.appendChild(ghost);
      const done = () => ghost.remove();
      const closing = ghost.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(0.97)' }], { duration: 90, easing: 'ease-in', fill: 'forwards' });
      closing.onfinish = done;
      closing.oncancel = done;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening; the origin is read as it opens
  }, [shown]);
}

type Spot = { left: number; top: number; width: number; height: number };
// Longer lists are left alone: measuring every row on each change would cost more than the glide is worth.
const MAX_LIST = 150;
// Only what is on (or near) the screen is animated; a card far off screen would only cost.
const NEAR = 160;
const MAX_SHRINK = 24;

// What the person just did, noted by watchMotion: a change that follows a
// press or a key is probably theirs (so a card that arrives out of sight is
// worth a jump), and a list that follows a drag has already moved by itself.
let lastGesture = 0;
let dragUntil = 0;
let keyDrag = false;
let tabSlideUntil = 0;
// What the last press or key landed on, so a section can tell it was opened by its own name.
let lastTarget: Element | null = null;
// When a page's search box last changed: a list section that appears right after is a search widening, not a first load.
let searchAt = 0;
const isDragging = () => keyDrag || performance.now() < dragUntil || !!document.querySelector('[aria-pressed="true"][aria-roledescription="sortable"]');

/** A card that has just left, shrunk away from a holder that stands where it stood and dresses it as the grid did. */
function shrinkAway(box: HTMLElement, boxRect: DOMRect, gone: HTMLElement, was: Spot): void {
  const holder = document.createElement('div');
  holder.className = box.className;
  for (const a of Array.from(box.attributes)) if (a.name.startsWith('data-')) holder.setAttribute(a.name, a.value);
  holder.setAttribute('aria-hidden', 'true');
  holder.setAttribute('inert', '');
  holder.style.cssText = `position:fixed;left:${boxRect.left + was.left}px;top:${boxRect.top + was.top}px;width:${was.width}px;height:${was.height}px;display:block;margin:0;padding:0;border:0;background:none;overflow:visible;pointer-events:none;z-index:40;`;
  gone.style.transform = '';
  holder.appendChild(gone);
  document.body.appendChild(holder);
  const done = () => holder.remove();
  const leaving = holder.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(0.92)' }], { duration: 170, easing: 'ease-in', fill: 'forwards' });
  leaving.onfinish = done;
  leaving.oncancel = done;
}

/** How much of the top of the page its own bars cover (the top bar, a stuck toolbar). */
function topInset(): number {
  let b = 0;
  for (const e of Array.from(document.querySelectorAll<HTMLElement>('[data-nebula-topbar], .page-toolbar-stick'))) {
    const r = e.getBoundingClientRect();
    if (r.top > 24 || r.height < 20) continue;
    const pos = getComputedStyle(e).position;
    if (pos === 'fixed' || pos === 'sticky') b = Math.max(b, r.bottom);
  }
  return b;
}

/** Waits for a smooth scroll to come to rest (or a second, whichever is first). */
function scrollSettled(): Promise<void> {
  return new Promise((resolve) => {
    const began = performance.now();
    let last = window.scrollY;
    let still = 0;
    const look = () => {
      still = Math.abs(window.scrollY - last) < 0.5 ? still + 1 : 0;
      last = window.scrollY;
      if (still >= 4 || performance.now() - began > 1200) resolve(); else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

/**
 * Jump to what you added: a card that landed out of sight is glided to, then
 * rung with the ring that marks a new card. Resolves true when it jumped (the
 * ring is played here, where it can be seen), false when it was in sight
 * already and nothing moved.
 */
async function glideToArrival(el: HTMLElement): Promise<boolean> {
  const away = () => { const r = el.getBoundingClientRect(); return needsJump(r.top, r.bottom, window.innerHeight, topInset()); };
  if (!away()) return false;
  // The page can put the scroll back while it glides (a layout measure that
  // restores where the page was, right after a list changes near the top), so
  // it tries again, and the last try goes straight there.
  for (let i = 0; i < 3 && el.isConnected && away(); i++) {
    const r = el.getBoundingClientRect();
    const want = Math.max(topInset() + 16, (window.innerHeight - r.height) / 2);
    window.scrollTo({ top: Math.max(0, window.scrollY + r.top - want), behavior: i < 2 ? 'smooth' : 'auto' });
    await scrollSettled();
  }
  // The ring is for a card that can be seen.
  if (!el.isConnected || away()) return true;
  el.setAttribute('data-fx-found', '');
  window.setTimeout(() => el.removeAttribute('data-fx-found'), 1700);
  return true;
}

/**
 * A grid or list of v2 cards: when one or a few leave, they shrink away and
 * the rest glide over to close the gap; when one arrives among others (an
 * Undo, a new one), the rest make room and a ring marks it for a moment.
 * Anything bigger - a search, a filter, a sort - is the Lists rearrange
 * effect: the cards that stay glide to their new places, the ones that go
 * shrink away and the ones that come scale in. A drag, the first load and
 * lists of more than MAX_LIST cards are left alone. A card that arrives out of
 * sight right after something was pressed is glided to (Jump to what you added).
 */
export function useListEffect(ref: RefObject<HTMLElement | null>, every = false, kind: 'list' | 'playing' = 'list') {
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof MutationObserver === 'undefined') return;
    // `every`: a Classic list, where each child is an item and a removed one
    // has already faded out by itself.
    const isItem = (c: Node): c is HTMLElement => c instanceof HTMLElement && (every || c.hasAttribute('data-v2-item'));
    const items = () => (box.children.length > MAX_LIST ? [] : Array.from(box.children).filter(isItem));
    let spots = new Map<Element, Spot>();
    // Glides still running: measured from where the cards are, not where they seem to be.
    const gliding = new Set<Animation>();
    const glide = (el: HTMLElement, frames: Keyframe[], opts: KeyframeAnimationOptions) => {
      const a = el.animate(frames, opts);
      gliding.add(a);
      a.onfinish = () => gliding.delete(a);
      a.oncancel = () => gliding.delete(a);
    };
    const snap = () => {
      const b = box.getBoundingClientRect();
      spots = new Map(items().map((el) => { const r = el.getBoundingClientRect(); return [el, { left: r.left - b.left, top: r.top - b.top, width: r.width, height: r.height }]; }));
    };
    snap();

    // A section that comes back as a search is cleared or widened (a group
    // that had no match) is drawn afresh, so it has no "before" to glide
    // from: its cards scale in, as the ones returning to a section that
    // stayed do. A page that has just opened is left alone.
    if (!every && kind === 'list' && fxOn('moves') && isRecent(performance.now(), searchAt, 1200)) {
      let n = 0;
      for (const el of spots.keys()) {
        const r = el.getBoundingClientRect();
        if (!canAnimate(el) || r.top + r.height < -NEAR || r.top > window.innerHeight + NEAR) continue;
        glide(el as HTMLElement, [{ opacity: 0, transform: 'scale(0.92)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', delay: 140 + Math.min(n++, 8) * 40, fill: 'backwards' });
      }
    }

    const onChange = (records: MutationRecord[]) => {
      const before = spots;
      const added = new Set<HTMLElement>();
      const removed = new Set<HTMLElement>();
      for (const rec of records) {
        if (rec.target !== box) continue;
        rec.addedNodes.forEach((n) => { if (isItem(n)) added.add(n); });
        rec.removedNodes.forEach((n) => { if (isItem(n)) removed.add(n); });
      }
      if (gliding.size) { for (const a of Array.from(gliding)) a.cancel(); gliding.clear(); }
      snap();
      if (!added.size && !removed.size) return;
      // A card taken out and put back is a move (a sort, a drop), not a removal.
      const moved = [...removed].some((n) => n.isConnected) || [...added].some((n) => before.has(n));
      // `playing`: the Now Playing banners, where the first one to arrive drops in as well.
      const playing = kind === 'playing';
      const change = listChange({ before: before.size, after: spots.size, added: added.size, removed: removed.size, moved, playing, dragging: isDragging() });
      if (change === 'none') return;

      const b = box.getBoundingClientRect();
      const seen = (top: number, height: number) => top + height > -NEAR && top < window.innerHeight + NEAR;

      if (change === 'big') {
        // A search, a filter or a sort. Not on a Now Playing strip, not while a tab slides the whole list, not off the screen.
        if (playing || !fxOn('moves') || performance.now() < tabSlideUntil) return;
        let shrinking = 0;
        for (const gone of removed) {
          const was = before.get(gone);
          if (!was || every || gone.isConnected || shrinking >= MAX_SHRINK || !seen(b.top + was.top, was.height)) continue;
          shrinkAway(box, b, gone, was);
          shrinking++;
        }
        for (const [el, now] of spots) {
          const was = before.get(el);
          if (!was || !canAnimate(el)) continue;
          const dx = was.left - now.left;
          const dy = was.top - now.top;
          if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
          if (!seen(b.top + now.top, now.height) && !seen(b.top + was.top, was.height)) continue;
          glide(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 360, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', delay: shrinking ? 140 : 0, fill: 'backwards' });
        }
        let n = 0;
        for (const el of added) {
          const now = spots.get(el);
          if (!now || before.has(el) || !canAnimate(el) || !seen(b.top + now.top, now.height)) continue;
          glide(el, [{ opacity: 0, transform: 'scale(0.92)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', delay: 140 + Math.min(n++, 8) * 40, fill: 'backwards' });
        }
        return;
      }

      // One card arrived among others, out of sight, right after a press: glide to it, and ring it there.
      let jumped: HTMLElement | null = null;
      if (!playing && added.size === 1 && !removed.size && fxOn('arrival') && isRecent(performance.now(), lastGesture) && document.visibilityState === 'visible') {
        const one = [...added][0];
        const r = one.getBoundingClientRect();
        if (needsJump(r.top, r.bottom, window.innerHeight, topInset())) { jumped = one; void glideToArrival(one); }
      }
      if (!fxOn(playing ? 'nowplaying' : 'remove')) return;

      for (const gone of removed) {
        const was = before.get(gone);
        if (!was || every) continue;
        shrinkAway(box, b, gone, was);
      }
      for (const [el, now] of spots) {
        const was = before.get(el);
        if (!was || !canAnimate(el)) continue;
        const dx = was.left - now.left;
        const dy = was.top - now.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
        glide(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', delay: removed.size && !every ? 110 : 0, fill: 'backwards' });
      }
      for (const el of added) {
        if (!canAnimate(el)) continue;
        if (playing) {
          el.animate([{ opacity: 0, transform: 'translateY(-18px) scale(0.94)' }, { opacity: 1, offset: 0.3 }, { opacity: 1, transform: 'none' }], { duration: 340, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.1)' });
          continue;
        }
        el.animate([{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1.2)' });
        // Out of sight, it is rung where it can be seen instead (once the page has glided to it).
        if (el === jumped) continue;
        el.setAttribute('data-fx-back', '');
        window.setTimeout(() => el.removeAttribute('data-fx-back'), 1500);
      }
    };

    const watch = new MutationObserver(onChange);
    watch.observe(box, { childList: true });
    // A resize or a card changing height moves cards without adding or removing any.
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(snap) : null;
    resize?.observe(box);
    return () => { watch.disconnect(); resize?.disconnect(); gliding.forEach((a) => a.cancel()); };
  }, [ref, every, kind]);
}

/**
 * The several-way switches (.menu-seg): the highlight slides to the choice
 * just picked. It is drawn only while it slides - before and after, the
 * chosen button carries its own highlight - so nothing can be left out of
 * place by a resize or a value changed from elsewhere.
 */
/**
 * On/off switches and marks (data-fx-tgl, data-fx-mark): once one has been
 * pressed it carries data-fx-touched, and the stylesheet moves it from then
 * on. Without that, every switch and mark already on would move when its
 * page opened.
 */
export function watchTouches(): () => void {
  const onClick = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest?.('[data-fx-tgl], [data-fx-mark]');
    if (el) el.setAttribute('data-fx-touched', '');
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

/** How long a card is held before its menu opens: the same half second as useLongPress and the cards with their own hold. */
const HOLD_MS = 500;
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Effects → Press-and-hold ring: on a touch screen, a small ring fills around
 * the finger while a card that opens a menu on a hold ([data-hold]) is held,
 * full at the moment the menu opens. Lifting the finger or moving it (a
 * scroll) before then takes the ring away, as the hold itself is dropped. It
 * shows a moment in, so a tap or the start of a scroll draws nothing.
 */
export function watchHoldRing(): () => void {
  if (typeof document === 'undefined') return () => {};
  const C = 2 * Math.PI * 26;
  let ring: SVGSVGElement | null = null;
  let from: { x: number; y: number } | null = null;
  let showTimer = 0;
  let fullTimer = 0;
  const drop = (full: boolean) => {
    window.clearTimeout(showTimer);
    window.clearTimeout(fullTimer);
    from = null;
    const r = ring;
    ring = null;
    if (!r) return;
    const a = r.animate(full ? [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(1.3)', opacity: 0 }] : [{ opacity: 1 }, { opacity: 0 }], { duration: full ? 160 : 120, easing: 'ease-out', fill: 'forwards' });
    a.onfinish = () => r.remove();
    a.oncancel = () => r.remove();
  };
  const onStart = (e: TouchEvent) => {
    drop(false);
    if (e.touches.length !== 1 || !fxOn('holdring')) return;
    const held = (e.target as Element | null)?.closest?.('[data-hold]');
    if (!held) return;
    // A card with a shorter hold says how long (data-hold="450").
    const holdMs = Number(held.getAttribute('data-hold')) || HOLD_MS;
    const t = e.touches[0];
    const at = { x: t.clientX, y: t.clientY };
    from = at;
    const t0 = performance.now();
    showTimer = window.setTimeout(() => {
      if (from !== at) return;
      const left = Math.max(0, holdMs - (performance.now() - t0));
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'fx-hold-ring');
      svg.setAttribute('viewBox', '0 0 64 64');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.left = `${at.x}px`;
      svg.style.top = `${at.y}px`;
      svg.innerHTML = `<circle class="track" cx="32" cy="32" r="26"/><circle class="fill" cx="32" cy="32" r="26" stroke-dasharray="${C}" stroke-dashoffset="${(C * left) / holdMs}"/>`;
      document.body.append(svg);
      svg.querySelector('.fill')?.animate([{ strokeDashoffset: String((C * left) / holdMs) }, { strokeDashoffset: '0' }], { duration: left, easing: 'linear', fill: 'forwards' });
      ring = svg;
    }, 120);
    fullTimer = window.setTimeout(() => { if (from === at) drop(true); }, holdMs);
  };
  const onMove = (e: TouchEvent) => {
    if (!from) return;
    const t = e.touches[0];
    if (!t || Math.abs(t.clientX - from.x) > 10 || Math.abs(t.clientY - from.y) > 10) drop(false);
  };
  const onEnd = () => { if (from || ring) drop(false); };
  document.addEventListener('touchstart', onStart, { capture: true, passive: true });
  document.addEventListener('touchmove', onMove, { capture: true, passive: true });
  document.addEventListener('touchend', onEnd, true);
  document.addEventListener('touchcancel', onEnd, true);
  return () => {
    drop(false);
    document.removeEventListener('touchstart', onStart, true);
    document.removeEventListener('touchmove', onMove, true);
    document.removeEventListener('touchend', onEnd, true);
    document.removeEventListener('touchcancel', onEnd, true);
  };
}

/**
 * Drag and drop: whatever is picked up lifts a little, and settles as it
 * lands. Every draggable thing here is dnd-kit's, which marks the grip (or
 * the thing itself) aria-pressed while it is held; the thing being moved is
 * that element or the nearest one above it that is being moved along.
 */
export function watchDrags(): () => void {
  if (typeof MutationObserver === 'undefined') return () => {};
  let held: HTMLElement | null = null;
  let frame = 0;
  const moved = (from: Element): HTMLElement | null => {
    for (let el: Element | null = from; el && el !== document.body; el = el.parentElement) {
      if (el instanceof HTMLElement && el.style.transform.includes('translate3d')) return el;
    }
    return null;
  };
  const drop = () => {
    cancelAnimationFrame(frame);
    const el = held;
    held = null;
    if (!el) return;
    el.setAttribute('data-fx-drag', 'settle');
    window.setTimeout(() => { if (el.getAttribute('data-fx-drag') === 'settle') el.removeAttribute('data-fx-drag'); }, 360);
  };
  const watch = new MutationObserver((records) => {
    for (const rec of records) {
      const grip = rec.target as Element;
      if (grip.getAttribute('aria-roledescription') !== 'sortable') continue;
      if (grip.getAttribute('aria-pressed') === 'true') {
        if (!fxOn('drag')) continue;
        // It is only moved along once the pointer has travelled: look for a moment.
        let tries = 0;
        const look = () => {
          if (grip.getAttribute('aria-pressed') !== 'true') return;
          const el = moved(grip);
          if (el) { held = el; el.setAttribute('data-fx-drag', 'held'); return; }
          if (++tries < 40) frame = requestAnimationFrame(look);
        };
        cancelAnimationFrame(frame);
        look();
      } else if (held) drop();
    }
  });
  watch.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  return () => { watch.disconnect(); cancelAnimationFrame(frame); };
}

export function watchSwitches(): () => void {
  const timers = new WeakMap<HTMLElement, number>();
  const onClick = (e: MouseEvent) => {
    const seg = (e.target as HTMLElement | null)?.closest?.('.menu-seg') as HTMLElement | null;
    if (!seg || !fxOn('switches')) return;
    const from = seg.querySelector<HTMLElement>(':scope > button.on');
    if (!from) return;
    const start = { x: from.offsetLeft, w: from.offsetWidth };
    // After the page has redrawn with the new choice.
    requestAnimationFrame(() => {
      const to = seg.querySelector<HTMLElement>(':scope > button.on');
      if (!to || !seg.isConnected || (to.offsetLeft === start.x && to.offsetWidth === start.w)) return;
      seg.style.setProperty('--seg-x', `${start.x}px`);
      seg.style.setProperty('--seg-w', `${start.w}px`);
      seg.removeAttribute('data-fx-slide');
      seg.setAttribute('data-fx-thumb', '');
      void seg.offsetWidth;
      seg.setAttribute('data-fx-slide', '');
      seg.style.setProperty('--seg-x', `${to.offsetLeft}px`);
      seg.style.setProperty('--seg-w', `${to.offsetWidth}px`);
      window.clearTimeout(timers.get(seg));
      timers.set(seg, window.setTimeout(() => { seg.removeAttribute('data-fx-thumb'); seg.removeAttribute('data-fx-slide'); }, 200));
        });
  };
  // Capture: read where the highlight is before the page moves it.
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

// ---------------------------------------------------------------------------
// Newer effects: what the person just did, tabs, long names, themes, fields.
// ---------------------------------------------------------------------------

// Where the last press landed, so a theme can spread from the swatch picked.
let lastPoint: { x: number; y: number; at: number } | null = null;

/** The keys that pick up and drop a card on a sortable grip. */
const DRAG_KEYS = new Set([' ', 'Enter']);

/**
 * The tab row's list slides in from the side of the tab just picked. The tab
 * is read before the page redraws; the list is the next block below the row
 * (or the one marked data-tab-panel), found once the page has redrawn.
 */
function slideTabList(tab: HTMLElement): void {
  const row = tab.closest('[role="tablist"]');
  if (!row || !fxOn('tabslide')) return;
  const tabs = Array.from(row.querySelectorAll<HTMLElement>('[role="tab"]'));
  const from = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
  const dir = slideDirection(from, tabs.indexOf(tab));
  if (!dir) return;
  // The list moves as a whole; the cards in it need not also glide into their places.
  tabSlideUntil = performance.now() + 500;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!row.isConnected) return;
    const panel = findTabPanel(row);
    if (!panel || typeof panel.animate !== 'function') return;
    const host = panel.parentElement;
    const clip = host?.style.overflowX ?? '';
    if (host) host.style.overflowX = 'clip';
    const a = panel.animate([{ transform: `translateX(${dir * 28}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    const restore = () => { if (host) host.style.overflowX = clip; };
    a.onfinish = restore;
    a.oncancel = restore;
  }));
}

/** The list a row of tabs changes: the marked panel after it, or else the next block of any size below it. */
function findTabPanel(row: Element): HTMLElement | null {
  const marked = Array.from(document.querySelectorAll<HTMLElement>('[data-tab-panel]')).find((p) => row.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (marked) return marked;
  let node: Element | null = row;
  for (let up = 0; node && up < 4; up++, node = node.parentElement) {
    let next = node.nextElementSibling as HTMLElement | null;
    while (next) {
      const r = next.getBoundingClientRect();
      const pos = getComputedStyle(next).position;
      if (r.height > 40 && pos !== 'fixed' && pos !== 'absolute' && !next.hasAttribute('hidden')) return next;
      next = next.nextElementSibling as HTMLElement | null;
    }
  }
  return null;
}

// Long names: a name cut short with "…" slides to show the rest. Marked with
// the class fx-name (the element that holds the text and is cut short).
const sliding = new WeakMap<HTMLElement, { anim: Animation; hold?: number }>();

function slideNameOut(el: HTMLElement, once: boolean): void {
  if (!canAnimate(el) || !fxOn('names')) return;
  const live = sliding.get(el);
  if (live) {
    window.clearTimeout(live.hold);
    live.anim.playbackRate = 1;
    live.anim.play();
    return;
  }
  const how = nameSlide(el.scrollWidth, el.clientWidth);
  if (!how) return;
  const was = el.style.textOverflow;
  el.style.textOverflow = 'clip';
  const anim = el.animate([{ textIndent: '0px' }, { textIndent: `${-how.distance}px` }], { duration: how.ms, easing: 'cubic-bezier(0.45, 0, 0.25, 1)', fill: 'both' });
  const entry: { anim: Animation; hold?: number } = { anim };
  sliding.set(el, entry);
  const end = () => { anim.cancel(); el.style.textOverflow = was; sliding.delete(el); };
  anim.onfinish = () => {
    if (anim.playbackRate < 0) { end(); return; }
    // Once, as it came into view: it waits a moment at the end, then slides back.
    if (once) entry.hold = window.setTimeout(() => { anim.playbackRate = -1; anim.play(); }, 1100);
  };
  anim.oncancel = () => { el.style.textOverflow = was; sliding.delete(el); };
}

function slideNameBack(el: HTMLElement): void {
  const live = sliding.get(el);
  if (!live) return;
  window.clearTimeout(live.hold);
  live.anim.playbackRate = -1;
  live.anim.play();
}

const NAME_HOST = '.v2-card, .v2-row, .ss-card, [data-profile-tile], [data-fx-names]';
const namesIn = (host: Element): HTMLElement[] => (host.matches('.fx-name') ? [host as HTMLElement] : Array.from(host.querySelectorAll<HTMLElement>('.fx-name')).slice(0, 6));

/**
 * What the newer effects need to watch for, all in one place:
 *  - presses, keys and drags, so a list change can tell a person's doing from a background refresh, and a drop from a search;
 *  - tabs, which slide the list in from the side of the tab picked;
 *  - long names: a computer slides one when the pointer is over it, a phone slides each once as it comes into view, and a TV when the remote's focus lands on it.
 */
export function watchMotion(): () => void {
  if (typeof document === 'undefined') return () => {};
  const offs: Array<() => void> = [];
  const on = <K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void, capture = true) => {
    document.addEventListener(type, fn as EventListener, { capture, passive: true });
    offs.push(() => document.removeEventListener(type, fn as EventListener, capture));
  };

  // Presses, keys and drags.
  let down: { x: number; y: number; moved: boolean } | null = null;
  // A page's search box (typing, its ×, Esc): see searchAt.
  on('input', (e) => { if ((e.target as Element | null)?.closest?.('[data-fx-search]')) searchAt = performance.now(); });
  on('pointerdown', (e) => {
    lastGesture = performance.now();
    lastTarget = e.target as Element | null;
    lastPoint = { x: e.clientX, y: e.clientY, at: lastGesture };
    down = { x: e.clientX, y: e.clientY, moved: false };
  });
  on('pointermove', (e) => {
    if (!down || down.moved || (e.buttons === 0 && e.pointerType === 'mouse')) return;
    if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 8) { down.moved = true; dragUntil = performance.now() + 30000; }
  });
  const released = () => {
    if (down?.moved) dragUntil = performance.now() + 900;
    down = null;
  };
  on('pointerup', released);
  on('pointercancel', released);
  on('click', (e) => { lastGesture = performance.now(); lastTarget = e.target as Element | null; });
  on('keydown', (e) => {
    lastGesture = performance.now();
    lastTarget = e.target as Element | null;
    if (!(e.target as Element | null)?.closest?.('[aria-roledescription="sortable"]')) return;
    // A keyboard drag: the first Space or Enter picks up, the next one drops; Escape lets go.
    if (DRAG_KEYS.has(e.key)) { keyDrag = !keyDrag; if (!keyDrag) dragUntil = performance.now() + 900; }
    else if (e.key === 'Escape') { keyDrag = false; dragUntil = performance.now() + 900; }
  });

  // Tabs.
  on('click', (e) => {
    const tab = (e.target as Element | null)?.closest?.('[role="tab"]');
    if (tab instanceof HTMLElement) { slideTabList(tab); fxTabIntoView(tab); }
  });

  // Long names: a computer's pointer.
  let hovered: Element | null = null;
  on('pointerover', (e) => {
    if (e.pointerType !== 'mouse' || !fxOn('names')) return;
    const host = (e.target as Element | null)?.closest?.(`${NAME_HOST}, .fx-name`);
    if (!host || host === hovered) return;
    if (hovered) namesIn(hovered).forEach(slideNameBack);
    hovered = host;
    namesIn(host).forEach((n) => slideNameOut(n, false));
  });
  on('pointerout', (e) => {
    if (e.pointerType !== 'mouse' || !hovered) return;
    const to = e.relatedTarget as Node | null;
    if (to && hovered.contains(to)) return;
    namesIn(hovered).forEach(slideNameBack);
    hovered = null;
  });
  // A remote: where its focus lands. (A keyboard on a computer gets the same.)
  const focused = (e: FocusEvent, out: boolean) => {
    const t = e.target as Element | null;
    if (!t?.closest) return;
    const host = t.closest(NAME_HOST) ?? t;
    if (out) namesIn(host).forEach(slideNameBack);
    else if (fxOn('names') && (document.documentElement.hasAttribute('data-tv') || t.matches(':focus-visible'))) namesIn(host).forEach((n) => slideNameOut(n, false));
  };
  on('focusin', (e) => focused(e, false));
  on('focusout', (e) => focused(e, true));

  // A phone: once, as each name comes into view.
  const touch = window.matchMedia?.('(hover: none)').matches && typeof IntersectionObserver !== 'undefined' && !document.documentElement.hasAttribute('data-tv');
  if (touch) {
    const watched = new WeakSet<Element>();
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        io.unobserve(en.target);
        // A moment after it arrives, so the page has settled first.
        window.setTimeout(() => { if (en.target.isConnected) slideNameOut(en.target as HTMLElement, true); }, 450);
      }
    }, { threshold: 0.9 });
    let timer = 0;
    const scan = () => {
      timer = 0;
      if (!fxOn('names') || document.documentElement.hasAttribute('data-tv')) return;
      document.querySelectorAll('.fx-name').forEach((n) => { if (!watched.has(n)) { watched.add(n); io.observe(n); } });
    };
    const later = () => { if (!timer) timer = window.setTimeout(scan, 250); };
    const mo = new MutationObserver(later);
    mo.observe(document.body, { childList: true, subtree: true });
    later();
    offs.push(() => { mo.disconnect(); io.disconnect(); window.clearTimeout(timer); });
  }
  return () => offs.forEach((f) => f());
}

/**
 * A new theme spreads over the page in a circle from the swatch that was
 * picked (the View Transitions API). Runs `apply` either way: at once where
 * the effect is off, nothing was pressed, or the browser cannot do it.
 */
export function fxThemeSpread(apply: () => void): void {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
  const root = document.documentElement;
  // Only for a pick just made by hand, not a theme switched by something else.
  if (!fxOn('theme') || typeof doc.startViewTransition !== 'function' || root.classList.contains('fx-spread') || !isRecent(performance.now(), lastGesture, 1500)) { apply(); return; }
  let x: number;
  let y: number;
  if (lastPoint && isRecent(performance.now(), lastPoint.at, 1500)) { x = lastPoint.x; y = lastPoint.y; } else {
    // A key: the swatch that has the focus.
    const r = document.activeElement?.getBoundingClientRect();
    if (!r || !r.width) { apply(); return; }
    x = r.left + r.width / 2;
    y = r.top + r.height / 2;
  }
  root.style.setProperty('--fx-x', `${x}px`);
  root.style.setProperty('--fx-y', `${y}px`);
  root.style.setProperty('--fx-r', `${Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))}px`);
  root.classList.add('fx-spread');
  const clear = () => root.classList.remove('fx-spread');
  try {
    // Applying a theme sets <html>'s classes afresh: the spread's class goes back on, or only the browser's fade would run.
    doc.startViewTransition(() => { apply(); root.classList.add('fx-spread'); }).finished.then(clear, clear);
  } catch {
    clear();
    apply();
  }
}

/**
 * A wrong entry: the field shakes once and gets a red edge for a moment, and
 * its message drops in under it. Nothing happens where the effect is off.
 */
export function fxWrong(field: HTMLElement | null | undefined, message?: HTMLElement | null): void {
  if (!fxOn('fields')) return;
  if (canAnimate(field)) {
    field.animate(
      [{ transform: 'none' }, { transform: 'translateX(-6px)', offset: 0.2 }, { transform: 'translateX(5px)', offset: 0.45 }, { transform: 'translateX(-3px)', offset: 0.7 }, { transform: 'translateX(1px)', offset: 0.9 }, { transform: 'none' }],
      { duration: 380, easing: 'ease-in-out' },
    );
    field.setAttribute('data-fx-bad', '');
    window.setTimeout(() => field.removeAttribute('data-fx-bad'), 1800);
  }
  if (canAnimate(message)) {
    message.animate([{ transform: 'translateY(-5px)', clipPath: 'inset(0 0 100% 0)' }, { transform: 'none', clipPath: 'inset(0 0 0 0)' }], { duration: 220, easing: 'ease-out' });
  }
}

/**
 * The field and its message, for fxWrong: whenever `key` becomes something
 * new and not empty (the message, or the message with a count when the same
 * one comes twice), the field shakes. `onMount`: for a message that is only
 * drawn once something went wrong, so being drawn is the news.
 */
export function useWrongEntry(key: string | null | undefined | false, field: RefObject<HTMLElement | null>, message: RefObject<HTMLElement | null>, onMount = false) {
  const last = useRef<string | null | undefined | false>(onMount ? undefined : key);
  useEffect(() => {
    if (key && key !== last.current) fxWrong(field.current, message.current);
    last.current = key;
  }, [key, field, message]);
}

// ---------------------------------------------------------------------------
// Coming into view (a picked tab, an opened section), and the helpers under
// Pages and cards that are done by watching the page rather than by a
// component (tap anywhere on a setting).
// ---------------------------------------------------------------------------

/** Writes the helpers switched off onto <html>. Returns the undo. */
export function applyHelpers(saved: HelperChoices | undefined): () => void {
  const root = document.documentElement;
  const off = HELPERS.filter((h) => !helperChoice(saved, h.id)).map((h) => h.id);
  if (off.length) root.setAttribute('data-help-off', off.join(' ')); else root.removeAttribute('data-help-off');
  return () => root.removeAttribute('data-help-off');
}

/** Is this helper on, here and now? Never on a TV. */
export function helperOn(id: HelperId): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  if (root.hasAttribute('data-tv')) return false;
  return !(root.getAttribute('data-help-off') ?? '').split(' ').includes(id);
}

/** Asked for less motion: in Settings, or by the device when Settings leaves it to the device. */
export function stillPlease(): boolean {
  const m = document.documentElement.dataset.motion;
  return m === 'reduced' || (m !== 'full' && deviceReduces());
}

/**
 * Pages and cards → Go to the field that needs fixing: something that can't be
 * saved brings the field it needs into view, scrolling the box it sits in (a
 * window's own body, never the page behind the window), and puts the cursor in
 * it. Unlike the other helpers, on a TV too, where the remote lands on it.
 * Asked for less motion, it jumps instead of gliding. False when it is off or
 * there is no field, so the caller keeps its message where it always was.
 */
export function goToField(field: Element | null | undefined): boolean {
  if (!(field instanceof HTMLElement) || typeof document === 'undefined') return false;
  if ((document.documentElement.getAttribute('data-help-off') ?? '').split(' ').includes('firstfield')) return false;
  const behavior: ScrollBehavior = stillPlease() ? 'auto' : 'smooth';
  let box: HTMLElement | null = field.parentElement;
  while (box && box !== document.body) {
    const { overflowY } = getComputedStyle(box);
    if ((overflowY === 'auto' || overflowY === 'scroll') && box.scrollHeight > box.clientHeight + 1) break;
    box = box.parentElement;
  }
  const f = field.getBoundingClientRect();
  if (box && box !== document.body) {
    const b = box.getBoundingClientRect();
    // Already in full view: it stays put.
    if (f.top < b.top + 12 || f.bottom > b.bottom - 12) {
      box.scrollTo({ top: Math.max(0, box.scrollTop + (f.top - b.top) - (b.height - f.height) / 2), behavior });
    }
  } else if (!field.closest('[role="dialog"], [aria-modal="true"]')) {
    // A page: clear of the bars across the top.
    if (f.top < 96 || f.bottom > window.innerHeight - 12) {
      window.scrollTo({ top: Math.max(0, window.scrollY + f.top - (window.innerHeight - f.height) / 2), behavior });
    }
  }
  field.focus({ preventScroll: true });
  return true;
}

/** Scrolls a sideways row (no further than the row itself) so the whole of one tab shows. */
function showInRow(row: HTMLElement, tab: HTMLElement): void {
  if (!row.isConnected || !tab.isConnected || row.scrollWidth <= row.clientWidth + 2) return;
  const r = row.getBoundingClientRect();
  const b = tab.getBoundingClientRect();
  // Clear of the row's own edge arrows, when it has them.
  const pad = row.parentElement?.querySelector(':scope > button[aria-label="Scroll left"]') ? 30 : 12;
  const left = fitScrollLeft({ left: r.left, right: r.right }, row.scrollLeft, { left: b.left, right: b.right }, pad);
  if (Math.abs(left - row.scrollLeft) < 1) return;
  row.scrollTo({ left, behavior: 'smooth' });
}

/**
 * Effects → Picked tab comes into view: a tab picked in a sideways row that
 * sits half under the edge glides until the whole of it shows. Read once the
 * page has redrawn with the new choice.
 */
export function fxTabIntoView(tab: HTMLElement): void {
  if (!fxOn('tabview')) return;
  const row = tab.closest<HTMLElement>('.scroll-row');
  if (!row) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const now = tab.isConnected ? tab : row.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (now) showInRow(row, now);
  }));
}

/** The same, for the top menu: when a page opens, its row slides to the link for the page you are on. */
export function fxMenuIntoView(): void {
  if (!fxOn('tabview')) return;
  requestAnimationFrame(() => {
    for (const row of Array.from(document.querySelectorAll<HTMLElement>('.nebula-nav-row'))) {
      const here = row.querySelector<HTMLElement>('[aria-current="page"]');
      if (here) showInRow(row, here);
    }
  });
}

/**
 * Effects → Opened sections come into view: a section the person has just
 * opened (by pressing its name or arrow) that ends under the bottom of the
 * screen glides the page up, only as far as shows it - keeping its name on
 * screen. A section opened by something else (a search that jumped to a
 * setting) is left to whatever scrolled there. Call once it has finished
 * opening.
 */
export function fxRevealOpened(el: HTMLElement): void {
  if (!fxOn('foldview') || document.visibilityState !== 'visible' || !el.isConnected) return;
  const head = (el.previousElementSibling as HTMLElement | null) ?? el.parentElement;
  if (!head || !lastTarget || !head.contains(lastTarget) || !isRecent(performance.now(), lastGesture, 2500)) return;
  const h = head.getBoundingClientRect();
  const b = el.getBoundingClientRect();
  const by = foldScroll({ headTop: h.top, bodyBottom: b.bottom, viewHeight: window.innerHeight, inset: topInset() });
  if (by > 0) window.scrollBy({ top: by, behavior: 'smooth' });
}

const ROW_SWITCH = '[role="switch"], [data-fx-tgl]';
// What already does something when pressed: a press on it is its own.
const ROW_OWN = 'a, button, input, select, textarea, label, summary, [role="switch"], [role="button"], [role="tab"], [role="radio"], [contenteditable="true"], [data-fx-tgl]';

/** The row of a setting that has exactly one switch, and that switch. Only in Settings. */
function switchRowOf(target: Element | null): { row: HTMLElement; sw: HTMLElement } | null {
  if (!target?.closest || !helperOn('rowtap')) return null;
  const row = target.closest<HTMLElement>('[data-setting], [data-fx-row]');
  if (!row || !row.closest('[data-settings-pane], [data-fold-body]')) return null;
  const found = Array.from(new Set(row.querySelectorAll<HTMLElement>(ROW_SWITCH)));
  if (found.length !== 1 || row.querySelector('input, select, textarea')) return null;
  const sw = found[0];
  if (sw.hasAttribute('disabled') || sw.getAttribute('aria-disabled') === 'true') return null;
  return { row, sw };
}

/**
 * Helpers → Tap anywhere on a setting: in Settings, a press on a setting's
 * name or its line flips its switch; on a computer the row lights under the
 * mouse. Only rows with a single switch; anything else in the row (a button,
 * a field, a link) keeps its own press, and so does picking text.
 */
export function watchRowTaps(): () => void {
  if (typeof document === 'undefined') return () => {};
  let lit: HTMLElement | null = null;
  const unlight = () => { lit?.removeAttribute('data-row-lit'); lit = null; };
  const onClick = (e: MouseEvent) => {
    const target = e.target as Element | null;
    if (!target?.closest || target.closest(ROW_OWN) || window.getSelection()?.toString()) return;
    const hit = switchRowOf(target);
    if (hit) hit.sw.click();
  };
  // A screen with a real mouse only: a phone's tap can arrive dressed as a mouse and would leave the row lit.
  const mouse = window.matchMedia?.('(hover: hover) and (pointer: fine)');
  const onOver = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || mouse?.matches === false) return;
    const hit = switchRowOf(e.target as Element | null);
    if (hit?.row === lit) return;
    unlight();
    if (hit) { lit = hit.row; lit.setAttribute('data-row-lit', ''); }
  };
  const onLeave = () => unlight();
  document.addEventListener('click', onClick);
  document.addEventListener('pointerover', onOver, { passive: true });
  document.documentElement.addEventListener('pointerleave', onLeave);
  return () => {
    unlight();
    document.removeEventListener('click', onClick);
    document.removeEventListener('pointerover', onOver);
    document.documentElement.removeEventListener('pointerleave', onLeave);
  };
}
