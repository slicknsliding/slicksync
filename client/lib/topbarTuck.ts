// Pages and cards → Top bar tucks away on phones. The top bar slides up out of
// sight while a page scrolls down and comes back as soon as it scrolls up. The
// bar decides (NebulaBar); what sits on or under it reads the same state here:
// the buttons floating on the bar (TopbarActions) slide with it, and the page's
// own toolbar (PageToolbar) moves up into the space.
//
// <html data-topbar-tucked> while it is away, with --topbar-tuck set to how far
// it moved; the stylesheet does the sliding. TOPBAR_TUCK_EVENT fires on every
// change so the toolbar can place itself again.
//
// No imports: tests load it directly.

export const TOPBAR_TUCK_EVENT = 'slicksync:topbar-tuck';

/** Is the top bar tucked away right now? */
export function topbarTucked(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-topbar-tucked');
}

/** How far an element is slid up or down by its CSS `translate`, mid-slide too. */
export function slideOf(el: Element): number {
  const t = getComputedStyle(el).translate;
  if (!t || t === 'none') return 0;
  const parts = t.split(' ');
  return parts.length > 1 ? parseFloat(parts[1]) || 0 : 0;
}

/** Where the top bar's bottom edge is laid out, leaving out the slide that tucks it away. */
export function topbarBottom(bar: Element): number {
  return bar.getBoundingClientRect().bottom - slideOf(bar);
}

/**
 * One scroll step: does the bar tuck away, come back, or stay as it is?
 * Down past a short run tucks it; any small run up brings it back; near the
 * top it always shows. The bounce at the bottom of a page (a phone pulls past
 * the end and springs back) is not a scroll up.
 */
export function tuckStep(s: { y: number; last: number; down: number; up: number; barHeight: number; maxY: number }): { tuck: boolean | null; down: number; up: number } {
  const d = s.y - s.last;
  if (s.y <= s.barHeight) return { tuck: false, down: 0, up: 0 };
  if (d < 0 && s.last >= s.maxY - 1) return { tuck: null, down: s.down, up: s.up };
  if (d > 0) {
    const down = s.down + d;
    return { tuck: down > 12 ? true : null, down, up: 0 };
  }
  if (d < 0) {
    const up = s.up - d;
    return { tuck: up > 8 ? false : null, down: 0, up };
  }
  return { tuck: null, down: s.down, up: s.up };
}
