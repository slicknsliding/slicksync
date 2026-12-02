// Settings → Notifications → One notification for several episodes: the bell's "Sam started
// watching" and "Sam watched" rows for one person and one show, close together
// in time, fold into one row, "Sam is watching Severance", with the episodes
// it covers and how many rows it holds. Pressing it shows each one.
//
// The rows are read from their words (the stored rows carry no ids), so older
// rows fold too. Works the same for every kind of sign-in: the words are the
// same for Stremio, Nuvio, Jellyfin and AIOStreams.
//
// No imports: tests load it directly.

export type FoldRow = { id: string; type: string; title: string; message: string; timestamp: Date; read: boolean; poster?: string };

export type FoldEntry<T extends FoldRow> =
  | { kind: 'one'; item: T }
  | { kind: 'fold'; id: string; who: string; show: string; title: string; message: string; timestamp: Date; read: boolean; poster?: string; items: T[] };

// Rows of one person and show this far apart still belong to the same sitting.
const GAP_MS = 6 * 60 * 60 * 1000;
// "is watching" while the newest of them is this recent; "watched" after.
const NOW_MS = 3 * 60 * 60 * 1000;

/** Who and which show a watch row is about, or null for any other row. */
export function watchRowParts(row: { type: string; title: string; message: string }): { who: string; show: string; season: number | null; episode: number | null } | null {
  if (row.type !== 'activity') return null;
  const t = /^(.+?) (started watching|watched)$/.exec((row.title || '').trim());
  if (!t || /^unknown device$/i.test(t[1])) return null;
  let body = (row.message || '').trim();
  const guess = /^Probably (.+?) - resumed from Continue Watching$/.exec(body);
  if (guess) body = guess[1];
  const ep = /\s+S(\d{1,3})E(\d{1,4})$/i.exec(body);
  const show = (ep ? body.slice(0, ep.index) : body).trim();
  if (!show) return null;
  return { who: t[1], show, season: ep ? Number(ep[1]) : null, episode: ep ? Number(ep[2]) : null };
}

const label = (s: number, e: number) => `S${s}E${e}`;

/** "S2E5 to S2E7", one episode on its own, or empty for a film. */
export function episodeSpan(eps: { season: number | null; episode: number | null }[]): string {
  const known = eps.filter((x): x is { season: number; episode: number } => x.season != null && x.episode != null)
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
  if (!known.length) return '';
  const lo = known[0];
  const hi = known[known.length - 1];
  return lo.season === hi.season && lo.episode === hi.episode ? label(lo.season, lo.episode) : `${label(lo.season, lo.episode)} to ${label(hi.season, hi.episode)}`;
}

/** A film's rows have no episodes: what they were instead. */
function filmLine(titles: string[]): string {
  const starts = titles.filter((t) => / started watching$/.test(t)).length;
  const done = titles.length - starts;
  if (starts && done) return 'Started and finished';
  return `${done ? 'Watched' : 'Started'} ${titles.length} times`;
}

/**
 * The list with each person's rows for one show folded, newest first as it
 * came. A fold sits where its newest row was; two rows or more make one.
 */
export function foldBellRows<T extends FoldRow>(items: T[], now = Date.now()): FoldEntry<T>[] {
  // Each row's sitting: rows of one person and show, each within GAP_MS of the one before.
  const sittings = new Map<T, T[]>();
  const open = new Map<string, T[]>();
  const sorted = [...items].sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  for (const row of sorted) {
    const p = watchRowParts(row);
    if (!p) continue;
    const key = `${p.who}\u0000${p.show.toLowerCase()}`;
    const run = open.get(key);
    const last = run?.[run.length - 1];
    if (run && last && last.timestamp.getTime() - row.timestamp.getTime() <= GAP_MS) {
      run.push(row);
      sittings.set(row, run);
    } else {
      const fresh = [row];
      open.set(key, fresh);
      sittings.set(row, fresh);
    }
  }
  const out: FoldEntry<T>[] = [];
  const placed = new Set<T[]>();
  for (const row of items) {
    const run = sittings.get(row);
    if (!run || run.length < 2) { out.push({ kind: 'one', item: row }); continue; }
    if (placed.has(run)) continue;
    placed.add(run);
    const newest = run[0];
    const p = watchRowParts(newest)!;
    const parts = run.map((r) => watchRowParts(r)!);
    const recent = now - newest.timestamp.getTime() < NOW_MS;
    out.push({
      kind: 'fold',
      id: `fold:${newest.id}`,
      who: p.who,
      show: p.show,
      title: `${p.who} ${recent ? 'is watching' : 'watched'} ${p.show}`,
      message: episodeSpan(parts) || filmLine(run.map((r) => r.title)),
      timestamp: newest.timestamp,
      read: run.every((r) => r.read),
      poster: run.find((r) => r.poster)?.poster,
      items: run,
    });
  }
  return out;
}
