// Pages and cards → Recent searches. Each page's search box keeps the last few
// things searched there, in this browser only (localStorage), and shows them
// as pills under the box while it is empty and focused (RecentSearches).
//
// No imports: tests load it directly.

/** How many a page keeps. */
export const RECENT_MAX = 5;
/** Shorter than this is a start of typing, not a search. */
export const RECENT_MIN = 2;

const KEY = 'slicksync:recent-searches:';

/**
 * The list with one search added at the front. The same words in another case
 * move to the front rather than appear twice. `replace` is a search saved
 * earlier while typing this one (a pause mid-word): when the new one carries
 * on from it, or is it cut short, the new one takes its place instead of
 * keeping both.
 */
export function withRecent(list: string[], q: string, replace?: string | null, max = RECENT_MAX): string[] {
  const words = q.trim().replace(/\s+/g, ' ');
  if (words.length < RECENT_MIN) return list;
  const low = words.toLowerCase();
  const was = replace ? replace.toLowerCase() : '';
  const related = !!was && (low.startsWith(was) || was.startsWith(low));
  const rest = list.filter((x) => {
    const l = x.toLowerCase();
    return l !== low && !(related && l === was);
  });
  return [words, ...rest].slice(0, max);
}

/** A page's saved searches; none when storage is blocked or holds something else. */
export function loadRecent(page: string): string[] {
  try {
    const raw = localStorage.getItem(KEY + page);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** Keeps a page's searches; an empty list removes the entry. */
export function saveRecent(page: string, list: string[]): void {
  try {
    if (list.length) localStorage.setItem(KEY + page, JSON.stringify(list));
    else localStorage.removeItem(KEY + page);
  } catch {
    // Private window or blocked storage: they last as long as the page.
  }
}
