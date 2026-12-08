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
  { id: 'back', title: 'Back closes the open window', line: 'With a window open, Back closes it and leaves you on the page. Back again goes to the page before', on: true },
  { id: 'swipe', title: 'Swipe from the edge to go back', line: 'In the installed app on iPhone, swipe in from the left edge to go back. The page follows your finger', on: true },
  { id: 'shiftrange', title: 'Shift-click picks a range', line: 'On a computer, click one card to pick it, then hold Shift and click another: every card between them is picked too', on: true },
  { id: 'topbar', title: 'Top bar tucks away when you scroll', line: 'The top bar slides up out of sight when you scroll down a page and comes back as soon as you scroll up. On a computer, the pointer at the top edge brings it back too', on: true },
  { id: 'firstfield', title: 'Go to the field that needs fixing', line: 'When something can’t be saved because a box is empty, the cursor goes to that box and the message shows right under it', on: true },
  { id: 'recent', title: 'Recent searches', line: 'Tap into an empty search box and your last few searches on that page show under it. Tap one to search it again. Kept in this browser only', on: true },
  { id: 'listrefresh', title: 'Lists refresh when you come back', line: 'Users, Groups, Addons, Invitations, the Vault and Catalogs fetch what changed when you come back to the app, and pulling down refreshes the list instead of reloading the page', on: true },
  { id: 'nextperson', title: 'Next and previous person', line: 'On a person’s page, arrows beside the bell go to the next or previous person in your Users order. On a computer ← and → do the same; on a phone, swipe sideways', on: true },
  { id: 'drafts', title: 'Half-filled windows come back', line: 'Close an Add window by accident and it opens again with what you had typed, with Start over to clear it. Passwords and keys are never kept', on: true },
  { id: 'keyboard', title: 'Windows rise above the keyboard', line: 'On a phone, the window you type in moves up above the on-screen keyboard, so its Save button stays in sight', on: true },
] as const;

export type HelperId = typeof HELPERS[number]['id'];
/** Only the helpers switched off are saved: `false`. */
export type HelperChoices = Partial<Record<HelperId, false>>;

/** Pages and cards → Top bar tucks away when you scroll: on phones and computers (the default), on phones only, or off. */
export type TopbarWhere = 'both' | 'phones' | 'off';
export function topbarWhere(saved: HelperChoices | undefined, where: 'phones' | undefined): TopbarWhere {
  if (saved?.topbar === false) return 'off';
  return where === 'phones' ? 'phones' : 'both';
}

/** Does the bar tuck on this screen? Wide screens only with Phones and computers. */
export function topbarTucksHere(where: TopbarWhere, wide: boolean): boolean {
  return where === 'both' || (where === 'phones' && !wide);
}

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

/**
 * Shift-click: the ids from one card to another in the order the page shows
 * them, both ends included. null when either one isn't on the page (filtered
 * away since), so the click picks just the one card.
 */
export function pickRun(order: string[], from: string, to: string): string[] | null {
  const ids = order.filter((x, i) => x && order.indexOf(x) === i);
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  if (a < 0 || b < 0) return null;
  return a <= b ? ids.slice(a, b + 1) : ids.slice(b, a + 1);
}

/**
 * Swipe from the edge to go back: letting go goes back once the page has come
 * a third of the way across, or sooner with a quick flick that has come some
 * way (speed in pixels a millisecond); otherwise it settles back.
 */
export function swipeBackGoes(dx: number, width: number, speed: number): boolean {
  return dx >= width / 3 || (speed > 0.5 && dx > 40);
}

/** A person's page address, "/users/<id>", to the id; null for anything else. */
export function personIdFromHref(href: string | null | undefined): string | null {
  const m = /^\/users\/([^/?#]+)\/?$/.exec(href || '');
  return m && m[1] !== 'new' ? decodeURIComponent(m[1]) : null;
}

/**
 * Next and previous person: where one person sits in the Users order, and who
 * is before and after them. No wrapping round: the first has no one before.
 * null when they aren't in it (a page opened from somewhere else).
 */
export function personNeighbors(order: string[] | null | undefined, id: string): { index: number; total: number; prev: string | null; next: string | null } | null {
  if (!order || order.length < 2) return null;
  const i = order.indexOf(id);
  if (i < 0) return null;
  return { index: i, total: order.length, prev: i > 0 ? order[i - 1] : null, next: i < order.length - 1 ? order[i + 1] : null };
}

/**
 * Windows rise above the keyboard: where the room above an on-screen keyboard
 * is, as how far down from the top of the page it starts, how far up from the
 * bottom it ends and how tall it is. null when no keyboard is up: the visible
 * part is not noticeably shorter than the page, or the page is pinch-zoomed
 * (which shrinks it too).
 */
export function keyboardRoom(o: { innerHeight: number; height: number; offsetTop: number; scale: number }, min = 120): { top: number; bottom: number; height: number } | null {
  if (o.scale > 1.05) return null;
  const bottom = o.innerHeight - o.height - o.offsetTop;
  if (bottom < min) return null;
  return { top: Math.max(0, o.offsetTop), bottom, height: o.height };
}

/** Which way a touch is going once it has come far enough to tell: sideways ('x'), up or down ('y'), or not yet (null). */
export function swipeAxis(dx: number, dy: number, min = 10): 'x' | 'y' | null {
  if (Math.abs(dx) < min && Math.abs(dy) < min) return null;
  return Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
}
