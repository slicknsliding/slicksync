// Pages and cards → Next and previous person. The Users page notes the order
// it shows its people in (search, filter, groups and pins as they are) each
// time it is pressed, so a person's page can step to the one before or after
// with the arrows, the ← and → keys, or a sideways swipe on a phone. Kept for
// this browser tab only.

import { personIdFromHref } from '@/lib/quickHelpers';

const KEY = 'slicksync-people-order';

/** The people in the order the page shows them, from their cards' links (Classic) or Peek markers (v2). */
export function peopleInOrder(root: ParentNode): string[] {
  const out: string[] = [];
  root.querySelectorAll('a[href^="/users/"], [data-peek-id]').forEach((el) => {
    const id = el.getAttribute('data-peek-id') || personIdFromHref(el.getAttribute('href'));
    if (id && !out.includes(id)) out.push(id);
  });
  return out;
}

export type PeopleOrder = { ids: string[]; names: Record<string, string> };

export function rememberPeopleOrder(ids: string[], names: Record<string, string>): void {
  if (!ids.length) return;
  const kept: Record<string, string> = {};
  ids.forEach((id) => { if (names[id]) kept[id] = names[id]; });
  try { sessionStorage.setItem(KEY, JSON.stringify({ ids, names: kept })); } catch { /* storage blocked */ }
}

/** The saved order as stored (a string, so React can tell when it changed). */
export function peopleOrderText(): string | null {
  try { return sessionStorage.getItem(KEY); } catch { return null; }
}

export function parsePeopleOrder(raw: string | null): PeopleOrder | null {
  try {
    const v = JSON.parse(raw || 'null');
    if (!v || !Array.isArray(v.ids)) return null;
    return { ids: v.ids.filter((x: unknown) => typeof x === 'string'), names: v.names && typeof v.names === 'object' ? v.names : {} };
  } catch { return null; }
}

// The page that is leaving says which way the next one comes in (1: from the
// right, the next person; -1: from the left), until it has come in.
let pending: { dir: 1 | -1; at: number; taken: boolean } | null = null;

export function startPersonSlide(dir: 1 | -1): void {
  pending = { dir, at: Date.now(), taken: false };
}

/** Is a person's page sliding across? Opening a page's own glide stays out of its way. */
export function personSlidePending(): boolean {
  return !!pending && Date.now() - pending.at < 5000;
}

/** The way the new page comes in, for the first page that asks. */
export function takePersonSlide(): 1 | -1 | null {
  if (!personSlidePending() || pending!.taken) return null;
  pending!.taken = true;
  return pending!.dir;
}

export function finishPersonSlide(): void {
  pending = null;
}
