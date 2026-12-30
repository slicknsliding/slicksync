// Merges AIOStreams proxy-detected active streams (ProxyStreamSession) into
// a WatchSession-derived nowPlaying list. The proxy signal is authoritative
// for whether something is actually playing right now and exactly when it
// started/stopped (confirmed accurate to one ~30s poll cycle - see
// proxyStreamMonitor.js), which the WatchSession/library-poll pipeline is
// not always reliable at (see MovieWatchHistory / ProxyStreamSession schema
// comments for background on that).
//
// When a user has both an active proxy stream and a matching (same-title)
// WatchSession-derived entry, the proxy entry wins for liveness/timing but
// borrows the richer item metadata (poster, season, episode, real title)
// from the WatchSession entry when available, since ProxyStreamSession only
// has a filename-derived display name. Coverage is per-title, not per-user:
// a WatchSession entry for a DIFFERENT title than any of that user's active
// proxy rows (e.g. a usenet stream, which never routes through AIOStreams'
// proxy at all, watched while a stale/unrelated debrid proxy row is still
// active for the same user) is kept as-is, so nothing already working is
// lost.
//
// `users` must be objects with at least { id, username }. `watchSessionNowPlaying`
// entries must have a `user.id` field - callers with a differently-shaped
// list (e.g. the per-user publicLibrary.js route, which has no `user` field
// at all since it's already scoped to one user) should wrap/unwrap around
// this call - see publicLibrary.js for that pattern.
// How far back a closed proxy connection still counts as "the proxy knows
// this stream ended". Must comfortably exceed the native tracker's
// actively-watching freshness window (~18 min as of 2026-07-20, widened from
// 15min - see sessionTracker.js), since that window is exactly how long a
// native session lingers as "active" after the provider's final checkpoint.
// Kept at the same ~5min margin above that window as before (was 20 vs 15).
const RECENTLY_CLOSED_MS = 23 * 60 * 1000
const { proxyDisplayTitle, isOpaqueStreamName, proxyEpisode, TITLE_PENDING_NAME } = require('./proxyTitle')
// Same title or not - by IMDb id where both sides have one, else by the
// tidied name. See titleMatch.js for why "contains" was not good enough.
const { normalizeTitle, pairMatches } = require('./titleMatch')
// Only connections that have shown they are playing - a source warmed up or
// checked by an app is one request and then nothing (proxyPlaying.js).
const { isPlayingConnection } = require('./proxyPlaying')

// AIOStreams only bumps a connection's `lastSeen` when a new byte-range
// request actually comes in - it does NOT expire/close the connection just
// because requests stopped (confirmed real case: `lastSeen` sat 3.4s after
// `startTime` for a whole 8+ minute paused session, connection still
// `isActive` in AIOStreams the entire time).
//
// This is NOT a reliable pause detector, though - confirmed with real
// production data (2026-07-29): a fast debrid connection (TorBox) can pull
// most/all of a file through the proxy in a handful of requests within
// seconds of starting (`requestCount: 6`, `lastSeenAt` frozen 2.7s after
// `startTime`), then play on for the movie's entire runtime straight from
// the player's local buffer with zero further proxy traffic - genuinely
// still playing, indistinguishable from a real pause by request cadence
// alone. An earlier version of this file used this threshold to EXCLUDE a
// stale row from Now Playing entirely, which broke exactly that case: the
// entry vanished after ~3min of real (buffered) playback and never came
// back, even after the user resumed from an actual pause, because a
// resume-from-deep-buffer needs no new proxy request either. Do not resurrect
// that behavior - use this constant only for the softer "possibly paused"
// hint below, never to hide a still-`isActive` row.
const PAUSED_STALE_MS = 3 * 60 * 1000

// Addresses already announced as a new device by this process.
const announcedDevices = new Set()

// Who a stream from an address that isn't the household's is shown as
// (see unknownDevices.js). One per address, never a real person's id.
const unknownDeviceUser = (ip) => ({ id: `unknown-device:${ip}`, username: 'Unknown device', email: null, colorIndex: 0, avatarUrl: null, useGravatar: false })

// Native rows the player itself reported, live: Stremio's player events, a
// Jellyfin-type server's sessions list, AIOStreams' Watch State. Each names
// who is watching, which a stream credited by the login's fallback list only
// guesses.
const APP_REPORTED = new Set(['stremio', 'jellyfin', 'aiostreams'])
// Of those, the ones that keep confirming while it plays and say when it
// pauses, with the player's real position: their card outranks a stream the
// proxy can only see is open, so the proxy card isn't shown as well.
const PLAYER_OWNS_CARD = new Set(['stremio', 'jellyfin'])

/** How a proxy row is known, for comparing against a library title. */
const describe = (row) => ({ id: row.metadataItemId || null, titles: [proxyDisplayTitle(row), row.displayName].filter(Boolean) })

/** A stream named only by an opaque id (a usenet or cache hash) that no lookup matched. */
const hasNoReadableName = (row) => !row.metadataItemId && !row.metadataName && isOpaqueStreamName(proxyDisplayTitle(row))

/** Someone signed in to the AIOStreams server: their playback goes through its proxy. */
const playsThroughAiostreams = (u) => u.providerType === 'jellyfin' && u.jellyfinServerKind === 'aiostreams'

// A server's sessions list drops a viewing whose app stopped checking in
// (AIOStreams' after about five minutes), so an app can go quiet while it
// still plays. A stream that kept reading this long after the app's last
// word is still playing, not paused.
const APP_QUIET_STILL_PLAYING_MS = 3 * 60 * 1000

// Nuvio saves a title's spot when its player is paused, stopped or left, and
// says nothing while it plays. A save that lands while the stream is open is
// therefore the pause. The stream reading on well after that save is the
// resume; a save from the stream's first seconds is the app opening the title.
const NUVIO_SAVE_AFTER_START_MS = 15 * 1000
const NUVIO_READ_ON_MS = 90 * 1000

/** When a Nuvio person paused this stream's title, from their own save, or null. */
function nuvioPausedAt(existing, startMs, lastSeenMs, now = Date.now()) {
  const saved = existing?.nuvioCheckpointAt
  if (typeof saved !== 'number' || !Number.isFinite(saved) || saved > now) return null
  if (saved < startMs + NUVIO_SAVE_AFTER_START_MS) return null
  if (lastSeenMs > saved + NUVIO_READ_ON_MS) return null
  return saved
}

// How far before the stream opened a native session may have started or
// last been written and still be this viewing (the provider's own clock and
// its checkpoint cadence run a little apart from the proxy's).
const OPAQUE_BORROW_SLACK_MS = 2 * 60 * 1000

/**
 * The one native session of a person that is evidently the same viewing as a
 * proxy stream with no readable title: written or started at or after the
 * stream's start minus 2 minutes, and not finished. None or several -> null
 * (a film they just finished or a second candidate must never be shown as
 * the proxied content).
 */
function borrowForOpaqueStream(sessions, streamStart) {
  const { hasReachedEnd } = require('./sessionTracker')
  const since = streamStart.getTime() - OPAQUE_BORROW_SLACK_MS
  const candidates = sessions.filter((np) => {
    if (!np.item || hasReachedEnd(np.lastPosition, np.totalDuration)) return false
    const started = np.watchedAtTimestamp ?? (np.startTime ? new Date(np.startTime).getTime() : null)
    const stamps = [started, np.reportedAtTimestamp].filter((t) => Number.isFinite(t))
    return stamps.length > 0 && Math.max(...stamps) >= since
  })
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * A stream named only by an opaque id that is the same file as an earlier
 * stream with a readable name (the same usenet download or link, played
 * again - a resume usually is) gets that name. The same file is the same
 * title, so this is certain, not a guess. Changes the rows in memory only.
 */
async function nameFromSameFile(prisma, accountId, rows) {
  const opaque = rows.filter((r) => r.url && !r.metadataItemId && !r.metadataName && isOpaqueStreamName(proxyDisplayTitle(r)))
  if (!opaque.length) return
  let earlier = []
  try {
    earlier = (await prisma.proxyStreamSession.findMany({
      where: { accountId, url: { in: [...new Set(opaque.map((r) => r.url))] } },
      orderBy: { startTime: 'desc' },
      select: { id: true, url: true, filename: true, displayName: true, posterUrl: true, metadataItemId: true, metadataItemType: true, metadataName: true },
    })) || []
  } catch { return }
  for (const row of opaque) {
    const named = earlier.find((e) => e.url === row.url && e.id !== row.id && !isOpaqueStreamName(proxyDisplayTitle(e)))
    if (!named) continue
    for (const f of ['filename', 'displayName', 'posterUrl', 'metadataItemId', 'metadataItemType', 'metadataName']) row[f] = named[f]
  }
}

/**
 * A person signed in to a Jellyfin-type server whose app recorded this title
 * during this stream and has gone quiet: they paused it (or stopped, with the
 * player still holding the stream open). Such a server lists a viewing for as
 * long as it plays, so its silence means it is not playing - unlike a Nuvio or
 * Stremio library, which only writes at a pause or stop anyway. Exactly one
 * such person -> their saved spot as a paused viewing; none or several -> null.
 *
 * Only the times the app itself gave count (when its viewing began, and when
 * it ended - at the pause): a session row refreshed later says nothing new.
 *
 * A stream with no readable name can't be compared by title. Then only people
 * signed in to the AIOStreams server count (their playback is what goes
 * through its proxy), the title must not be one another stream is showing,
 * and exactly one such session qualifies - its title is this stream's.
 */
async function pausedOnJellyfin(prisma, accountId, users, described, streamStart, { nameUnknown = false, takenElsewhere = () => false } = {}) {
  const ids = users.filter((u) => u.providerType === 'jellyfin' && (!nameUnknown || playsThroughAiostreams(u))).map((u) => u.id)
  if (!ids.length) return null
  const since = new Date(streamStart.getTime() - OPAQUE_BORROW_SLACK_MS)
  let rows
  try {
    rows = (await prisma.watchSession.findMany({
      where: { accountId, userId: { in: ids }, OR: [{ endTime: { gte: since } }, { isActive: true, startTime: { gte: since } }] },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    })) || []
  } catch { return null }
  const { hasReachedEnd } = require('./sessionTracker')
  const hits = rows.filter((s) => {
    if (!(s.lastPosition > 0) || hasReachedEnd(s.lastPosition, s.totalDuration)) return false
    const item = { id: s.itemId, name: s.itemName, type: s.itemType }
    return nameUnknown ? !takenElsewhere(item) : pairMatches(described, item)
  })
  if (new Set(hits.map((s) => s.userId)).size !== 1) return null
  if (nameUnknown && hits.length !== 1) return null
  const s = hits[0]
  return {
    userId: s.userId,
    item: { id: s.itemId, name: s.itemName, type: s.itemType, poster: s.poster || null, season: s.season ?? null, episode: s.episode ?? null },
    videoId: s.videoId || null,
    lastPosition: s.lastPosition,
    totalDuration: s.totalDuration || null,
    paused: true,
    // When the app last spoke for it: the pause.
    reportedAtTimestamp: (s.endTime || s.updatedAt).getTime(),
  }
}

// The resume guess: how far back a checkpoint may be, and how close a second
// one may sit before neither is picked.
const RESUME_GUESS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const RESUME_GUESS_TIE_MS = 10 * 60 * 1000

/**
 * While an unnamed stream plays and the app has not said what it is (Nuvio
 * only writes at pause and stop), the person's most recent unfinished title
 * - the one Continue Watching offers to resume - is very likely it. Shown as
 * a guess (item.guessed). A checkpoint the app wrote while this stream was
 * open (a pause) counts too: it is the strongest sign of all, and it stays
 * after the app's own entry goes quiet, so a paused stream keeps its title. Nothing unfinished, a second
 * unfinished title checkpointed within minutes of it, or a title they
 * dismissed from Continue Watching: no guess.
 */
async function guessResumedTitle(prisma, accountId, userId, streamStart) {
  const { RESUME_MIN_POSITION_MS, RESUME_MAX_RATIO } = require('./continueWatching')
  const start = streamStart.getTime()
  let rows
  try {
    rows = await prisma.watchSession.findMany({
      where: {
        accountId, userId, lastPosition: { gte: RESUME_MIN_POSITION_MS }, totalDuration: { not: null },
        updatedAt: { gte: new Date(start - RESUME_GUESS_MAX_AGE_MS) },
      },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    })
  } catch { return null }
  const unfinished = rows.filter((r) => r.totalDuration > 0 && r.lastPosition / r.totalDuration < RESUME_MAX_RATIO)
  if (!unfinished.length) return null
  const [first, second] = unfinished
  if (second && first.updatedAt.getTime() - second.updatedAt.getTime() < RESUME_GUESS_TIE_MS) return null
  try {
    const dismissed = await prisma.dismissedContinueWatching.findFirst({ where: { accountId, userId, showId: first.itemId } })
    if (dismissed) return null
  } catch { /* not dismissed as far as is known */ }
  return {
    item: {
      id: first.itemId,
      name: first.itemName,
      type: first.itemType,
      poster: first.poster || null,
      season: first.season ?? null,
      episode: first.episode ?? null,
      guessed: true,
    },
    videoId: first.videoId || null,
    lastPosition: first.lastPosition,
    totalDuration: first.totalDuration,
    reportedAtTimestamp: first.updatedAt.getTime(),
  }
}

async function mergeProxyNowPlaying(prisma, accountId, users, watchSessionNowPlaying, { isConfirming } = {}) {
  let proxySessions
  let recentlyClosedSessions
  try {
    // Only connections that are playing (proxyPlaying.js) - a source an app
    // warmed up is recorded, but isn't someone watching.
    proxySessions = (await prisma.proxyStreamSession.findMany({
      where: { accountId, isActive: true },
      orderBy: { startTime: 'desc' },
    })).filter(isPlayingConnection)
    // Also load streams the proxy recently finished. The proxy is
    // authoritative for content it carries: if it saw a stream and that
    // stream has ended, a native "still watching" entry for the same title is
    // a stale echo (native only learns of a session when the provider writes
    // a checkpoint - at stop, for Nuvio - and then holds it "active" for its
    // whole freshness window). Suppressing those keeps an exited stream from
    // lingering in Now Playing. Content the proxy NEVER carried (e.g. usenet
    // via newznab, which bypasses the proxy entirely) has no such signal, so
    // its native entry is left alone - native is the only truth for it.
    recentlyClosedSessions = (await prisma.proxyStreamSession.findMany({
      where: {
        accountId,
        isActive: false,
        endTime: { gte: new Date(Date.now() - RECENTLY_CLOSED_MS) },
      },
      orderBy: { endTime: 'desc' },
    })).filter(isPlayingConnection)
  } catch (error) {
    console.warn('[ProxyNowPlaying] Failed to fetch proxy sessions:', error.message)
    return watchSessionNowPlaying
  }

  // A "live" row is only as fresh as the last poll that worked. When the
  // monitor has not confirmed anything lately (AIOStreams unreachable, its
  // sign-in refused), those rows are not shown as playing - they would
  // otherwise sit there until the monitor recovered. Streams the proxy saw
  // end still count: that knowledge does not go stale.
  const confirming = typeof isConfirming === 'function'
    ? isConfirming(accountId)
    : require('./proxyStreamMonitor').isProxyMonitorConfirming(accountId)
  if (!confirming) proxySessions = []
  await nameFromSameFile(prisma, accountId, proxySessions)

  if (proxySessions.length === 0 && recentlyClosedSessions.length === 0) {
    return watchSessionNowPlaying
  }

  // Which managed user a client IP resolved to, the last time there was a
  // real signal for it (see disambiguateMatch below) - the smarter
  // tiebreaker for ambiguous same-email attributions, learned over time
  // instead of a fixed AIOSTREAMS_FALLBACK_USER_IDS order.
  let ipAffinityByIp = new Map()
  // Device claims: the admin's explicit "this IP is this person" - the
  // authoritative tier above every learned/guessed resolution below.
  let claimsByIp = new Map()
  try {
    const [affinityRows, claimRows] = await Promise.all([
      prisma.proxyUserIpAffinity.findMany({ where: { accountId } }),
      prisma.proxyDeviceClaim.findMany({ where: { accountId } }),
    ])
    ipAffinityByIp = new Map(affinityRows.map((r) => [r.clientIp, r.userId]))
    claimsByIp = new Map(claimRows.map((r) => [r.clientIp, r.userId]))
  } catch {} // tables may not exist yet on a very-first boot before db push runs

  const userByUsername = new Map(
    users.filter((u) => u.username).map((u) => [u.username.toLowerCase(), u])
  )
  // Secondary match: local-part of email (e.g. "someuser" from
  // "someuser@example.com"). Handles the common case where one AIOStreams
  // login covers multiple per-provider SlickSync profiles that share the same
  // email but have provider-specific usernames that don't match the AIOStreams
  // username at all.
  const userByEmailLocalPart = new Map(
    users
      .filter((u) => u.email && u.email.includes('@'))
      .map((u) => [u.email.split('@')[0].toLowerCase(), u])
  )
  // Every native entry a person has, not just one: someone can have the film
  // they just finished and the one they started both open, and the stream
  // has to be compared against each.
  const watchSessionsByUserId = new Map()
  for (const np of watchSessionNowPlaying) {
    if (!np.user || !np.user.id) continue
    if (!watchSessionsByUserId.has(np.user.id)) watchSessionsByUserId.set(np.user.id, [])
    watchSessionsByUserId.get(np.user.id).push(np)
  }

  const result = []
  // Tracks, per user, the normalized titles of proxy-covered streams - NOT
  // just which users have any active proxy row. A stale/unrelated active
  // proxy connection (AIOStreams keeps rows active up to 6h - see the
  // grouping comment below) or a debrid stream watched earlier must not
  // blank out a genuinely different, still-active WatchSession entry for
  // the same user (e.g. a usenet stream that never routes through the
  // proxy at all) - only the specific title the proxy is covering should
  // be suppressed from the WatchSession pass below.
  const coveredByUser = new Map()
  // Same idea, but for titles the proxy recently FINISHED carrying - used only
  // to suppress a native entry that's a stale echo of an already-ended stream.
  const recentlyClosedByUser = new Map()

  // Fallback: AIOStreams only has one login username, but a single person
  // can have multiple per-provider SlickSync profiles (e.g. one Stremio
  // profile, one Nuvio profile) that don't match that username at all.
  // AIOSTREAMS_FALLBACK_USER_IDS lists which SlickSync user IDs should
  // receive proxy-detected activity when the username lookup above finds
  // no match, rather than silently dropping it. Comma-separated, set in
  // this app's own .env.
  const fallbackUserIds = (process.env.AIOSTREAMS_FALLBACK_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const usersById = new Map(users.map((u) => [u.id, u]))

  // Returns { user, confident }. `confident` means this resolution came from
  // real evidence (a unique match, or a title match against a live native
  // session) rather than a guess - only confident resolutions get written
  // back into ipAffinityByIp, so a guess can never reinforce itself into a
  // permanent wrong answer.
  function disambiguateMatch(candidates, proxyRow, clientIp, confidentIfUnique, streamStart = null) {
    if (candidates.length <= 1) return { user: candidates[0] || null, confident: confidentIfUnique }

    // Device claim first: a human said outright whose device this is, which
    // outranks every inference below - including the title match, whose
    // whole job is guessing what a human could simply have told us.
    // Confident, so the affinity row aligns with the claim too.
    if (clientIp) {
      const claimedUserId = claimsByIp.get(clientIp)
      if (claimedUserId) {
        const claimed = candidates.find((u) => u.id === claimedUserId)
        if (claimed) return { user: claimed, confident: true }
      }
    }

    const described = describe(proxyRow)
    const titleMatch = candidates.find((u) =>
      (watchSessionsByUserId.get(u.id) || []).some((np) => pairMatches(described, np.item)))
    if (titleMatch) return { user: titleMatch, confident: true }

    // A Stremio app saves to the account the moment it opens something. Once
    // that library has been read since this stream began and nothing was
    // opened, the stream is not that app's. Two profiles of one person on one
    // home network share an address, so the address below can't tell them
    // apart - this can. A guess still, so never learned as affinity.
    if (streamStart) {
      const stremioSaves = require('./stremioSaves')
      const left = candidates.filter((u) => !(u.providerType === 'stremio' && stremioSaves.openedNothingSince(u.id, streamStart)))
      if (left.length === 1) return { user: left[0], confident: false }
      if (left.length > 1) candidates = left
    }

    // No title-match signal available (common while a stream is mid-playback
    // and native hasn't checkpointed yet - native only writes a session at
    // pause/stop). Next best guess: which candidate this exact client IP
    // resolved to the last time there WAS a real signal - most households
    // have one device per person on a fairly stable local IP, so this beats
    // a fixed id order without needing a fresh confirmation every time.
    if (clientIp) {
      const affinityUserId = ipAffinityByIp.get(clientIp)
      if (affinityUserId) {
        const affinityMatch = candidates.find((u) => u.id === affinityUserId)
        if (affinityMatch) return { user: affinityMatch, confident: false }
      }
    }

    // No affinity learned for this IP yet either. Use the fallback list's
    // order as a last-resort tiebreaker: whichever candidate appears
    // earliest in AIOSTREAMS_FALLBACK_USER_IDS wins, rather than picking
    // candidates[0] in arbitrary database row order. Not confident - this is
    // exactly the guess the affinity tier above exists to eventually replace.
    if (fallbackUserIds.length > 0) {
      const byFallbackOrder = candidates
        .map((u) => ({ u, rank: fallbackUserIds.indexOf(u.id) }))
        .filter((c) => c.rank !== -1)
        .sort((a, b) => a.rank - b.rank)
      if (byFallbackOrder.length > 0) return { user: byFallbackOrder[0].u, confident: false }
    }

    return { user: candidates[0], confident: false }
  }

  // Group active proxy rows by normalized title before attributing them.
  // Seeking/rewinding creates a new connection (different byte-range
  // request) while the old one sometimes lingers as "active" - AIOStreams
  // keeps stale connections active up to 6h unless explicitly told the
  // request ended. Without grouping, the old and new rows for the SAME
  // real viewing session could get disambiguated to two DIFFERENT
  // profiles independently, showing as a split/duplicate entry. Grouping
  // ensures every row for one title gets the same single attribution.
  // Rows that matched the same real title are one group whatever their
  // filenames said - a viewer who switched from one release of a film to
  // another mid-way, an Italian-named release next to an English one, is
  // one person watching one thing.
  const groupedByTitle = new Map()
  for (const proxy of proxySessions) {
    const key = proxy.metadataItemId || normalizeTitle(proxyDisplayTitle(proxy)) || proxy.url
    if (!groupedByTitle.has(key)) groupedByTitle.set(key, [])
    groupedByTitle.get(key).push(proxy)
  }
  // Titles the streams with a readable name are showing: a stream named by a
  // hash is never one of those.
  const namedStreams = proxySessions.filter((p) => !hasNoReadableName(p)).map(describe)
  const takenElsewhere = (item) => !!item && namedStreams.some((d) => pairMatches(d, item))
  // Streams from an address that isn't the household's: their own card as
  // "Unknown device", never anyone's title, saved spot or address.
  const unknownByIp = await require('./unknownDevices').unknownAddresses(
    prisma, accountId, [...proxySessions, ...recentlyClosedSessions].map((p) => p.clientIp))
  const fromUnknownDevice = (rows) => rows.length > 0 && rows.every((p) => unknownByIp.has(p.clientIp))

  for (const group of groupedByTitle.values()) {
    // Use the most recently active row in the group as the representative
    // for display fields (poster, displayName, liveness) - the freshest one
    // is most likely the real current connection, not a stale leftover.
    const representative = group.reduce((latest, p) =>
      p.lastSeenAt > latest.lastSeenAt ? p : latest
    )
    // Earliest startTime across the whole group is used for the reported
    // watch duration - a seek creates a new connection with a new (later)
    // startTime, and using the representative's own startTime alone would
    // make "Watching for Xm" reset toward 0 after every seek instead of
    // counting continuously from when viewing actually began. The
    // representative's own startTime is kept too (lastConnectionStartTime,
    // below) rather than discarded, in case a future UI wants to show
    // something like "resumed 2m ago" alongside the total duration.
    const earliestStartTime = group.reduce((earliest, p) =>
      p.startTime < earliest ? p.startTime : earliest
    , representative.startTime)

    // Most recent poll cycle that reconfirmed ANY connection in this group is
    // still in AIOStreams' own active-connection list - see the elapsedSeconds
    // comment below for why this, not lastSeenAt, is the freeze basis.
    const mostRecentPollConfirmation = group.reduce((latest, p) =>
      p.updatedAt > latest ? p.updatedAt : latest
    , representative.updatedAt)

    // Every connection of this viewing is from an address that isn't theirs.
    const unknownDevice = fromUnknownDevice(group) ? unknownByIp.get(representative.clientIp) : null

    let candidates = []
    // True only when `candidates` came from a genuinely unique match
    // (username or email), not an arbitrary configured list - a fallback
    // list that happens to resolve to exactly one valid id is still just a
    // guess, not evidence, and must not be recorded as confirmed affinity.
    let candidatesAreRealMatch = false
    const aiostreamsUserLower = (representative.aiostreamsUser || '').toLowerCase()
    const directMatch = userByUsername.get(aiostreamsUserLower)
    const emailMatch = userByEmailLocalPart.get(aiostreamsUserLower)

    if (directMatch) {
      candidates = [directMatch]
      candidatesAreRealMatch = true
    } else if (emailMatch) {
      // One AIOStreams login, multiple per-provider profiles sharing an
      // email - matched by email local-part rather than username.
      candidates = users.filter(
        (u) => u.email && u.email.split('@')[0].toLowerCase() === aiostreamsUserLower
      )
      candidatesAreRealMatch = true
    } else if (fallbackUserIds.length > 0) {
      candidates = fallbackUserIds
        .map((id) => usersById.get(id))
        .filter(Boolean)
    }

    // Unless the login's username names one person, it only says whose login
    // it is (the profiles sharing its email) or guesses (the fallback list).
    // A person's own app reporting this title says who is watching, someone
    // those don't name included (a person signed in to an AIOStreams or
    // Jellyfin server through the same login) - otherwise the stream showed
    // as a second card under one of those profiles next to the app's own
    // card. Never learned as affinity: the address is the household's, the
    // report is about this one viewing.
    const described = describe(representative)
    let reported = null
    let pausedReport = null
    // The app's own live entry for a stream with no readable name.
    let unnamedReport = null
    if (!directMatch && !unknownDevice) {
      // A name to compare by, or - for a stream named by a hash - the time:
      // an app's viewing that began or reported during this stream, from
      // someone whose playback goes through the AIOStreams proxy (see
      // borrowForOpaqueStream).
      const nameUnknown = hasNoReadableName(representative)
      const reporters = []
      for (const u of users) {
        const theirs = (watchSessionsByUserId.get(u.id) || []).filter((np) => APP_REPORTED.has(np.source))
        if (!nameUnknown) {
          if (theirs.some((np) => pairMatches(described, np.item))) reporters.push({ u, np: null })
        } else if (playsThroughAiostreams(u)) {
          const np = borrowForOpaqueStream(theirs.filter((e) => !takenElsewhere(e.item)), earliestStartTime)
          if (np) reporters.push({ u, np })
        }
      }
      if (reporters.length === 1) {
        reported = reporters[0].u
        unnamedReport = reporters[0].np
      }
      const candidateHasIt = candidates.some((u) => {
        const theirs = watchSessionsByUserId.get(u.id) || []
        return nameUnknown ? !!borrowForOpaqueStream(theirs, earliestStartTime) : theirs.some((np) => pairMatches(described, np.item))
      })
      // Nobody's app is reporting it right now: someone whose Jellyfin-type
      // app reported it during this stream and went quiet has paused it -
      // or is still playing, when the stream kept reading long after.
      if (!reporters.length && !candidateHasIt) {
        pausedReport = await pausedOnJellyfin(prisma, accountId, users, described, earliestStartTime, { nameUnknown, takenElsewhere })
        reported = pausedReport ? usersById.get(pausedReport.userId) || null : null
        if (!reported) pausedReport = null
        if (pausedReport && representative.lastSeenAt.getTime() > pausedReport.reportedAtTimestamp + APP_QUIET_STILL_PLAYING_MS) {
          // Counted on from the app's last word, as an estimate.
          pausedReport = { ...pausedReport, paused: false, positionAt: pausedReport.reportedAtTimestamp, stillPlaying: true }
        }
      }
    }

    if (!unknownDevice && candidates.length === 0 && !reported) continue // no direct match and no usable fallback - skip rather than guess

    const { user, confident } = unknownDevice
      ? { user: unknownDeviceUser(representative.clientIp), confident: false }
      : reported
      ? { user: reported, confident: false }
      : disambiguateMatch(candidates, representative, representative.clientIp, candidatesAreRealMatch, earliestStartTime)
    if (!user) continue

    // Learn from this resolution for next time - only when it's real
    // evidence, not a guess (see disambiguateMatch's own comment on why).
    if (confident && representative.clientIp) {
      // Checked against ipAffinityByIp's initial snapshot (loaded once above,
      // before this loop) - an IP this account has never confidently
      // resolved before, for ANY user, streaming for the first time. Fired
      // BEFORE the upsert below (which would otherwise make every later
      // check in this same poll see it as already-known) and the map is
      // updated immediately after so a second representative sharing this
      // IP later in the same poll doesn't fire twice.
      if (!ipAffinityByIp.has(representative.clientIp)) {
        ipAffinityByIp.set(representative.clientIp, user.id)
        // Two requests building this list at once both read the address as
        // unknown; say it once.
        const announceKey = `${accountId}:${representative.clientIp}`
        if (!announcedDevices.has(announceKey)) {
          announcedDevices.add(announceKey)
          notifyNewDevice(prisma, accountId, user, representative.clientIp).catch(() => {})
        }
      }
      prisma.proxyUserIpAffinity.upsert({
        where: { accountId_clientIp: { accountId, clientIp: representative.clientIp } },
        create: { accountId, clientIp: representative.clientIp, userId: user.id },
        update: { userId: user.id, confirmedAt: new Date() },
      }).catch(() => {}) // best-effort, never blocks building the Now Playing list
    }

    if (!coveredByUser.has(user.id)) coveredByUser.set(user.id, [])
    coveredByUser.get(user.id).push(described)
    const theirSessions = watchSessionsByUserId.get(user.id) || []
    // Only borrow a WatchSession's item/videoId if it is about the same
    // title the proxy detected - a session of theirs about something else
    // (the film they just finished, a sequel's original) must not be shown
    // as if it were the proxied content. User identity (avatar/username/
    // email) is about the person, not the content, so any of their entries
    // can supply it.
    let existing = theirSessions.find((np) => pairMatches(described, np.item)) || pausedReport || unnamedReport
    // A stream whose only name is an opaque id (a usenet or cache hash the
    // lookup could not match) can never match by title. Native may still be
    // showing THIS viewing under its real name - borrow it only when exactly
    // one of their sessions is evidently this one (see borrowForOpaqueStream).
    // Otherwise the card says the title is not known yet; it never prints the id.
    const titlePending = !existing && !representative.metadataItemId && !representative.metadataName &&
      isOpaqueStreamName(proxyDisplayTitle(representative))
    if (titlePending) {
      existing = borrowForOpaqueStream(theirSessions, earliestStartTime)
      // Nothing from the app yet: the title they were partway through.
      if (!existing && !unknownDevice) existing = await guessResumedTitle(prisma, accountId, user.id, earliestStartTime)
      if (existing) {
        // The native entry is now this card; it must not also be listed below.
        coveredByUser.get(user.id).push({ id: existing.item.id || null, titles: [existing.item.name].filter(Boolean) })
      }
    }
    // The player itself said this - Stremio's player events
    // (utils/stremioAddonEvents.js), a Jellyfin-type server's sessions list
    // (utils/jellyfinLive.js): its real position and its pause outrank a
    // stream the proxy can only see is open. That row stays as it is, in the
    // loop below.
    if (PLAYER_OWNS_CARD.has(existing?.source)) continue
    // Its saves to the account say the same, a little later (stremioSaves.js).
    if (existing?.source === 'stremio-saves') {
      existing.carriedByProxy = true
      continue
    }
    const existingTitleMatches = !!existing
    const nuvioPause = nuvioPausedAt(existing, earliestStartTime.getTime(), representative.lastSeenAt.getTime())
    // A matched show's episode, read from the stream's name: the card says
    // "Season 2, Episode 6" and gets the episode's name like any other
    // (nowPlayingEstimate.js), before the app itself reports the viewing.
    const episode = titlePending ? null : proxyEpisode(representative)

    result.push({
      user: theirSessions[0]?.user ?? {
        id: user.id,
        username: user.username || user.email,
        email: user.email,
        colorIndex: user.colorIndex || 0,
        avatarUrl: user.avatarUrl || null,
        useGravatar: user.useGravatar ?? false,
      },
      item: existingTitleMatches ? existing.item : {
        // The matched title's id, type and name where the lookup found one.
        id: representative.metadataItemId || null,
        name: titlePending ? TITLE_PENDING_NAME : (proxyDisplayTitle(representative) || 'Unknown'),
        type: representative.metadataItemType || null,
        year: titlePending ? null : (((representative.displayName || '').match(/\((\d{4})\)\s*$/) || [])[1] || null),
        ...(titlePending ? { titlePending: true } : {}),
        poster: titlePending ? null : (representative.posterUrl || null),
        season: episode ? episode.season : null,
        episode: episode ? episode.episode : null,
      },
      videoId: existingTitleMatches ? existing.videoId : null,
      // Same borrow-if-same-title rule as item/videoId above - the proxy
      // itself has no semantic playback position (it only sees byte-range
      // requests), so this is native's data riding along on the proxy's
      // liveness signal, not something the proxy actually knows.
      lastPosition: existingTitleMatches ? (existing.lastPosition ?? null) : null,
      totalDuration: existingTitleMatches ? (existing.totalDuration ?? null) : null,
      // When playback stood at lastPosition: the checkpoint's own time, or the
      // stream's start if it began after that. The card adds the time played
      // since, as "About 19:04 of 1:35:50", while the stream is live.
      // A live report that already moved its position on says when it stood
      // there (positionAt); counting from its report time as well would add
      // the time since twice. Paused: it stands still.
      positionAt: existing?.paused === true || nuvioPause != null || !existingTitleMatches || typeof existing.lastPosition !== 'number'
        ? null
        : typeof existing.positionAt === 'number'
          ? existing.positionAt
          : typeof existing.reportedAtTimestamp === 'number'
            ? Math.max(existing.reportedAtTimestamp, earliestStartTime.getTime())
            : null,
      // Their app saved it at a pause and has said nothing since (pausedOnJellyfin).
      ...(pausedReport?.paused ? { paused: true } : {}),
      // Their Nuvio app saved the spot during this stream and it has not read on since.
      ...(nuvioPause != null ? { paused: true, pausedAtTimestamp: nuvioPause } : {}),
      // A guessed title's position is its last checkpoint plus the time played
      // since; so is one whose app went quiet while the stream played on.
      ...(existing?.item?.guessed || pausedReport?.stillPlaying ? { positionEstimated: true } : {}),
      ...(existingTitleMatches && existing.stremioAppUrl ? { stremioAppUrl: existing.stremioAppUrl, nuvioAppUrl: existing.nuvioAppUrl } : {}),
      // Proxy startTime/liveness is the authoritative signal here, not
      // whatever the WatchSession entry (if any) happened to record.
      watchedAt: earliestStartTime.toISOString(),
      watchedAtTimestamp: earliestStartTime.getTime(),
      startTime: earliestStartTime,
      // Most recent connection's own start time (e.g. when the last seek
      // happened) - kept separately, not used for duration display.
      lastConnectionStartTime: representative.startTime.toISOString(),
      // A "possibly paused" label was tried here and pulled (2026-07-29,
      // same day) - confirmed against real usage that a fast debrid
      // connection (TorBox) routinely front-loads an entire file within
      // seconds, so the request-cadence signal it was based on reads as
      // "stale" for nearly this account's ENTIRE runtime on every normal
      // play, not just real pauses. A label that's wrong by default is
      // worse than no label - removed rather than left showing a
      // confidently incorrect guess.
      lastActivityAt: representative.lastSeenAt.toISOString(),
      lastActivityAtTimestamp: representative.lastSeenAt.getTime(),
      // When this stream was last reconfirmed live (the poll cycle that
      // found it still open) - what the "Live - updated 8 s ago" label on the
      // cards counts from. Display only; nothing here merges on it.
      // A paused card counts from the pause instead ("Paused · 3 min ago").
      reportedAtTimestamp: pausedReport?.paused ? pausedReport.reportedAtTimestamp : nuvioPause != null ? nuvioPause : mostRecentPollConfirmation.getTime(),
      // Elapsed time we can actually stand behind, in seconds - real
      // wall-clock elapsed while the connection is confirmed live, but
      // frozen once we can no longer confirm that rather than continuing to
      // climb off raw wall-clock forever (same root cause as the label
      // above: no way to confirm real activity once requests stop; the
      // honest fix for a NUMBER is to stop advancing it, not to keep
      // incrementing a figure we can no longer vouch for - confirmed real
      // case: a session showed "Watching for 49m" and climbing well after
      // the stream had already been exited, so proxy startTime alone is not
      // a safe basis for an ever-increasing duration display).
      //
      // The freeze basis is mostRecentPollConfirmation (this row's updatedAt,
      // bumped every ~30s poll cycle for as long as AIOStreams' OWN stats
      // still list the connection as active), NOT lastSeenAt (the last
      // actual application-level request). Confirmed real case 2026-07-30: a
      // StremThru/TorBox 4K stream hit lastSeenAt exactly once, ~0.8s after
      // startTime (3 requests, then the player streamed the rest of a
      // 20+ minute watch straight from TorBox's own CDN with zero further
      // proxy traffic) - lastSeenAt froze the display at "~3m" for the
      // entire watch despite proxyStreamMonitor.js's own 30s poll
      // continuing to confirm, cycle after cycle, that AIOStreams still had
      // this exact connection open. updatedAt reflects that ongoing
      // reconfirmation; lastSeenAt only reflects request cadence, which this
      // debrid pattern has none of after the first second. This still can't
      // reintroduce the "climbing after exit" bug above: the moment
      // AIOStreams actually drops the connection, proxyStreamMonitor.js
      // stops touching the row (see toClose in that file), updatedAt stops
      // advancing right along with it, and the row is closed outright
      // shortly after - same safety property as before, just anchored to a
      // signal that doesn't go stale within the first second of a fast
      // debrid stream.
      elapsedSeconds: Math.max(0, Math.floor(
        (Math.min(Date.now(), mostRecentPollConfirmation.getTime() + PAUSED_STALE_MS) - earliestStartTime.getTime()) / 1000
      )),
      // True once elapsedSeconds above has stopped advancing (no poll
      // reconfirmation for PAUSED_STALE_MS) - lets the UI stop ticking a
      // frozen number live instead of implying it's still counting up.
      elapsedFrozen: (Date.now() - mostRecentPollConfirmation.getTime()) > PAUSED_STALE_MS,
      source: 'aiostreams-proxy',
      // What the card's "Who is this?" shows (when it was first seen, how much it watched).
      ...(unknownDevice ? { unknownDevice } : {}),
    })
  }

  // Titles the proxy recently FINISHED carrying, per user. A native entry for
  // one of these is a stale echo of a stream the proxy knows already ended -
  // drop it so an exited stream doesn't linger in Now Playing for the length
  // of native's freshness window.
  for (const closed of recentlyClosedSessions) {
    // A stranger's stream ending says nothing about the household's own viewings.
    if (unknownByIp.has(closed.clientIp)) continue
    const aiostreamsUserLower = (closed.aiostreamsUser || '').toLowerCase()
    let candidates = []
    const directMatch = userByUsername.get(aiostreamsUserLower)
    const emailMatch = userByEmailLocalPart.get(aiostreamsUserLower)
    if (directMatch) {
      candidates = [directMatch]
    } else if (emailMatch) {
      candidates = users.filter(
        (u) => u.email && u.email.split('@')[0].toLowerCase() === aiostreamsUserLower
      )
    } else if (fallbackUserIds.length > 0) {
      candidates = fallbackUserIds.map((id) => usersById.get(id)).filter(Boolean)
    }
    // A closed stream can't be disambiguated by a live title match, so mark
    // the title as recently-carried for every candidate this login maps to.
    // That's deliberate: it only ever suppresses a native entry for THAT
    // exact title, which the proxy has confirmed ended.
    for (const candidate of candidates) {
      if (!recentlyClosedByUser.has(candidate.id)) recentlyClosedByUser.set(candidate.id, [])
      recentlyClosedByUser.get(candidate.id).push(describe(closed))
    }
  }

  for (const np of watchSessionNowPlaying) {
    const uid = np.user && np.user.id
    const active = uid ? coveredByUser.get(uid) : null
    const ended = uid ? recentlyClosedByUser.get(uid) : null

    // Superseded when the proxy is currently carrying this title (the proxy
    // entry above replaces it), or recently finished carrying it (stale echo).
    const matches = (streams) => !!streams && streams.some((d) => pairMatches(d, np.item))
    const isSuperseded = np.source === 'stremio-saves'
      ? matches(ended) && !matches(active)
      : !PLAYER_OWNS_CARD.has(np.source) && (matches(active) || matches(ended))
    if (!isSuperseded) result.push(np)
  }

  return result
}

// New-device alert - same push+bell pattern as every other notifyOn* type
// (see pushNotifications.js's notifyPushForType), gated on its own
// 'notifyOnNewDevice' toggle. Fires the first time this account's proxy
// pipeline confidently resolves a clientIp it's never seen before to a
// user - see the call site's comment for exactly what "confident" and
// "never seen before" mean here.
async function notifyNewDevice(prisma, accountId, user, clientIp) {
  try {
    const { notifyPushForType } = require('./pushNotifications')
    await notifyPushForType(prisma, accountId, 'notifyOnNewDevice', {
      title: '📱 New device detected',
      body: `${user.username || 'A user'}'s stream was just seen from an IP we haven't confirmed before (${clientIp}) - worth checking if that's expected.`,
      icon: '/android-chrome-192x192.png',
      url: `/users/${user.id}`,
    })
  } catch {}
}

module.exports = { mergeProxyNowPlaying, guessResumedTitle, nameFromSameFile }
