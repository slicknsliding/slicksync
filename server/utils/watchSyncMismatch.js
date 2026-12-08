/**
 * Silent account-mismatch detector - per-title, account-wide.
 *
 * The problem it catches: a member watches on a device signed into a Stremio
 * or Nuvio account that ISN'T added to SlickSync (or is a different account
 * than the one connected). The IP-based AIOStreams proxy still sees the stream
 * (Now Playing fires), but the native pipeline only reads the libraries of
 * accounts SlickSync actually holds credentials for - so History/Watch Time
 * silently never record it. Nothing ever told the operator why (confirmed real
 * case 2026-07-29: watched Stremio under whatchudabbin@ while SlickSync had
 * SLICK STREMIO connected to slicknslidin@, plus a NuvioSLICK profile - so the
 * watch reached neither connected library).
 *
 * Why per-TITLE, not per-user: with one shared AIOStreams login across several
 * SlickSync profiles (common - e.g. a Stremio + a Nuvio profile on the same
 * email), the proxy CANNOT attribute a stream to a specific account; the login
 * resolves ambiguously to just one of them. An earlier per-user version was
 * confounded by exactly that and never fired. So instead we ask the only
 * question that has a reliable answer: did the proxy stream a title that NO
 * connected account recorded natively? Each such title is a concrete
 * "watched-but-untracked" event, and it correctly treats a title watched on a
 * genuinely-connected account (Stremio OR Nuvio) as tracked.
 *
 * This directly serves the operator's rule: any number of accounts is fine, as
 * long as each account someone watches on is added to SlickSync and its
 * history tracks - so the warning is "a streamed title isn't being recorded by
 * any connected account; add the account you watched it on."
 *
 * False-positive guards:
 *  - Only titles whose proxy activity has STABILIZED (no proxy traffic for
 *    STABILIZE_MS) are considered, so a still-playing / just-finished watch
 *    that simply hasn't checkpointed to its (connected) library yet isn't
 *    flagged prematurely.
 *  - A title counts as tracked if ANY connected account recorded it natively
 *    with a recent timestamp - across every provider - so watching on a
 *    connected Nuvio account never trips it. Matched by IMDb id as well as by
 *    name: a sign-in can save a title under its id until its name is looked up.
 *    An episode streamed under a name in another language with no id is
 *    matched by its season and episode, recorded while it streamed.
 *  - AIOStreams lists its own usenet streams beside proxied ones, and those
 *    are checked the same way. Usenet an app fetches itself (newznab) never
 *    reaches AIOStreams, so it is never seen here and never flagged.
 *  - A title only ever played for a few minutes isn't flagged: no sign-in
 *    would have recorded it either. History counts a play after 5% of the
 *    runtime, or 5 minutes when the sign-in gives no runtime (AIOStreams
 *    never does - metricsProcessor's isActuallyWatched), so anything whose
 *    longest viewing is under 5 minutes is left alone. A player's
 *    back-to-back connections are joined into one viewing first.
 *  - Cleared from the bell, it stays cleared: the row is hidden, not deleted
 *    (utils/bellState.js), and a hidden row still counts as standing below.
 */

const { createNotification } = require('./notificationStore')
const { APOSTROPHES } = require('./titleMatch')

const WINDOW_MS = 3 * 24 * 60 * 60 * 1000 // 3 days: how far back we look at proxy activity
const STABILIZE_MS = 30 * 60 * 1000 // ignore titles still/just streaming - give them time to land natively
const SHORTEST_COUNTED_MS = 5 * 60 * 1000 // a viewing shorter than this never becomes history anywhere
const SAME_VIEWING_GAP_MS = 10 * 60 * 1000 // connections closer than this are one viewing
// How far around a streamed episode a recording of the same episode still
// counts as that viewing: a sign-in saves at pause, end or exit, so after it
// more than before.
const RECORDED_BEFORE_MS = 30 * 60 * 1000
const RECORDED_AFTER_MS = 3 * 60 * 60 * 1000

// Season and episode from a stream's name ("... S02E06 ..."), or null.
function episodeMarker(name) {
  const m = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(String(name || ''))
  return m ? { season: Number(m[1]), episode: Number(m[2]) } : null
}

// The longest viewing among [start, end] spans: spans that overlap or sit
// within SAME_VIEWING_GAP_MS of each other are one viewing (a player opens
// and reopens connections while it plays).
function longestViewingMs(spans) {
  const sorted = spans.filter(([s, e]) => e >= s && s > 0).sort((a, b) => a[0] - b[0])
  let best = 0
  let cur = null
  for (const [s, e] of sorted) {
    if (cur && s - cur[1] <= SAME_VIEWING_GAP_MS) cur[1] = Math.max(cur[1], e)
    else cur = [s, e]
    best = Math.max(best, cur[1] - cur[0])
  }
  return best
}

// Normalize a title for loose comparison: drop year and episode markers,
// lowercase, collapse to alphanumeric words. Same spirit as
// proxyNowPlaying.js's normalizeTitle - "Kingpin (1996)" and native's
// "Kingpin" both become "kingpin"; "Cape Fear S01E08 ..." becomes "cape fear".
function normalizeTitle(name) {
  return (name || '')
    .toLowerCase()
    .replace(APOSTROPHES, '') // "Dog's" and a stream's "Dogs" are one name
    .replace(/\bs\d{1,2}e\d{1,3}\b.*$/i, '') // strip SxxExx and everything after
    .replace(/\be\d{1,3}\b.*$/i, '') // bare Exx marker
    .replace(/\(\d{4}\)/g, '') // year in parens
    .replace(/\b(19|20)\d{2}\b/g, '') // bare year
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

// The show's or film's IMDb id ("tt0417299:1:2" -> "tt0417299"), or null.
const imdbOf = (id) => /^tt\d+/.exec(String(id || ''))?.[0] || null

const { isPlayingConnection } = require('./proxyPlaying')
const { isOpaqueStreamName, proxyDisplayTitle } = require('./proxyTitle')

// The name a person knows the show or film by, for the alert's title: the
// matched title's own name, or else the stream's name up to its episode
// marker ("Carrie S01E05 PHYSICAL EDUCATION" -> "Carrie").
function shownNameOf(row) {
  if (row.metadataName) return proxyDisplayTitle(row)
  const raw = String(row.displayName || '').trim()
  return raw.replace(/\s+S\d{1,2}E\d{1,3}\b.*$/i, '').trim() || raw
}

async function checkWatchSyncMismatch(prisma, accountId, users) {
  try {
    const now = Date.now()
    const windowStart = new Date(now - WINDOW_MS)

    // Distinct proxy titles in the window, with the most recent activity per
    // title (to apply the stabilize guard) and a display name for the message.
    // Only connections that played: a source an app warmed up or checked is
    // one request and was never watched, so it has nothing to mismatch.
    const proxyRows = (await prisma.proxyStreamSession.findMany({
      where: { accountId, startTime: { gte: windowStart } },
      select: { displayName: true, metadataName: true, metadataItemId: true, startTime: true, lastSeenAt: true, requestCount: true, clientIp: true },
    })).filter(isPlayingConnection)
    if (proxyRows.length === 0) return

    const byTitle = new Map() // normalized -> { display, matched, lastActivity, ids }
    for (const row of proxyRows) {
      // An opaque stream id names no title: nothing to compare with native
      // history, and nothing readable to put in the message.
      if (isOpaqueStreamName(row.displayName)) continue
      const norm = normalizeTitle(row.displayName)
      if (!norm) continue
      const lastActivity = Math.max(
        row.lastSeenAt ? row.lastSeenAt.getTime() : 0,
        row.startTime ? row.startTime.getTime() : 0
      )
      let entry = byTitle.get(norm)
      if (!entry) {
        entry = { display: null, matched: false, lastActivity: 0, ids: new Set(), ips: new Set(), spans: [], episodes: [] }
        byTitle.set(norm, entry)
      }
      if (lastActivity > entry.lastActivity) entry.lastActivity = lastActivity
      const start = row.startTime ? row.startTime.getTime() : 0
      entry.spans.push([start, lastActivity])
      const marker = episodeMarker(row.displayName)
      if (marker && start > 0) entry.episodes.push({ ...marker, start, end: lastActivity })
      // A matched title's own name beats a name parsed from a stream.
      if (!entry.display || (row.metadataName && !entry.matched)) {
        entry.display = shownNameOf(row)
        entry.matched = !!row.metadataName
      }
      const id = imdbOf(row.metadataItemId)
      if (id) entry.ids.add(id)
      if (row.clientIp) entry.ips.add(row.clientIp)
    }
    if (byTitle.size === 0) return

    // Pull recent native watches across ALL users (every provider) once, and
    // index their normalized titles and ids - a title recorded by any
    // connected account counts as tracked. Episodes carry the show's name and
    // id (showName/showId), films and sessions the item's own.
    const [movies, episodes, sessions] = await Promise.all([
      prisma.movieWatchHistory.findMany({ where: { accountId, watchedAt: { gte: windowStart } }, select: { itemName: true, itemId: true } }),
      prisma.episodeWatchHistory.findMany({ where: { accountId, watchedAt: { gte: windowStart } }, select: { showName: true, showId: true, season: true, episode: true, watchedAt: true } }),
      prisma.watchSession.findMany({ where: { accountId, startTime: { gte: windowStart } }, select: { itemName: true, itemId: true } }),
    ])
    const trackedTitles = new Set()
    const trackedIds = new Set()
    const note = (name, id) => {
      const norm = normalizeTitle(name)
      if (norm) trackedTitles.add(norm)
      const imdb = imdbOf(id)
      if (imdb) trackedIds.add(imdb)
    }
    for (const r of movies) note(r.itemName, r.itemId)
    for (const r of episodes) note(r.showName, r.showId)
    for (const r of sessions) note(r.itemName, r.itemId)

    // A stream can carry a name in another language and no id ("Dexter
    // Vzkříšení S02E06" for Dexter: Resurrection S2E6), so neither of the
    // above finds it. The same season and episode recorded while it streamed
    // is that viewing.
    const recordedEpisodes = episodes
      .filter((r) => r.season != null && r.episode != null && r.watchedAt)
      .map((r) => ({ season: r.season, episode: r.episode, at: new Date(r.watchedAt).getTime() }))
    const recordedWhileStreaming = (info) => info.episodes.some((v) => recordedEpisodes.some((r) =>
      r.season === v.season && r.episode === v.episode
      && r.at >= v.start - RECORDED_BEFORE_MS && r.at <= v.end + RECORDED_AFTER_MS))

    // A device that isn't theirs (unknownDevices.js) has no sign-in of theirs
    // to add: its streams are announced as an unknown device instead.
    const unknownByIp = await require('./unknownDevices').unknownAddresses(
      prisma, accountId, [...byTitle.values()].flatMap((info) => [...info.ips]))
    const onlyUnknownDevices = (info) => info.ips.size > 0 && [...info.ips].every((ip) => unknownByIp.has(ip))

    // A title is "untracked" if the proxy streamed it (and it has stabilized)
    // but no connected account recorded it natively in the window.
    const untracked = [] // { dedupeKey, display }
    for (const [norm, info] of byTitle.entries()) {
      if (now - info.lastActivity < STABILIZE_MS) continue // still settling
      if (longestViewingMs(info.spans) < SHORTEST_COUNTED_MS) continue // too short to be recorded anywhere
      if (trackedTitles.has(norm)) continue // recorded by some connected account
      if ([...info.ids].some((id) => trackedIds.has(id))) continue // recorded under its id
      if (recordedWhileStreaming(info)) continue // same episode recorded during it
      if (onlyUnknownDevices(info)) continue // a stranger's device, not a sign-in to add
      untracked.push({ dedupeKey: `untracked-${norm}`, display: info.display || norm })
    }

    const untrackedKeys = new Set(untracked.map((u) => u.dedupeKey))

    // Self-heal: drop any standing "untracked" notification whose title is now
    // tracked (the operator added the account and it synced) or has aged out of
    // the window entirely.
    const existing = await prisma.notification.findMany({
      where: { accountId, type: 'mismatch' },
      select: { id: true, dedupeKey: true },
    })
    const staleIds = existing.filter((n) => n.dedupeKey && !untrackedKeys.has(n.dedupeKey)).map((n) => n.id)
    if (staleIds.length > 0) {
      await prisma.notification.deleteMany({ where: { id: { in: staleIds } } }).catch(() => {})
    }

    // Raise one standing notification per untracked title. One already
    // standing is left alone: raising it again every pass would only make
    // every open page refetch the bell each minute. "Standing" includes one
    // cleared from the bell (hidden, see utils/bellState.js) - otherwise a
    // Clear would bring it straight back on the next pass.
    const standing = new Set(existing.map((n) => n.dedupeKey).filter(Boolean))
    for (const u of untracked) {
      if (standing.has(u.dedupeKey)) continue
      await createNotification(prisma, accountId, {
        type: 'mismatch',
        title: `${u.display} was streamed but not recorded`,
        body: 'Add the sign-in it was watched on in Users.',
        url: '/users',
        dedupeKey: u.dedupeKey,
      })
    }
  } catch (e) {
    console.warn('[WatchSyncMismatch] check failed:', e?.message)
  }
}

module.exports = { checkWatchSyncMismatch }
