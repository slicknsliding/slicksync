/**
 * Continue Watching - for each show a user has partway watched, finds the
 * next unwatched episode using Cinemeta's full episode list, and builds a
 * deep link to resume it in the provider app.
 *
 * Stremio has a well-established deep-link URL scheme (stremio:///detail/...)
 * that opens the app directly to a specific episode, with a web.stremio.com
 * fallback for anyone without the app installed.
 *
 * Nuvio's own format was confirmed by reading NuvioMedia/NuvioDesktop's
 * source directly (composeApp/src/commonMain/kotlin/com/nuvio/app/core/
 * deeplink/AppUrlBridge.kt, buildMetaDeepLinkUrl) rather than guessed at -
 * the app registers nuvio:// on Windows (Nuvio Desktop 0.1.11-alpha+) and
 * its parser accepts nuvio://meta?type={movie|series}&id={imdbId}. Unlike
 * Stremio's link, that format has no season/episode parameter at all, so it
 * can only open the show's own page, not a specific episode - still a real
 * improvement over the IMDb-only fallback used before this was confirmed.
 */

const { fetchMetadata } = require('./notify')
const { buildStremioLinks, buildNuvioAppUrl } = require('./appLinks')
const { profileName, latestProfileLabels } = require('./profileLabels')
const { latestMarks, markWins } = require('./watchedMarks')
const { airedAt, resolveAccountTimezone } = require('./dateUtils')

const isStremio = (providerType) => (providerType || 'stremio') === 'stremio'

/** A Nuvio or Stremio card's profile: the one its history row says watched that title. */
function profileOf(user, row) {
  const name = user.providerType === 'nuvio' || isStremio(user.providerType) ? profileName(row.profileLabel) : null
  return name ? { profileLabel: name } : {}
}

/**
 * Given the season/episode of the last-watched episode and the show's full
 * sorted episode list, finds the next one in watch order. Returns null if
 * the last watched episode IS the last known episode (caught up / waiting
 * on the next season).
 */
function findNextEpisode(allEpisodes, lastSeason, lastEpisode) {
  if (!Array.isArray(allEpisodes) || allEpisodes.length === 0) return null

  const lastIndex = allEpisodes.findIndex((e) => e.season === lastSeason && e.episode === lastEpisode)
  if (lastIndex === -1 || lastIndex === allEpisodes.length - 1) return null

  return allEpisodes[lastIndex + 1]
}

/**
 * An episode whose air date is still ahead is not out. Its air time decides;
 * a date with no time is out when that day starts where the account is
 * (dateUtils.airedAt). No date at all counts as aired - better offered than lost.
 */
function hasAired(episode, now = Date.now(), timeZone) {
  const at = airedAt(episode?.released, timeZone)
  return at === null || at <= now
}

// Minimum position (2 min in) and completion ceiling (92%) for a session to
// count as "partway through" - below the floor is a barely-started click
// that would be noise to resume, above the ceiling is close enough to done
// that the next episode is what the person actually wants (the same ballpark
// thresholds streaming apps themselves use for their own resume rows).
// lastPosition/totalDuration come from WatchSession, which records them from
// state.timeOffset/state.duration only - the position field that's bounded
// by the item's own runtime and safe to read at a point in time (see
// docs/DEVELOPMENT.md on timeOffset vs overallTimeWatched; overallTimeWatched is
// never used here).
const RESUME_MIN_POSITION_MS = 2 * 60 * 1000
const RESUME_MAX_RATIO = 0.92

/**
 * Places an episode number that the show's episode list doesn't contain.
 *
 * Anime is the reason this exists. Players, addons and release groups very
 * often count anime by ABSOLUTE episode number - episode 137 - while
 * Cinemeta lists the same show in seasons, where that episode is S7E12. The
 * watched pair then matches nothing in allEpisodes, findNextEpisode gives
 * up, and the show silently disappears out of Continue Watching. Someone
 * mid-way through a long-running anime just stops seeing it, with nothing
 * to explain why.
 *
 * The conversion is arithmetic on the show's OWN episode list: absolute
 * episode N is the Nth episode in broadcast order, which is exactly what
 * that list is once specials (season 0) are excluded - fetchMetadata
 * already drops those. AniList was the obvious source here and is wrong for
 * it: utils/anilist.js can only walk one hop of the prequel/sequel graph
 * from whichever entry a title search matched, so its chain is partial and
 * its season NUMBERS are positions in that partial chain - measured live,
 * absolute 30 of Attack on Titan came back as S3E3 when the honest answer
 * is S2E5. A wrong season here would resume someone on an episode they
 * have not reached, which is worse than the show being missing.
 *
 * The gate is deliberately narrow, because a pair missing from the list can
 * also just be bad data on a normal show, and shifting THAT onto some other
 * episode would be its own bug:
 *   - the record says season 1, which is how absolute numbering always
 *     arrives (nothing reports "season 4, episode 137"),
 *   - the show is animation, per its own genres,
 *   - it has more than one season, and the number is past the end of the
 *     first one - below that, absolute and per-season numbering agree and
 *     there is nothing to convert,
 *   - the number is within the total episode count.
 * Anything else returns null and the show stays out of the row.
 */
function placeAbsoluteEpisode(metadata, season, episode) {
  const abs = Number(episode)
  if (season !== 1 || !Number.isInteger(abs) || abs < 1) return null

  const genres = Array.isArray(metadata?.genres) ? metadata.genres : []
  if (!genres.some((g) => String(g).toLowerCase() === 'animation')) return null

  const ordered = [...(metadata?.allEpisodes || [])]
    .filter((e) => Number.isInteger(e?.season) && Number.isInteger(e?.episode) && e.season > 0)
    .sort((a, b) => (a.season - b.season) || (a.episode - b.episode))
  if (ordered.length === 0 || abs > ordered.length) return null

  const seasons = new Set(ordered.map((e) => e.season))
  if (seasons.size < 2) return null
  const firstSeasonCount = ordered.filter((e) => e.season === ordered[0].season).length
  if (abs <= firstSeasonCount) return null

  const placed = ordered[abs - 1]
  return placed ? { season: placed.season, episode: placed.episode } : null
}

/**
 * Reads how far through an item's most recent viewing the user got, from
 * that item's WatchSession row. Returns { inProgress, progressPercent } -
 * inProgress false when there's no session, no usable position data, or the
 * position falls outside the resume window above. For series, the session
 * must be for the SAME episode as `videoId` (WatchSession is one reused row
 * per show, so its lastPosition belongs to whatever episode videoId says).
 */
function resumeStateOf(session, videoId) {
  if (!session || !session.lastPosition || !session.totalDuration) {
    return { inProgress: false, progressPercent: null }
  }
  if (videoId && session.videoId !== videoId) {
    return { inProgress: false, progressPercent: null }
  }

  const ratio = session.lastPosition / session.totalDuration
  const inProgress = session.lastPosition >= RESUME_MIN_POSITION_MS && ratio < RESUME_MAX_RATIO
  return {
    inProgress,
    progressPercent: Math.round(ratio * 100),
    remainingMinutes: Math.max(1, Math.round((session.totalDuration - session.lastPosition) / 60000)),
    // Where they stopped and how long it is, for the card's "Stopped at 54:00 of 1:00:00".
    positionMs: session.lastPosition,
    durationMs: session.totalDuration
  }
}

// Where each person left off, for many titles at once: rows of
// { userId, itemId, videoId }, answered in the same order. One read per few
// hundred titles. It used to be one findUnique per title, which Prisma folds
// into a single query with an OR term per title - every movie anyone watched
// in the last 120 days, so on a big household thousands of terms that SQLite
// took 50 seconds over (measured: 4,000 movies, 49.5 s for that one query).
const RESUME_READ_CHUNK = 500
async function getResumeStates(prisma, accountId, rows) {
  const sessions = new Map()
  const keyOf = (userId, itemId) => `${userId}\u0000${itemId}`
  const userIds = [...new Set(rows.map((r) => r.userId))]
  const itemIds = [...new Set(rows.map((r) => r.itemId))]
  try {
    for (let i = 0; i < itemIds.length; i += RESUME_READ_CHUNK) {
      const found = await prisma.watchSession.findMany({
        where: { accountId, userId: { in: userIds }, itemId: { in: itemIds.slice(i, i + RESUME_READ_CHUNK) } },
        select: { userId: true, itemId: true, videoId: true, season: true, episode: true, startTime: true, lastPosition: true, totalDuration: true }
      })
      for (const s of found) sessions.set(keyOf(s.userId, s.itemId), s)
    }
  } catch {
    return rows.map(() => ({ inProgress: false, progressPercent: null }))
  }
  const cleared = await clearedResumes(prisma, accountId, [...sessions.values()])
  return rows.map((r) => {
    const s = sessions.get(keyOf(r.userId, r.itemId))
    // Removed from Continue Watching in an AIOStreams app: not resumed, and
    // not finished either - a show stays on that episode.
    if (s && cleared.has(s) && (!r.videoId || s.videoId === r.videoId)) return { inProgress: false, progressPercent: null, cleared: true }
    return resumeStateOf(s, r.videoId)
  })
}

// ---------------------------------------------------------------------------
// Resume points cleared in an AIOStreams app
//
// "Remove from Continue Watching" in an app on AIOStreams sends a dismissal
// (utils/watchState.js), and the protocol asks for the resume point to be
// cleared and nothing else: what was watched stays watched. The position
// itself belongs to the person's other apps' record (WatchSession, written by
// the library poll), so it is not touched; each place that reads a resume
// point from it - this row, SlickTrax's row, what AIOStreams reads back, the
// episode picker - leaves it out instead. A viewing of that video that starts
// afterwards brings its resume point back, and the clearing is forgotten.

const CLEARED_RESUME_DAYS = 120 // Continue Watching's own window

/** Whether a clearing is for this session's video: the movie, or that episode. */
function sameVideo(d, s) {
  if (d.videoId === d.itemId) return !s.videoId || s.videoId === s.itemId
  if (s.videoId && s.videoId === d.videoId) return true
  return d.season != null && d.episode != null && s.season === d.season && s.episode === d.episode
}

/**
 * Which of these WatchSession rows hold a resume point that was cleared since
 * (rows need userId, itemId, videoId, season, episode, startTime). A Set of
 * the rows themselves.
 */
async function clearedResumes(prisma, accountId, sessions) {
  const out = new Set()
  const held = sessions.filter((s) => s && s.lastPosition)
  if (!held.length || !prisma.resumeDismissal?.findMany) return out
  let rows
  try {
    rows = await prisma.resumeDismissal.findMany({
      where: { accountId: accountId || 'default', userId: { in: [...new Set(held.map((s) => s.userId))] }, itemId: { in: [...new Set(held.map((s) => s.itemId))] } },
    })
  } catch { return out }
  if (!rows.length) return out
  const over = []
  for (const s of held) {
    const d = rows.find((r) => r.userId === s.userId && r.itemId === s.itemId && sameVideo(r, s))
    if (!d) continue
    const startedAt = s.startTime ? new Date(s.startTime).getTime() : 0
    // A viewing stays open a while after it stops, so playing it again
    // straight away carries on the same row: its position moving from where
    // it was cleared counts as a new viewing too.
    const moved = d.position != null && s.lastPosition != null && Number(s.lastPosition) !== Number(d.position)
    if (startedAt > new Date(d.at).getTime() || moved) over.push(d.id)
    else out.add(s)
  }
  if (over.length) prisma.resumeDismissal.deleteMany({ where: { id: { in: over } } }).catch(() => {})
  return out
}

/** Record that someone cleared a video's resume point in an AIOStreams app, at `at`. */
async function clearResume(prisma, accountId, userId, { itemId, videoId, season = null, episode = null, at = new Date() }) {
  const accountIdValue = accountId || 'default'
  // Where it was cleared, so playing it again before that viewing closes can
  // be told apart from the row merely being written again (clearedResumes).
  let position = null
  try {
    const [s] = await prisma.watchSession.findMany({ where: { accountId: accountIdValue, userId, itemId }, select: { itemId: true, videoId: true, season: true, episode: true, lastPosition: true }, take: 1 })
    if (s && s.lastPosition != null && sameVideo({ itemId, videoId, season, episode }, s)) position = s.lastPosition
  } catch { /* the start time alone still decides */ }
  await prisma.resumeDismissal.upsert({
    where: { accountId_userId_videoId: { accountId: accountIdValue, userId, videoId } },
    create: { accountId: accountIdValue, userId, itemId, videoId, season, episode, at, position },
    update: { itemId, season, episode, at, position },
  })
  invalidateContinueWatching(accountIdValue)
  // Past Continue Watching's window there is nothing left to resume.
  prisma.resumeDismissal.deleteMany({ where: { accountId: accountIdValue, userId, at: { lt: new Date(Date.now() - CLEARED_RESUME_DAYS * 86400000) } } }).catch(() => {})
}

/**
 * Builds the Continue Watching list for an account: one entry per show with
 * a computable next episode, most-recently-watched shows first, capped to
 * `limit`.
 */
// The dashboard asks for this on every open and it costs a few hundred
// milliseconds each time: each candidate show's episode list is fetched and
// the next episode recomputed, even when nothing has been watched since the
// last call a minute ago. Answers are kept for thirty seconds per account,
// and dropped the moment anything that changes them happens - a stream
// starting or stopping (via the live-events bus), a dismissal, an unbury,
// a wipe - so the row is never stale in a way anyone could notice.
const CW_MEMO_TTL_MS = 30 * 1000
const cwMemo = new Map()
const cwBuilding = new Map()

function invalidateContinueWatching(accountId) {
  const prefix = `${accountId || 'default'}:`
  for (const key of cwMemo.keys()) if (key.startsWith(prefix)) cwMemo.delete(key)
  // A computation already under way read the old rows: not kept, not shared.
  for (const key of cwBuilding.keys()) if (key.startsWith(prefix)) cwBuilding.delete(key)
  // What changes this row changes a person's own Activity too.
  require('./memberHistoryCache').clearMemberHistory(accountId)
}

// `userId` narrows the row to one person - their own portal Home. It is part of
// the key (so one person's row is never handed to another) and is applied to
// the history read itself, before the limit: capped afterwards, a quiet
// member's row would be whatever of the household's newest shows happened to
// be theirs, usually nothing.
async function getContinueWatching(prisma, accountId, limit = 8, { userId = null } = {}) {
  const key = `${accountId || 'default'}:${limit}${userId ? `:u:${userId}` : ''}`
  const hit = cwMemo.get(key)
  if (hit && Date.now() - hit.at < CW_MEMO_TTL_MS) return hit.value
  // Several screens opening at once share one computation.
  if (cwBuilding.has(key)) return cwBuilding.get(key)
  const promise = computeContinueWatching(prisma, accountId, limit, userId)
    .then((value) => { if (cwBuilding.get(key) === promise) cwMemo.set(key, { at: Date.now(), value }); return value })
    .finally(() => { if (cwBuilding.get(key) === promise) cwBuilding.delete(key) })
  cwBuilding.set(key, promise)
  return promise
}

async function computeContinueWatching(prisma, accountId, limit = 8, onlyUserId = null) {
  const accountIdValue = accountId || 'default'
  const ofPerson = onlyUserId ? { userId: onlyUserId } : {}
  const { resolveOmdbKeyForAccount } = require('./listImport')
  const omdbApiKey = await resolveOmdbKeyForAccount(prisma, accountIdValue)
  const timeZone = await resolveAccountTimezone(prisma, accountIdValue)

  // Most recently watched episode per (userId, showId) - fetch a reasonable
  // recent window and reduce in JS rather than fighting SQLite/Prisma
  // groupBy for "latest row per group with full columns".
  const since = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000) // 120 days
  const rows = await prisma.episodeWatchHistory.findMany({
    where: { accountId: accountIdValue, ...ofPerson, watchedAt: { gte: since } },
    orderBy: { watchedAt: 'desc' }
  })

  const latestPerShow = new Map()
  for (const row of rows) {
    const key = `${row.userId}:${row.showId}`
    if (!latestPerShow.has(key)) latestPerShow.set(key, row)
  }

  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
    select: { id: true, username: true, providerType: true }
  })
  const userMap = new Map(users.map((u) => [u.id, u]))

  const dismissed = await releaseRewatched(prisma, accountIdValue, await prisma.dismissedContinueWatching.findMany({
    where: { accountId: accountIdValue },
    select: { id: true, userId: true, showId: true, createdAt: true, wipedAt: true }
  }))
  const dismissedKeys = new Set(dismissed.map((d) => `${d.userId}:${d.showId}`))
  // "Already finished" on a card since their last viewing (utils/watchedMarks.js).
  const marks = await latestMarks(prisma, accountIdValue, onlyUserId)

  const candidates = Array.from(latestPerShow.values())
    .filter((row) => !dismissedKeys.has(`${row.userId}:${row.showId}`))
    .sort((a, b) => b.watchedAt.getTime() - a.watchedAt.getTime())
    .slice(0, limit * 2) // fetch extra since some won't have a computable next episode

  // Each candidate needs two lookups, and neither depends on any other
  // candidate: the show's metadata (a network call with a five-second
  // deadline of its own) and where this person left off (a local read).
  // Done one candidate at a time, a household with a dozen shows on the go
  // paid those deadlines end to end - measured at 14 seconds on an instance
  // with two years of history, where several shows no longer resolve and
  // each one waited out its full timeout before the next even started.
  // Together, the whole row costs one deadline rather than a dozen.
  const [metadataList, resumeStates] = await Promise.all([
    Promise.all(candidates.map((row) => fetchMetadata(row.showId, 'series', row.videoId, omdbApiKey).catch(() => null))),
    getResumeStates(prisma, accountIdValue, candidates.map((row) => ({ userId: row.userId, itemId: row.showId, videoId: row.videoId }))),
  ])
  const prepared = candidates.map((row, i) => ({ row, metadata: metadataList[i], resumeState: resumeStates[i] }))

  const results = []
  for (const { row, metadata, resumeState } of prepared) {
    if (results.length >= limit) break

    const user = userMap.get(row.userId)
    if (!user) continue

    if (!metadata || !metadata.allEpisodes) continue

    // If the last-watched episode itself is still partway through, resume
    // THAT episode - jumping to the next one mid-episode was the reported
    // bug this exists to fix. Only when it's finished (or there's no
    // position data to judge by) does the card advance to the next episode.
    // Everything below works from the watched episode as CINEMETA numbers
    // it, which is not always how it was recorded - see
    // placeAbsoluteEpisode.
    // Marked "Already finished" since their last viewing: that episode is
    // done, whatever position their app still holds for it. Its numbers came
    // from this card, so they are already the show's own.
    const mark = marks.get(`${row.userId}:${row.showId}`)
    const finished = markWins(mark, row.watchedAt) && mark.season != null && mark.episode != null
    let watchedSeason = finished ? mark.season : row.season
    let watchedEpisode = finished ? mark.episode : row.episode
    const inList = metadata.allEpisodes.some((e) => e.season === watchedSeason && e.episode === watchedEpisode)
    if (!inList && !finished) {
      const placed = placeAbsoluteEpisode(metadata, watchedSeason, watchedEpisode)
      if (placed) {
        watchedSeason = placed.season
        watchedEpisode = placed.episode
      }
    }

    let target
    let isResume = false
    // Cleared in an AIOStreams app: that same episode, from the start.
    if (!finished && (resumeState.inProgress || resumeState.cleared) && watchedSeason != null && watchedEpisode != null) {
      const current = metadata.allEpisodes.find((e) => e.season === watchedSeason && e.episode === watchedEpisode)
      target = {
        season: watchedSeason,
        episode: watchedEpisode,
        title: current?.title ?? null,
        thumbnail: current?.thumbnail ?? null
      }
      isResume = !!resumeState.inProgress
    } else {
      const next = findNextEpisode(metadata.allEpisodes, watchedSeason, watchedEpisode)
      if (!next) continue
      // Caught up: the next episode isn't out yet, so there is nothing to
      // play. The card comes back the day it airs (Coming up shows it until then).
      if (!hasAired(next, Date.now(), timeZone)) continue
      target = {
        season: next.season,
        episode: next.episode,
        title: next.title,
        thumbnail: next.thumbnail
      }
    }

    const entry = {
      userId: user.id,
      username: user.username,
      providerType: user.providerType,
      ...profileOf(user, row),
      contentType: 'series',
      showId: row.showId,
      showName: metadata.title || row.showName,
      poster: metadata.poster || row.poster,
      // Landscape backdrop - the card renders in a 16:9 frame, so this fills
      // it cleanly. The portrait `poster` only gets used as a last resort,
      // where it has to crop hard (the "zoomed in" look).
      background: metadata.background || null,
      lastWatched: { season: watchedSeason, episode: watchedEpisode },
      // Field name kept for client compatibility - when resume=true this is
      // the in-progress episode itself, not actually the "next" one.
      nextEpisode: target,
      resume: isResume,
      progressPercent: isResume ? resumeState.progressPercent : null,
      remainingMinutes: isResume ? (resumeState.remainingMinutes ?? null) : null,
      positionMs: isResume ? (resumeState.positionMs ?? null) : null,
      durationMs: isResume ? (resumeState.durationMs ?? null) : null,
      lastWatchedAt: row.watchedAt,
      imdbRating: metadata.imdbRating || null,
      rottenTomatoes: metadata.rottenTomatoes || null,
      metacritic: metadata.metacritic || null
    }

    if (metadata.imdb_id) {
      // Both branches use a plain native <a href> on the client with no JS
      // in the way (see ContinueWatchingCard in page.tsx) - a prior attempt
      // at JS-driven fallback logic (intercept the click, set location.href
      // programmatically, time a fallback) broke the Stremio link that
      // already worked, because browsers handle a direct anchor click far
      // more reliably than scripted navigation for custom URL schemes. That
      // means neither link can "detect and fall back" if the app isn't
      // installed - same known tradeoff Stremio's link already had, applied
      // symmetrically now that Nuvio has a real scheme to offer too.
      // For a resume entry the link targets the in-progress episode -
      // Stremio itself owns the saved playback position, so opening that
      // episode resumes from where they left off.
      if (user.providerType === 'stremio') {
        const links = buildStremioLinks(metadata.imdb_id, 'series', target.season, target.episode)
        entry.appUrl = links.appUrl
        entry.webUrl = links.webUrl
      } else if (user.providerType === 'nuvio') {
        entry.appUrl = buildNuvioAppUrl('series', metadata.imdb_id)
        entry.webUrl = `https://www.imdb.com/title/${metadata.imdb_id}`
      } else {
        // Jellyfin apps have no shared link scheme to open a title with.
        entry.webUrl = `https://www.imdb.com/title/${metadata.imdb_id}`
      }
    }

    results.push(entry)
  }

  // In-progress MOVIES - previously absent entirely (only episodeWatchHistory
  // was read, so a movie stopped halfway never appeared anywhere). A movie
  // only qualifies while its WatchSession says it's partway through; finished
  // movies have nothing to continue.
  const movieRows = await prisma.movieWatchHistory.findMany({
    where: { accountId: accountIdValue, ...ofPerson, watchedAt: { gte: since } },
    orderBy: { watchedAt: 'desc' }
  })
  const latestPerMovie = new Map()
  for (const row of movieRows) {
    const key = `${row.userId}:${row.itemId}`
    if (!latestPerMovie.has(key)) latestPerMovie.set(key, row)
  }

  const movieUsers = await prisma.user.findMany({
    where: { id: { in: [...new Set(movieRows.map((r) => r.userId))] } },
    select: { id: true, username: true, providerType: true }
  })
  for (const u of movieUsers) userMap.set(u.id, u)

  // Same shape as the shows above: the cheap local check still decides which
  // movies qualify, and only those pay for metadata - but both rounds happen
  // together rather than one film at a time.
  const movieCandidates = [...latestPerMovie.values()].filter((row) =>
    !dismissedKeys.has(`${row.userId}:${row.itemId}`) && userMap.has(row.userId) &&
    // Marked "Already finished" since they last played it.
    !markWins(marks.get(`${row.userId}:${row.itemId}`), row.watchedAt)
  )
  const movieResume = await getResumeStates(prisma, accountIdValue,
    movieCandidates.map((row) => ({ userId: row.userId, itemId: row.itemId, videoId: null })))
  const inProgressMovies = movieCandidates
    .map((row, i) => ({ row, resumeState: movieResume[i] }))
    .filter((m) => m.resumeState.inProgress)
    // Newest first already, and every one of them becomes a card, so only the
    // first `limit` can survive the cut below - no metadata for the rest.
    .slice(0, limit)
  const movieMeta = await Promise.all(inProgressMovies.map((m) =>
    fetchMetadata(m.row.itemId, 'movie', null, omdbApiKey).catch(() => null)
  ))

  const movieEntries = []
  for (let mi = 0; mi < inProgressMovies.length; mi++) {
    const { row, resumeState } = inProgressMovies[mi]
    const metadata = movieMeta[mi]
    const user = userMap.get(row.userId)

    const entry = {
      userId: user.id,
      username: user.username,
      providerType: user.providerType,
      ...profileOf(user, row),
      contentType: 'movie',
      showId: row.itemId,
      showName: metadata?.title || row.itemName,
      poster: metadata?.poster || row.poster,
      background: metadata?.background || null,
      lastWatched: null,
      nextEpisode: null,
      resume: true,
      progressPercent: resumeState.progressPercent,
      remainingMinutes: resumeState.remainingMinutes ?? null,
      positionMs: resumeState.positionMs ?? null,
      durationMs: resumeState.durationMs ?? null,
      lastWatchedAt: row.watchedAt,
      imdbRating: metadata?.imdbRating || null,
      rottenTomatoes: metadata?.rottenTomatoes || null,
      metacritic: metadata?.metacritic || null
    }

    const imdbId = metadata?.imdb_id || (row.itemId.startsWith('tt') ? row.itemId : null)
    if (imdbId) {
      if (user.providerType === 'stremio') {
        const links = buildStremioLinks(imdbId, 'movie')
        entry.appUrl = links.appUrl
        entry.webUrl = links.webUrl
      } else if (user.providerType === 'nuvio') {
        entry.appUrl = buildNuvioAppUrl('movie', imdbId)
        entry.webUrl = `https://www.imdb.com/title/${imdbId}`
      } else {
        entry.webUrl = `https://www.imdb.com/title/${imdbId}`
      }
    }

    movieEntries.push(entry)
  }

  // Merge, most recently watched first, and re-cap - movies compete for the
  // same row as shows rather than getting bolted onto the end.
  const merged = [...results, ...movieEntries]
    .sort((a, b) => new Date(b.lastWatchedAt).getTime() - new Date(a.lastWatchedAt).getTime())
    .slice(0, limit)

  // A Nuvio card names the profile that watched that title (its own history
  // row, set above); a row without one falls back to the profile that
  // person's watch history last recorded.
  const unnamed = [...new Set(merged.filter((e) => e.providerType === 'nuvio' && !e.profileLabel).map((e) => e.userId))]
  if (unnamed.length) {
    try {
      const latest = await latestProfileLabels(prisma, accountIdValue, unnamed)
      for (const e of merged) if (e.providerType === 'nuvio' && !e.profileLabel && latest.has(e.userId)) e.profileLabel = latest.get(e.userId)
    } catch { /* the cards show without it */ }
  }
  // A Stremio card with no profile on its row was watched on the main
  // profile: named only when that account has other profiles to tell apart.
  const mainOnes = [...new Set(merged.filter((e) => isStremio(e.providerType) && !e.profileLabel).map((e) => e.userId))]
  if (mainOnes.length) {
    try {
      const names = await require('./stremioProfiles').mainProfileNames(prisma, accountIdValue, mainOnes)
      for (const e of merged) if (isStremio(e.providerType) && !e.profileLabel && names.has(e.userId)) e.profileLabel = names.get(e.userId)
    } catch { /* the cards show without it */ }
  }
  return merged
}

/**
 * Removes a show from the account's Continue Watching row. Persisted
 * server-side (not localStorage) so a dismissal made from one browser or
 * device stays dismissed everywhere.
 */
async function dismissContinueWatching(prisma, accountId, userId, showId) {
  invalidateContinueWatching(accountId)
  const accountIdValue = accountId || 'default'
  await prisma.dismissedContinueWatching.upsert({
    where: { accountId_userId_showId: { accountId: accountIdValue, userId, showId } },
    create: { accountId: accountIdValue, userId, showId },
    update: {}
  })
}


// The inverse of getContinueWatching: shows someone genuinely started and
// then stopped watching, long enough ago that they are not "in progress" in
// any honest sense.
//
// Continue Watching deliberately looks at a 120-day window, so anything
// older silently vanishes from the app entirely - it is neither resumable
// nor acknowledged, it is just gone. This surfaces exactly that population
// so it can be dealt with: pick it back up, or bury it and stop thinking
// about it.
//
// Reuses DismissedContinueWatching for burying rather than adding a second
// dismissal table - "I am done with this show" is the same statement in
// both places, and a show buried here should equally never resurface in
// Continue Watching from old data - only from someone really playing it again
// (releaseRewatched).
// The default; each account sets its own in Settings (utils/watchSettings.js).
const ABANDONED_AFTER_DAYS = 45

async function getAbandonedShows(prisma, accountId, limit = 20) {
  const accountIdValue = accountId || 'default'
  const { unfinishedAfterDays } = await require('./watchSettings').getWatchSettings(prisma, accountIdValue)
  const cutoff = new Date(Date.now() - unfinishedAfterDays * 24 * 60 * 60 * 1000)

  // Every episode row for this account, newest first, so the first row seen
  // per (user, show) is that pairing's most recent watch - same reduce-in-JS
  // approach getContinueWatching uses and for the same reason.
  const rows = await prisma.episodeWatchHistory.findMany({
    where: { accountId: accountIdValue },
    orderBy: { watchedAt: 'desc' },
    select: {
      userId: true, showId: true, showName: true, season: true, episode: true,
      poster: true, watchedAt: true, completed: true,
    },
  })

  const latestPerShow = new Map()
  const episodeCounts = new Map()
  for (const row of rows) {
    const key = `${row.userId}:${row.showId}`
    episodeCounts.set(key, (episodeCounts.get(key) || 0) + 1)
    if (!latestPerShow.has(key)) latestPerShow.set(key, row)
  }

  const dismissed = await releaseRewatched(prisma, accountIdValue, await prisma.dismissedContinueWatching.findMany({
    where: { accountId: accountIdValue },
    select: { id: true, userId: true, showId: true, createdAt: true, wipedAt: true },
  }))
  const dismissedKeys = new Set(dismissed.map((d) => `${d.userId}:${d.showId}`))

  const candidates = []
  for (const [key, row] of latestPerShow) {
    if (dismissedKeys.has(key)) continue
    if (new Date(row.watchedAt) > cutoff) continue
    // A show whose most recent watched episode is marked completed was
    // finished, not abandoned - that is a different thing entirely and does
    // not belong in a "you never finished these" list.
    if (row.completed === true) continue
    candidates.push({ key, row, episodesWatched: episodeCounts.get(key) || 1 })
  }

  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(candidates.map((c) => c.row.userId))] } },
    select: { id: true, username: true, providerType: true },
  })
  const userMap = new Map(users.map((u) => [u.id, u]))

  return candidates
    // Longest-abandoned first: the ones most likely to be a genuine "no, I am
    // never going back to this" and quickest to clear out.
    .sort((a, b) => new Date(a.row.watchedAt) - new Date(b.row.watchedAt))
    .slice(0, limit)
    .map(({ row, episodesWatched }) => ({
      userId: row.userId,
      username: userMap.get(row.userId)?.username || 'Unknown',
      providerType: userMap.get(row.userId)?.providerType || null,
      showId: row.showId,
      showName: row.showName,
      poster: row.poster,
      lastSeason: row.season,
      lastEpisode: row.episode,
      episodesWatched,
      lastWatchedAt: row.watchedAt,
      daysSince: Math.floor((Date.now() - new Date(row.watchedAt).getTime()) / (24 * 60 * 60 * 1000)),
    }))
}

// The Graveyard proper: what burying actually produced. Burying reuses the
// Continue Watching dismissal (see the comment above getAbandonedShows), so
// this lists that table - which means a show dismissed from Continue
// Watching rests here too. That is correct, not incidental: both gestures
// say "done with this", and a graveyard that silently omitted half its
// occupants would be the old vanishing problem all over again.
async function getBuriedShows(prisma, accountId) {
  const accountIdValue = accountId || 'default'
  const dismissed = await releaseRewatched(prisma, accountIdValue, await prisma.dismissedContinueWatching.findMany({
    // Tombstones (wiped shows) stay out of the graveyard - they exist only
    // to keep Continue Watching from resurfacing what was erased.
    where: { accountId: accountIdValue, wipedAt: null },
    orderBy: { createdAt: 'desc' },
  }))
  if (dismissed.length === 0) return []

  // Enrich from watch history - the dismissal row itself stores only ids.
  const rows = await prisma.episodeWatchHistory.findMany({
    where: { accountId: accountIdValue, showId: { in: [...new Set(dismissed.map((d) => d.showId))] } },
    orderBy: { watchedAt: 'desc' },
    select: { userId: true, showId: true, showName: true, season: true, episode: true, poster: true, watchedAt: true },
  })
  const latest = new Map()
  const counts = new Map()
  for (const r of rows) {
    const key = `${r.userId}:${r.showId}`
    counts.set(key, (counts.get(key) || 0) + 1)
    if (!latest.has(key)) latest.set(key, r)
  }
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(dismissed.map((d) => d.userId))] } },
    select: { id: true, username: true, providerType: true },
  })
  const userMap = new Map(users.map((u) => [u.id, u.username]))
  // Which app a wipe can also reach - the Graveyard names it before erasing.
  const providerMap = new Map(users.map((u) => [u.id, u.providerType]))

  // Movie burials have no episode rows - name and poster come from the
  // movie history instead (a buried movie used to list as its bare tt id).
  const movieRows = await prisma.movieWatchHistory.findMany({
    where: { accountId: accountIdValue, itemId: { in: [...new Set(dismissed.map((d) => d.showId))] } },
    select: { userId: true, itemId: true, itemName: true, poster: true, watchedAt: true },
  }).catch(() => [])
  const movieByKey = new Map(movieRows.map((m) => [`${m.userId}:${m.itemId}`, m]))

  const buried = dismissed.map((d) => {
    const hist = latest.get(`${d.userId}:${d.showId}`) || null
    const movie = movieByKey.get(`${d.userId}:${d.showId}`) || null
    return {
      userId: d.userId,
      // The person was deleted after the burial.
      username: userMap.get(d.userId) || 'Removed person',
      providerType: providerMap.get(d.userId) || null,
      showId: d.showId,
      showName: hist?.showName || movie?.itemName || d.showId,
      poster: hist?.poster || movie?.poster || null,
      lastSeason: hist?.season ?? null,
      lastEpisode: hist?.episode ?? null,
      lastWatchedAt: hist?.watchedAt || movie?.watchedAt || null,
      episodesWatched: counts.get(`${d.userId}:${d.showId}`) || 0,
      buriedAt: d.createdAt,
      isMovie: !hist && !!movie,
    }
  })
  // Buried with nothing left in history to name it ("tt31049299"): its real
  // title from Cinemeta, and the poster everyone else gets for that id.
  try {
    await require('./titleNames').fillNames(buried, {
      getName: (b) => b.showName, setName: (b, v) => { b.showName = v }, getId: (b) => b.showId, getType: (b) => (b.isMovie ? 'movie' : 'series'),
    })
  } catch { /* the id stays */ }
  for (const b of buried) {
    if (!b.poster && /^tt\d+$/.test(b.showId)) b.poster = `https://images.metahub.space/poster/small/${b.showId}/img`
    delete b.isMovie
  }
  return buried
}

/**
 * A removed, buried or wiped title that someone has really started playing
 * again since comes back: its removal is cleared. Only a viewing that began
 * after the removal counts - the provider's own library still holding old
 * progress never does, which is what the removal (and a wipe's tombstone) is
 * there to stop. Returns the removals that still stand.
 */
async function releaseRewatched(prisma, accountIdValue, dismissed) {
  if (dismissed.length === 0) return dismissed
  let sessions = []
  try {
    sessions = await prisma.watchSession.findMany({
      where: { accountId: accountIdValue, userId: { in: [...new Set(dismissed.map((d) => d.userId))] }, itemId: { in: [...new Set(dismissed.map((d) => d.showId))] } },
      select: { userId: true, itemId: true, startTime: true }
    })
  } catch { return dismissed }
  const startedAt = new Map(sessions.map((s) => [`${s.userId}:${s.itemId}`, s.startTime ? new Date(s.startTime).getTime() : 0]))
  const released = dismissed.filter((d) => {
    const removedAt = Math.max(new Date(d.createdAt).getTime(), d.wipedAt ? new Date(d.wipedAt).getTime() : 0)
    return (startedAt.get(`${d.userId}:${d.showId}`) || 0) > removedAt
  })
  if (released.length === 0) return dismissed
  await prisma.dismissedContinueWatching.deleteMany({ where: { id: { in: released.map((d) => d.id) } } }).catch(() => {})
  const gone = new Set(released.map((d) => d.id))
  return dismissed.filter((d) => !gone.has(d.id))
}

/** Dig a show back up: the dismissal is removed, so it reappears in
 * Continue Watching (if recent) or the abandoned list (if not). */
async function unburyShow(prisma, accountId, userId, showId) {
  invalidateContinueWatching(accountId)
  await prisma.dismissedContinueWatching.deleteMany({
    where: { accountId: accountId || 'default', userId, showId },
  })
}

/**
 * The permanent exit: erase a buried title's watch history entirely - every
 * episode row for that user+show, AND its movie history (a buried movie has
 * no episode rows at all; the first version deleted only episodes, so a
 * wiped movie kept its history). The dismissal is NOT deleted: it becomes a
 * tombstone (wipedAt set). The provider's own library still remembers the
 * title's progress, and the native poller re-writes history rows from it -
 * without the tombstone, a wiped title resurfaced in Continue Watching
 * within minutes (confirmed live 2026-09-03, twice).
 */
async function wipeBuriedShow(prisma, accountId, userId, showId) {
  invalidateContinueWatching(accountId)
  const accountIdValue = accountId || 'default'
  const [episodes, movies] = await prisma.$transaction([
    prisma.episodeWatchHistory.deleteMany({ where: { accountId: accountIdValue, userId, showId } }),
    prisma.movieWatchHistory.deleteMany({ where: { accountId: accountIdValue, userId, itemId: showId } }),
  ])
  // Upsert, not update: this also repairs a title whose dismissal was
  // deleted by the pre-tombstone wipe.
  await prisma.dismissedContinueWatching.upsert({
    where: { accountId_userId_showId: { accountId: accountIdValue, userId, showId } },
    create: { accountId: accountIdValue, userId, showId, wipedAt: new Date() },
    update: { wipedAt: new Date() },
  })
  return { episodesDeleted: episodes.count, moviesDeleted: movies.count }
}

module.exports = { clearedResumes, clearResume, releaseRewatched, RESUME_MIN_POSITION_MS, RESUME_MAX_RATIO, hasAired, resumeStateOf, getContinueWatching, invalidateContinueWatching, dismissContinueWatching, getAbandonedShows, getBuriedShows, unburyShow, wipeBuriedShow, ABANDONED_AFTER_DAYS, placeAbsoluteEpisode }
