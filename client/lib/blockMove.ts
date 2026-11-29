// Drag and drop on a page whose cards travel in blocks (Users: a person, the
// people separated out of their account, then their profiles). A card dragged
// on its own used to be shown in one place while dragging and land in another,
// because the page lays the blocks out again after the drop. Both the picture
// while dragging (blockStrategy) and the drop (blockMove) now come from this
// one rule, so what is shown is what happens:
//
//   - a pinned card moves among the pinned ones, at the front;
//   - a person moves with their whole block, among the other blocks;
//   - a separated person or a profile moves inside its own block, among its kind.
//
// Dropped anywhere else, nothing moves. No imports: tests load it directly.

import type { SortingStrategy } from '@dnd-kit/sortable';

export type BlockRole = 'pin' | 'head' | 'member' | 'profile';
export type BlockItem = { key: string; block: string; role: BlockRole };
export type BlockUnit = { block: string; kind: 'pin' | 'block' | 'orphan'; keys: string[] };

/** The cards in page order grouped into what moves together. */
export function unitsOf(items: BlockItem[]): BlockUnit[] {
  const units: BlockUnit[] = [];
  for (const it of items) {
    const last = units[units.length - 1];
    if (it.role === 'pin') units.push({ block: it.key, kind: 'pin', keys: [it.key] });
    else if (it.role === 'head') units.push({ block: it.block, kind: 'block', keys: [it.key] });
    // Members and profiles join the block before them; ones whose person is
    // pinned (or not on the page) keep that person's place as a block of their own.
    else if (last && last.kind !== 'pin' && last.block === it.block) last.keys.push(it.key);
    else units.push({ block: it.block, kind: 'orphan', keys: [it.key] });
  }
  return units;
}

/** The page's order after `activeKey` is dropped on `overKey`, or null when nothing moves. */
export function blockMove(items: BlockItem[], activeKey: string, overKey: string): string[] | null {
  if (activeKey === overKey) return null;
  const a = items.find((i) => i.key === activeKey);
  const o = items.find((i) => i.key === overKey);
  if (!a || !o) return null;
  const units = unitsOf(items);
  const unitOf = (key: string) => units.findIndex((u) => u.keys.includes(key));
  const from = unitOf(activeKey);
  let to = unitOf(overKey);
  if (from < 0 || to < 0) return null;

  if (a.role === 'member' || a.role === 'profile') {
    if (from !== to || o.role !== a.role) return null;
    const keys = units[from].keys.slice();
    keys.splice(keys.indexOf(activeKey), 1);
    keys.splice(units[from].keys.indexOf(overKey), 0, activeKey);
    units[from] = { ...units[from], keys };
    return units.flatMap((u) => u.keys);
  }

  // A pinned card stays among the pinned ones, anything else behind them.
  const pinned = (i: number) => units[i].kind === 'pin';
  const same = units.map((_, i) => i).filter((i) => pinned(i) === pinned(from));
  to = Math.min(same[same.length - 1], Math.max(same[0], to));
  if (to === from) return null;
  const out = units.slice();
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved);
  return out.flatMap((u) => u.keys);
}

/**
 * The people of `next` (an order blockMove gave) in the order to save: each
 * block's person, then the people separated from them. A pinned person's
 * place is where their profiles were left, so it moves with those; a person
 * who is not in the list (Profiles tab, hidden) keeps their own place.
 */
export function blockPeople(items: BlockItem[], next: string[]): string[] {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const pinned = new Set(items.filter((i) => i.role === 'pin').map((i) => i.key));
  const out: string[] = [];
  for (const u of unitsOf(next.map((k) => byKey.get(k)!).filter(Boolean))) {
    if (u.kind === 'pin') continue;
    if (u.kind === 'block' || pinned.has(u.block)) out.push(u.block);
    for (const k of u.keys) if (byKey.get(k)?.role === 'member') out.push(k);
  }
  return [...new Set(out)];
}

/** `all` with the keys in `subset` put in subset's order, each in one of their own old places. */
export function slotFill(all: string[], subset: string[]): string[] {
  const set = new Set(subset);
  let i = 0;
  return all.map((k) => (set.has(k) ? subset[i++] : k));
}

/**
 * dnd-kit's picture while dragging: every card slides to the place blockMove
 * will give it. Cards only slide, never stretch (they differ in height). In a
 * grid a card takes the cell of the card whose place it gets; in a single
 * column the cards stack again in their new order, so taller and shorter rows
 * neither overlap nor leave gaps.
 */
export function blockStrategy(items: BlockItem[]): SortingStrategy {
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
      const next = blockMove(items, a.key, o.key);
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
