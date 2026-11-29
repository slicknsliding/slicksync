// Drag and drop on a list that draws its pinned cards first (Users, page
// design v2). dnd-kit's own strategies preview a plain move, but the page
// puts the pinned cards back in front after the drop, so a card could be shown
// in one place while dragging and land in another. Both the picture while
// dragging (pinnedStrategy) and the drop (pinnedMove) come from this one rule:
//
//   - a pinned card moves among the pinned ones, at the front;
//   - any other card moves among the others, behind them.
//
// No imports: tests load it directly.

import type { SortingStrategy } from '@dnd-kit/sortable';

export type PinnedItem = { key: string; pinned: boolean };

/** The list's order after `activeKey` is dropped on `overKey`, or null when nothing moves. */
export function pinnedMove(items: PinnedItem[], activeKey: string, overKey: string): string[] | null {
  if (activeKey === overKey) return null;
  const from = items.findIndex((i) => i.key === activeKey);
  let to = items.findIndex((i) => i.key === overKey);
  if (from < 0 || to < 0) return null;
  // The pinned cards sit together at the front; a card stays on its own side.
  const same = items.map((_, i) => i).filter((i) => items[i].pinned === items[from].pinned);
  to = Math.min(same[same.length - 1], Math.max(same[0], to));
  if (to === from) return null;
  const out = items.map((i) => i.key);
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved);
  return out;
}

/**
 * `all` with the keys in `subset` put in subset's order, each in one of their
 * own old places: a list that shows only some people (a search, a filter, one
 * group, hidden people) reorders those and leaves everyone else where they are.
 */
export function slotFill(all: string[], subset: string[]): string[] {
  const set = new Set(subset);
  let i = 0;
  return all.map((k) => (set.has(k) ? subset[i++] : k));
}

/**
 * dnd-kit's picture while dragging: every card slides to the place pinnedMove
 * will give it. Cards only slide, never stretch (they differ in height). In a
 * grid a card takes the cell of the card whose place it gets; in a single
 * column the cards stack again in their new order, so taller and shorter rows
 * neither overlap nor leave gaps.
 */
export function pinnedStrategy(items: PinnedItem[]): SortingStrategy {
  let lastKey = '';
  let lastRects: unknown = null;
  let shift: Map<string, { x: number; y: number }> | null = null;
  return ({ rects, activeIndex, overIndex, index }) => {
    const a = items[activeIndex];
    const o = items[overIndex];
    const me = items[index];
    if (!a || !o || !me) return null;
    const cacheKey = `${a.key}\u0000${o.key}`;
    if (cacheKey !== lastKey || rects !== lastRects) {
      lastKey = cacheKey;
      lastRects = rects;
      shift = null;
      const next = pinnedMove(items, a.key, o.key);
      if (next && rects.length === items.length) {
        shift = new Map();
        const at = new Map(items.map((it, i) => [it.key, i]));
        const column = rects.every((r) => Math.abs(r.left - rects[0].left) < 2);
        if (column) {
          const gap = rects.length > 1 ? Math.max(0, rects[1].top - (rects[0].top + rects[0].height)) : 0;
          let y = rects[0].top;
          for (const k of next) {
            const r = rects[at.get(k)!];
            shift.set(k, { x: 0, y: y - r.top });
            y += r.height + gap;
          }
        } else {
          next.forEach((k, pos) => {
            const r = rects[at.get(k)!];
            shift!.set(k, { x: rects[pos].left - r.left, y: rects[pos].top - r.top });
          });
        }
      }
    }
    const s = shift?.get(me.key);
    if (!s || (Math.abs(s.x) < 0.5 && Math.abs(s.y) < 0.5)) return null;
    return { x: s.x, y: s.y, scaleX: 1, scaleY: 1 };
  };
}
