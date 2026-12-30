// How fresh a Now Playing card's information is, as the small line under it:
// "Live · updated 8 s ago", "Paused · 2 min ago" or "Last seen 12 min ago".
//
// Pure, so the thresholds can be tested on their own. The age counts from
// `reportedAtTimestamp`, which the server sets per kind of row: the poll that
// last reconfirmed a proxy stream, the pass that last saw a Jellyfin session,
// or when a provider's checkpoint was last written. It says nothing about
// which source wins a merge.

export interface FreshnessRow {
  source?: string;
  /** Set only when the player said paused, or Stremio's saves show it. */
  paused?: boolean;
  /** The proxy has stopped reconfirming the stream. */
  elapsedFrozen?: boolean;
  /** When the row's information was last reconfirmed or saved, in ms. */
  reportedAtTimestamp?: number | null;
  /** AIOStreams apps only: until when "Playing" is believable (the server's
   *  estimate of the runtime running out). Past it the row is "Last seen". */
  playingUntilTimestamp?: number | null;
  /** When the pause began, where the server knows it apart from its last check. */
  pausedAtTimestamp?: number | null;
}

/** When a paused row's pause began: its own time, else the report that said paused. */
export const pausedSince = (row: FreshnessRow): number =>
  (typeof row.pausedAtTimestamp === 'number' && row.pausedAtTimestamp > 0 ? row.pausedAtTimestamp : (row.reportedAtTimestamp as number));

// 'playing-estimated' is a start we have not heard anything since (AIOStreams
// apps report start, pause and stop only) - not a confirmation like 'live'.
export type FreshnessState = 'live' | 'playing-estimated' | 'paused' | 'seen';

export interface Freshness {
  state: FreshnessState;
  /** The whole line, e.g. "Live · updated 8 s ago". */
  text: string;
  /** Confirmed by a heartbeat the server keeps hearing ("Live · updated"). */
  live: boolean;
  /** Whether the card's dot should beat. */
  pulse: boolean;
}

/** Sources that keep confirming a viewing while it plays (the server's own
 *  passes: the proxy poll every ~30 s, Jellyfin's sessions every minute, Stremio's
 *  saves read every 20 s). */
const HEARTBEAT_SOURCES = new Set(['aiostreams-proxy', 'jellyfin', 'stremio-saves']);

/** Past this without a reconfirmation a row is no longer called live - the
 *  server drops a Jellyfin viewing after the same 150 s. */
export const LIVE_WINDOW_MS = 150 * 1000;

/** A clock a little ahead of the server's is skew, not the future; further
 *  than this the timestamp is not trusted at all. */
const SKEW_TOLERANCE_MS = 30 * 1000;

/** "8 s", "2 min", "3 hr", "2 days" - null seconds for the non-live wording. */
export function formatAge(ageMs: number, withSeconds: boolean): string {
  const seconds = Math.floor(Math.max(0, ageMs) / 1000);
  if (seconds < 60) return withSeconds && seconds >= 3 ? `${seconds} s ago` : 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/** The freshness line for a row, or null when there is no usable time. */
export function playbackFreshness(row: FreshnessRow | null | undefined, now: number): Freshness | null {
  const at = row?.reportedAtTimestamp;
  if (!row || typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || !Number.isFinite(now)) return null;
  if (at > now + SKEW_TOLERANCE_MS) return null;
  const age = Math.max(0, now - at);

  if (row.paused === true) {
    return { state: 'paused', live: false, pulse: false, text: `Paused · ${formatAge(Math.max(0, now - pausedSince(row)), false)}` };
  }
  if (row.source && HEARTBEAT_SOURCES.has(row.source) && !row.elapsedFrozen && age <= LIVE_WINDOW_MS) {
    const when = formatAge(age, true);
    return { state: 'live', live: true, pulse: true, text: `Live · ${when === 'just now' ? 'updated just now' : `updated ${when}`}` };
  }
  if ((row.source === 'aiostreams' || row.source === 'stremio') && typeof row.playingUntilTimestamp === 'number' && Number.isFinite(row.playingUntilTimestamp) && now <= row.playingUntilTimestamp) {
    return { state: 'playing-estimated', live: false, pulse: true, text: `Playing · started ${formatAge(age, false)}` };
  }
  return { state: 'seen', live: false, pulse: false, text: `Last seen ${formatAge(age, false)}` };
}

/** How long a row has been paused: "just now", "3 min", "1 h". Null unless the app itself reported the pause. */
export function pausedAge(row: FreshnessRow | null | undefined, now: number): string | null {
  if (!row || playbackFreshness(row, now)?.state !== 'paused') return null;
  const minutes = Math.floor(Math.max(0, now - pausedSince(row)) / 60000);
  if (minutes < 1) return 'just now';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
}

/** What a paused person's line says: "Paused Dune: Part Two · 3 min". The title is empty when it isn't known. */
export function pausedLine(title: string, age: string | null): string {
  return [title ? `Paused ${title}` : 'Paused', age].filter(Boolean).join(' · ');
}

/** The tag on a paused banner: "Paused · 3 min". Null unless the app itself reported the pause. */
export function pausedTag(row: FreshnessRow | null | undefined, now: number): string | null {
  const age = pausedAge(row, now);
  return age && `Paused · ${age}`;
}

/** Whether a row is playing right now, as far as its reports say. */
export function isWatching(row: FreshnessRow | null | undefined, now: number): boolean {
  const state = playbackFreshness(row, now)?.state;
  return state === 'live' || state === 'playing-estimated';
}

export interface NowPlayingCounts { watching: number; paused: number }

/** How many rows are playing and how many are paused. A row only last seen is in neither. */
export function nowPlayingCounts(rows: readonly FreshnessRow[] | null | undefined, now: number): NowPlayingCounts {
  const counts = { watching: 0, paused: 0 };
  for (const row of rows || []) {
    if (isWatching(row, now)) counts.watching++;
    else if (playbackFreshness(row, now)?.state === 'paused') counts.paused++;
  }
  return counts;
}

/** "1 watching · 1 paused", without a part that is zero; null when both are. */
export function nowPlayingCountText({ watching, paused }: NowPlayingCounts): string | null {
  return [watching > 0 ? `${watching} watching` : null, paused > 0 ? `${paused} paused` : null].filter(Boolean).join(' · ') || null;
}

/** How many different people are playing something. An unknown device isn't one of them. */
export function watchingPeople(rows: readonly (FreshnessRow & { user: { id: string }; unknownDevice?: unknown })[] | null | undefined, now: number): number {
  return new Set((rows || []).filter((r) => !r.unknownDevice && isWatching(r, now)).map((r) => r.user.id)).size;
}

export interface PersonPlaying<R> { state: 'watching' | 'paused'; row: R }

/** What one person's rows say: watching if any is playing, else paused if any
 *  is paused, else null (only last seen). With the first row that says so. */
export function personPlaying<R extends FreshnessRow>(rows: readonly R[] | null | undefined, now: number): PersonPlaying<R> | null {
  const playing = rows?.find((r) => isWatching(r, now));
  if (playing) return { state: 'watching', row: playing };
  const paused = rows?.find((r) => playbackFreshness(r, now)?.state === 'paused');
  return paused ? { state: 'paused', row: paused } : null;
}

/** The same for everyone with a row, by person. An unknown device isn't one of them. */
export function peoplePlaying<R extends FreshnessRow & { user: { id: string }; unknownDevice?: unknown }>(rows: readonly R[] | null | undefined, now: number): Map<string, PersonPlaying<R>> {
  const byPerson = new Map<string, R[]>();
  for (const r of rows || []) {
    if (!r.unknownDevice) byPerson.set(r.user.id, [...(byPerson.get(r.user.id) || []), r]);
  }
  const people = new Map<string, PersonPlaying<R>>();
  for (const [id, own] of byPerson) {
    const playing = personPlaying(own, now);
    if (playing) people.set(id, playing);
  }
  return people;
}

/** When a row's watching ends, for counting its time: the pause once it is paused, else now. */
export function watchedUntil(row: FreshnessRow, now: number): number {
  return playbackFreshness(row, now)?.state === 'paused' ? Math.min(now, pausedSince(row)) : now;
}

/**
 * How long a row has been watched, in seconds, or null with nothing to go on.
 * It stops at a pause. A proxy stream counts on while it is confirmed, then
 * keeps the server's last figure.
 */
export function watchedSeconds(row: FreshnessRow & { elapsedSeconds?: number }, startMs: number | null, now: number): number | null {
  const start = startMs && !Number.isNaN(startMs) ? startMs : null;
  const paused = playbackFreshness(row, now)?.state === 'paused';
  if (row.source === 'aiostreams-proxy' && typeof row.elapsedSeconds === 'number' && !(start && (paused || !row.elapsedFrozen))) {
    return Math.max(0, row.elapsedSeconds);
  }
  return start ? Math.max(0, Math.floor((watchedUntil(row, now) - start) / 1000)) : null;
}
