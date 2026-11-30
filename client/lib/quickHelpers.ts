// The small helpers under Themes → Layout → Pages and cards (a clear button in
// search boxes, tap anywhere on a setting, a paste button, sync progress in
// the tab name), and the plain decisions behind them and behind three of the
// newer motions (a picked tab and an opened section coming into view), kept
// apart from the page so each can be tested on its own.
//
// No imports: tests load it directly.

export const HELPERS = [
  { id: 'clear', title: 'Clear button in search boxes', line: 'An × empties a page’s search box. On a computer, Esc does the same', on: true },
  { id: 'rowtap', title: 'Tap anywhere on a setting', line: 'Tapping a setting’s name or its line flips its switch', on: true },
  { id: 'paste', title: 'Paste button in link and key fields', line: 'An empty link or key field gets a Paste button', on: true },
  { id: 'tabtitle', title: 'Sync progress in the tab name', line: 'While Sync All runs, the browser tab says how far along it is', on: true },
] as const;

export type HelperId = typeof HELPERS[number]['id'];
/** Only the helpers switched off are saved: `false`. */
export type HelperChoices = Partial<Record<HelperId, false>>;

/** A saved choice, or the default (on). */
export function helperChoice(saved: HelperChoices | undefined, id: HelperId): boolean {
  return saved?.[id] !== false;
}

/** The saved choices with one changed; only what differs from the default is kept. */
export function withHelper(saved: HelperChoices | undefined, id: HelperId, on: boolean): HelperChoices | undefined {
  const out: HelperChoices = { ...(saved || {}) };
  if (on) delete out[id]; else out[id] = false;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Where a sideways row must scroll so the whole of one tab shows, with a
 * little room clear of the row's own edge arrows. Stays put when the tab
 * already shows; never scrolls past the start.
 */
export function fitScrollLeft(box: { left: number; right: number }, scrollLeft: number, tab: { left: number; right: number }, pad = 30): number {
  if (tab.left < box.left + pad) return Math.max(0, scrollLeft - (box.left + pad - tab.left));
  if (tab.right > box.right - pad) {
    // A tab wider than the room: its start wins.
    if (tab.right - tab.left > box.right - box.left - pad * 2) return Math.max(0, scrollLeft + (tab.left - (box.left + pad)));
    return scrollLeft + (tab.right - (box.right - pad));
  }
  return scrollLeft;
}

/**
 * How far the page must scroll so a section that has just opened shows: its
 * whole body if it fits, otherwise as much as keeps its name on screen under
 * the page's own top bar. 0 when it already shows, and never upward.
 */
export function foldScroll(o: { headTop: number; bodyBottom: number; viewHeight: number; inset: number; margin?: number }): number {
  const margin = o.margin ?? 16;
  if (o.bodyBottom <= o.viewHeight - margin) return 0;
  const by = Math.min(o.headTop - o.inset - margin, o.bodyBottom - (o.viewHeight - margin));
  return by >= 1 ? by : 0;
}

/** Is this the leading count the unread notifications put in front of a title, such as "(3) "? */
export const COUNT_PREFIX = /^\((?:\d+|99\+)\)\s+/;

/** "Syncing 3 of 6": the person or group whose turn it is, out of all of them. */
export function progressText(done: number, total: number): string {
  return `Syncing ${Math.min(done + 1, Math.max(total, 1))} of ${Math.max(total, 1)}`;
}

/**
 * What the tab says for a moment when Sync All ends: "All synced" only when
 * every one worked, "Synced 4 of 6" when some failed, "Sync failed" when none
 * did. Not counted (undefined) reads as all synced.
 */
export function syncDoneText(worked: number | undefined, total: number): string {
  if (worked === undefined || worked >= total) return 'All synced';
  if (worked <= 0) return 'Sync failed';
  return `Synced ${worked} of ${total}`;
}

/**
 * What the browser tab says. A sync's progress takes the page's own name
 * ("Syncing 3 of 6 · SlickSync"); the unread count stays in front of
 * whichever it is ("(2) Syncing 3 of 6 · SlickSync").
 */
export function composeTitle(plain: string, unread: number, progress: string | null): string {
  const lead = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ` : '';
  return lead + (progress ? `${progress} · SlickSync` : plain);
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

/** A small count in words, as a sentence starts with it. */
export function countWord(n: number): string {
  return WORDS[n] ?? String(n);
}

/** The line under "Effects reset": how many switches went back on. */
export function switchesBackOn(n: number): string {
  return `${countWord(n)} ${n === 1 ? 'switch' : 'switches'} went back on.`;
}
