// The small decisions behind the newer motion effects (lib/effects.ts), kept
// apart from the page so each can be tested on its own.
//
// No imports: tests load it directly.

export type ListChange = 'none' | 'small' | 'big';

/**
 * How big a change to a list of cards is. 'small' is one card arriving or up
 * to three leaving (the Removing and putting back effect); 'big' is anything
 * else that left some card standing - a search, a filter, a sort - which the
 * Lists rearrange effect glides. A list that was empty before (the first
 * load) or has nothing before to glide from is 'none', and so is a card
 * taken out and put back in a drag, which has already moved by itself.
 */
export function listChange(o: { before: number; after: number; added: number; removed: number; moved: boolean; playing?: boolean; dragging?: boolean }): ListChange {
  if (!o.added && !o.removed && !o.moved) return 'none';
  if (o.dragging) return 'none';
  const small = !o.moved && ((o.added === 1 && !o.removed && (o.before > 0 || !!o.playing)) || (o.removed <= 3 && !o.added));
  if (small) return 'small';
  // Something has to be there before to glide from.
  if (o.before === 0) return 'none';
  return 'big';
}

/** Which way a list slides in: 1 from the right (a tab further along), -1 from the left, 0 for none. */
export function slideDirection(from: number, to: number): -1 | 0 | 1 {
  if (from < 0 || to < 0 || from === to) return 0;
  return to > from ? 1 : -1;
}

/** What a list of ids gained and lost between two loads. */
export function diffIds(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  const was = new Set(before);
  const now = new Set(after);
  return { added: after.filter((id) => !was.has(id)), removed: before.filter((id) => !now.has(id)) };
}

/**
 * Does a card that has just arrived need the page to jump to it? Not when
 * it is already on screen, even partly under the top bar. `top` and `bottom`
 * are its rect; `inset` is what the page's own bar covers at the top.
 */
export function needsJump(top: number, bottom: number, viewport: number, inset = 0): boolean {
  return bottom < inset + 8 || top > viewport - 8;
}

/** Is a gesture recent enough that the change after it was probably its doing? */
export function isRecent(now: number, at: number, within = 8000): boolean {
  return at > 0 && now - at >= 0 && now - at <= within;
}

/** How a long name slides: how far, and how long each way (never rushed, never a crawl). */
export function nameSlide(textWidth: number, boxWidth: number): { distance: number; ms: number } | null {
  const distance = Math.ceil(textWidth - boxWidth);
  if (distance < 2) return null;
  return { distance: distance + 2, ms: Math.min(4000, Math.max(700, Math.round((distance + 2) * 22))) };
}

/** The distance of a swipe that closes a message: a third of its width, never under 56 or over 110. */
export function swipeCloses(dx: number, width: number, speed = 0): boolean {
  const need = Math.min(110, Math.max(56, width * 0.33));
  return Math.abs(dx) >= need || (Math.abs(dx) >= 24 && Math.abs(speed) >= 0.6);
}

/**
 * What a sync changed in an addon list, for showing it before the list
 * settles: the new order with the addons that were taken off kept in the
 * places they were (after the one that stood before them), and which are new
 * and which are going.
 */
export function mergeWithRemoved(before: readonly string[], after: readonly string[]): { order: string[]; added: string[]; removed: string[] } {
  const { added, removed } = diffIds(before, after);
  const gone = new Set(removed);
  const order = [...after];
  for (let i = 0; i < before.length; i++) {
    if (!gone.has(before[i])) continue;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const idx = order.indexOf(before[j]);
      if (idx >= 0) { at = idx + 1; break; }
    }
    order.splice(at, 0, before[i]);
  }
  return { order, added, removed };
}
