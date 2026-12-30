/**
 * Metrics Processor - Computes and stores watch snapshots and deltas
 *
 * This module processes library items to:
 * 1. Store daily snapshots (only when values change)
 * 2. Compute deltas (watch time changes) for accurate daily/weekly stats
 * 3. Store watch activity events
 * 4. Track episode-level watch history for series
 */

const { resolveSinglePoster } = require('./libraryHelpers')
const { getAccountDateString, resolveAccountTimezone } = require('./dateUtils')
const { findDebridServiceForWatch, hasConfirmedProxyPlayback } = require('./debridDetection')
const { limitToStreamStart } = require('./streamStart')
const { postDiscord } = require('./notify')
const { getUserAvatarUrl } = require('./avatarUtils')
const { notifyPushForType } = require('./pushNotifications')
const ownWrites = require('./ownWrites')

// notifyNativeWatchDetected's own gate (!existing && !session) only answers
// "have we ever recorded this item for this user before" - it says nothing
// about whether the watch itself is recent. A backlog item native tracking
// is only just now discovering (e.g. a provider connection error that
// self-healed, or a large first-time history backfill) is just as "new" to
// that check as something watched five minutes ago, so it fired the exact
// same "X watched Y" notification either way - confirmed real case: dozens
// of weeks-old titles, discovered in one poll after a gap, each notifying as
// if freshly watched. Gated on watchedAt (the provider's own reported watch
// time, not "now") being within this window - generous enough to cover
// native's own checkpoint-then-poll lag (checkpoints happen at pause/stop,
// polled every 1min per docs/DEVELOPMENT.md), tight enough to exclude a
// real backlog.
const NOTIFY_RECENCY_WINDOW_MS = 2 * 60 * 60 * 1000

// recordMovieWatch/recordEpisodeWatch re-run on every poll that still finds
// the item "actively watched" - for a paused-partway movie/episode sitting
// in the library, that can stay true for days. Each run previously stamped
// watchedAt to the provider's current lastWatched unconditionally, so a
// trivial reopen/resume-check days later (position barely moving) re-dated
// the ENTIRE cumulative duration (e.g. 33min) to that later day, even though
// almost none of it was actually watched then (confirmed real case: Cape
// Fear showing "33 minutes" on a day the user only glanced at it for ~17s,
// with the real 33 minutes having happened the day before). Only treat a
// poll as a genuine re-watch (and move watchedAt forward) when position
// advanced by at least this much since the last recorded value.
const MEANINGFUL_PROGRESS_SECONDS = 60

// Whether this poll moves watchedAt forward. A session that began after the
// recorded watch is a new viewing, and its duration is that viewing's alone -
// comparing it with the old total read a 6-minute rewatch of a film first
// watched for 17 minutes as no progress, so it stayed dated weeks back.
function movesWatchedAt(existing, session, sessionDuration) {
  if (!existing) return true
  const start = session?.startTime ? new Date(session.startTime) : null
  const newViewing = !!start && !isNaN(start.getTime()) && existing.watchedAt && start > new Date(existing.watchedAt)
  const progress = newViewing ? sessionDuration : sessionDuration - (existing.durationSeconds || 0)
  return progress >= MEANINGFUL_PROGRESS_SECONDS
}

// Real completion for a library item: did playback reach (near) the end?
// From the item's own position vs runtime (state.timeOffset / state.duration),
// the same fields the duration logic reads. Returns true (finished), false
// (real position but well short), or null (no position/runtime data to judge).
// Unlike duration-crediting, this is safe to read at any single point - a
// position near the end IS "finished" regardless of when it got there, so no
// first-observation caveat applies here. 90% by default accounts for end
// credits / a few unwatched trailing seconds; each account can move it
// (Settings, see utils/watchSettings.js) for shows with long credits.
const COMPLETE_RATIO = 0.9
function computeCompleted(state, ratio = COMPLETE_RATIO) {
  const pos = Number(state?.timeOffset ?? NaN)
  const dur = Number(state?.duration ?? NaN)
  if (Number.isNaN(pos) || Number.isNaN(dur) || dur <= 0 || pos <= 0) return null
  return pos / dur >= ratio
}

async function finishedRatioFor(prisma, accountId) {
  const { getWatchSettings } = require('./watchSettings')
  return (await getWatchSettings(prisma, accountId)).finishedPercent / 100
}

/**
 * Extract season/episode from video_id
 * Handles various formats:
 * - "tt8080122:4:6" -> season 4, episode 6
 * - "kitsu:46676:1" -> season 1 (default), episode 1
 * - "tt8080122:6" -> episode 6 (no season)
 */
function extractSeasonEpisode(videoId) {
  if (!videoId) return { season: null, episode: null }

  const parts = videoId.split(':')

  // Kitsu format: "kitsu:46676:1"
  if (videoId.startsWith('kitsu:') && parts.length >= 3) {
    const episodePart = parts[parts.length - 1]
    const parsedEpisode = parseInt(episodePart, 10)
    return {
      season: 1, // Default to season 1 for anime
      episode: !isNaN(parsedEpisode) ? parsedEpisode : null
    }
  }

  // IMDb format: "tt8080122:4:6" (season:episode)
  if (parts.length >= 3 && parts[0].startsWith('tt')) {
    return {
      season: parseInt(parts[1], 10) || null,
      episode: parseInt(parts[2], 10) || null
    }
  }

  // IMDb format: "tt8080122:6" (episode only)
  if (parts.length === 2 && parts[0].startsWith('tt')) {
    return {
      season: null,
      episode: parseInt(parts[1], 10) || null
    }
  }

  return { season: null, episode: null }
}

/**
 * Check if an item was actually watched vs just bookmarked/previewed.
 * Nonzero position alone isn't reliable - Nuvio records some position for
 * brief preview/hover autoplay, and a pure library bookmark has no position
 * at all but would otherwise sail through with no gate whatsoever. Require
 * either real timeWatched, or progress that's a meaningful fraction (5%,
 * same threshold used by AIOManager) of the item's actual runtime.
 */
// When a library item has no duration to compute a real percentage against,
// this is the minimum absolute progress required to still count as watched.
// Deliberately generous (5 real minutes) so a legitimately short watch of
// something whose provider never reports a duration still counts - this
// exists to reject near-zero/placeholder progress, not to raise the bar for
// genuine short watches.
const MIN_PROGRESS_MS_NO_DURATION = 5 * 60 * 1000

function isActuallyWatched(item) {
  const state = item.state || {}
  const timeWatched = Number(state.timeWatched || 0)
  if (timeWatched > 0) return true

  const progressMs = Math.max(Number(state.timeOffset || 0), Number(state.overallTimeWatched || 0))
  if (progressMs <= 0) return false

  const duration = Number(state.duration || 0)
  if (duration > 0) {
    return (progressMs / duration) > 0.05
  }

  // No duration to compute a ratio against - require real minimum progress
  // instead of merely "video_id is present". Confirmed real case
  // 2026-07-30: ~800 bulk-imported "mark as watched" library entries (a
  // real video_id, backdated lastWatched, some small/placeholder
  // overallTimeWatched, but no duration ever recorded) sailed through this
  // fallback as if they were genuine watches - state.video_id being
  // non-empty is true for essentially every real library item, so it was
  // never actually filtering anything.
  return progressMs >= MIN_PROGRESS_MS_NO_DURATION
}

// Fires a "watched X" notification (Discord + push) for a brand-new
// watch-history row that the proxy pipeline never had a chance to notify
// about — content that never routed through the monitored AIOStreams proxy
// at all (usenet via newznab is the confirmed real case; see this repo's
// docs/DEVELOPMENT.md on the two watch-tracking pipelines). The proxy's own instant
// "started watching" ping (proxyStreamMonitor.js -> sessionTracker.js's
// sendSessionStartNotification) already covers everything that DOES route
// through it, so callers only invoke this when there's no WatchSession row
// for the item at all — otherwise proxy-tracked watches would get notified
// twice: once live, and again once native catches up ~1min later.
// Deliberately worded "watched," not "started watching" - by the time
// native's poll notices a new row, playback may already be well underway or
// finished, so "started" would be misleading here in a way it isn't for the
// proxy's real-time signal.
async function notifyNativeWatchDetected(prisma, accountId, { title, poster, itemType, season, episode, userId, users = [], itemId = null }) {
  try {
    const accountIdValue = accountId || 'default'
    const account = await prisma.appAccount.findUnique({ where: { id: accountIdValue }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = null } }
    if (!cfg || typeof cfg !== 'object' || cfg.notifyOnActivity !== true) return

    const user = users.find((u) => u.id === userId)
    // Per-user opt-out: this specific user's watch activity doesn't notify
    // at all, regardless of the account-level toggle above.
    if (user && user.notifyOnWatch === false) return
    // A Jellyfin viewing seen starting in this same pass is announced as
    // "started watching" right after it (jellyfinLive.js).
    if (require('./jellyfinLive').hasPendingStart(userId, itemId, { season, episode })) return
    // Another pipeline already announced this viewing starting: "watched" at
    // the first pause would be the same news twice. Claimed, not just looked
    // at, so one that notices it after this stays quiet too.
    if (!require('./startNotifyDedupe').claimStart(accountIdValue, userId, itemId, { season, episode })) return

    const whoName = user?.username || user?.email || 'Someone'
    const epLabel = (itemType === 'series' && season != null && episode != null)
      ? ` S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
      : ''

    // A user's own personal webhook (Settings, in their self-service panel)
    // takes over from the shared account webhook for their own activity —
    // lets each household member route their own pings to their own
    // channel/DM instead of (or as well as) the shared family one.
    const targetWebhookUrl = user?.discordWebhookUrl || cfg.webhookUrl
    if (targetWebhookUrl) {
      const avatarUrl = user ? await getUserAvatarUrl(user.username, user.email, user.colorIndex) : null
      const embed = {
        title: `${title}${epLabel}`,
        author: { name: `${whoName} watched`, icon_url: avatarUrl || undefined },
        color: 0x8b7ec8,
        timestamp: new Date().toISOString(),
      }
      if (poster) embed.thumbnail = { url: poster }
      let appVersion = process.env.NEXT_PUBLIC_APP_VERSION || process.env.APP_VERSION || ''
      if (!appVersion) { try { appVersion = require('../../package.json')?.version || '' } catch {} }
      if (appVersion) embed.footer = { text: `SlickSync v${appVersion}` }
      await postDiscord(targetWebhookUrl, null, {
        embeds: [embed],
        avatar_url: 'https://raw.githubusercontent.com/iamneur0/slicksync/refs/heads/main/client/public/logo-black.png',
      })
    }

    await notifyPushForType(prisma, accountIdValue, 'notifyOnActivity', {
      title: `${whoName} watched`,
      body: `${title}${epLabel}`,
      icon: poster || '/android-chrome-192x192.png',
      url: '/activity',
    })
  } catch (error) {
    console.warn('[MetricsProcessor] Failed to send native watch-detected notification:', error.message)
  }
}

/**
 * Record episode watch in history (for series items)
 */
async function recordEpisodeWatch(prisma, accountId, userId, item, users = []) {
  try {
    // Only process series items with a video_id
    if (item.type !== 'series' || !item.state?.video_id) return
    // No title at all from the provider's own library (see sessionTracker.js's
    // matching guard) - nothing accurate to record, skip rather than write a
    // literal "Unknown Show" history row.
    if (!item.name || !String(item.name).trim()) return

    const videoId = item.state.video_id
    const showId = item._id || item.id
    const showName = item.name
    const poster = await resolveSinglePoster(showId, 'series', item.poster || null)
    const profileLabel = item.state?.profileLabel || item.state?.nuvioProfile || null
    // A household profile's id, kept beside its name (utils/profileKeys.js).
    const profileKey = (item.state?.profileLabel && item.state?.profileKey) || null
    const { season, episode } = extractSeasonEpisode(videoId)

    // Get watch date from item
    // IMPORTANT: Only use state.lastWatched - this is the actual watch timestamp
    // Do NOT use _mtime - that's just when the library item was modified (e.g., added to library)
    let watchedAt = new Date()
    if (item.state?.lastWatched) {
      const d = new Date(item.state.lastWatched)
      if (!isNaN(d.getTime())) watchedAt = d
    }

    const accountIdValue = accountId || 'default'

    // See recordMovieWatch's matching comment - isActuallyWatched()'s
    // 5%-of-runtime threshold has a false negative on short-but-real
    // debrid/torrent watches (a movie/episode stopped a few minutes into a
    // long runtime never crosses 5%). hasConfirmedProxyPlayback rescues
    // that case using independent proof from the proxy pipeline.
    if (!isActuallyWatched(item)) {
      const confirmedByProxy = await hasConfirmedProxyPlayback(prisma, {
        accountId: accountIdValue, userId, title: showName, watchedAt, users, type: 'series'
      })
      if (!confirmedByProxy) return
    }

    // durationSeconds was previously never written here at all - it only ever
    // got "backfilled" in-memory for the Activity feed's API response
    // (metricsBuilder.js's mergeCrossPipelineDuplicates), never persisted to
    // this row. WatchSession has the real duration but tracks one row per
    // (user, show) - itemId is the show's own base ID, not per-episode - so
    // it only reflects THIS episode's duration while it's the one
    // currently/most-recently playing. Confirm videoId still matches before
    // trusting it, so backfilling S1E2's history row doesn't grab S1E3's
    // duration once the session has moved on to the next episode. max()
    // against the row's own existing value for the same reason every other
    // duration merge in this codebase does - never let a later, possibly
    // stale/lower reading regress an already-recorded higher one.
    const [existing, session] = await Promise.all([
      prisma.episodeWatchHistory.findUnique({
        where: { accountId_userId_videoId: { accountId: accountIdValue, userId, videoId } },
        select: { watchedAt: true, durationSeconds: true, debridService: true, episodeName: true, completed: true }
      }),
      prisma.watchSession.findUnique({
        where: { accountId_userId_itemId: { accountId: accountIdValue, userId, itemId: showId } },
        select: { videoId: true, durationSeconds: true, startTime: true }
      })
    ])
    // Finished an episode: Stremio (and Keep in step, the same way) points the
    // show at the next one at position 1, with the show's whole watch time still
    // on it. Nobody has played that one yet. A show with no history at all keeps
    // its row: for someone just connected it's the only sign they watch it.
    const upNext = Number(item.state.timeOffset) === 1 && !(Number(item.state.timeWatched) > 0)
    if (upNext && !existing && await prisma.episodeWatchHistory.findFirst({ where: { accountId: accountIdValue, userId, showId }, select: { id: true } })) return

    const sessionDuration = session?.videoId === videoId ? (session.durationSeconds || 0) : 0
    const durationSeconds = Math.max(existing?.durationSeconds || 0, sessionDuration) || undefined

    // See recordMovieWatch's matching comment - only move watchedAt forward
    // when this poll observed real new progress on THIS episode.
    const effectiveWatchedAt = movesWatchedAt(existing, session?.videoId === videoId ? session : null, sessionDuration) ? watchedAt : existing.watchedAt

    // Only run the correlation lookup if this row doesn't already have a
    // confirmed label - once found, a debrid service never changes for a
    // given episode, and re-querying ProxyStreamSession on every poll for
    // already-labeled rows would be pure waste.
    const debridService = existing?.debridService
      || await findDebridServiceForWatch(prisma, { accountId: accountIdValue, userId, title: showName, watchedAt, users, type: 'series' })

    // Episode title, fetched once per episode (never re-fetched once known -
    // a title never changes) via the same Cinemeta lookup already used for
    // Discord "started watching" embeds. Activity's History view previously
    // had no way to show this at all - it renders straight from this table,
    // unlike Continue Watching (which reads live provider metadata directly
    // and could always show it). Best-effort: a lookup failure just leaves
    // it null, same as debridService above, never blocks the actual watch
    // record from being written.
    let episodeName = existing?.episodeName || null
    if (!episodeName) {
      try {
        const { fetchMetadata } = require('./notify')
        const { resolveOmdbKeyForAccount } = require('./listImport')
        const omdbApiKey = await resolveOmdbKeyForAccount(prisma, accountId)
        const meta = await fetchMetadata(showId, 'series', videoId, omdbApiKey)
        episodeName = meta?.episode?.title || null
      } catch {}
    }

    // Real completion - once true, stays true (same as recordMovieWatch).
    const computedCompleted = computeCompleted(item.state, await finishedRatioFor(prisma, accountId))
    const completed = existing?.completed === true ? true : computedCompleted

    // Watch-ahead protection: fires on the FIRST record of this episode for
    // this user only (existing == null) - progress updates of an episode
    // already alerted on must not nag again. Best-effort by design.
    if (!existing) {
      try {
        const { checkWatchAhead } = require('./watchTogether')
        await checkWatchAhead(prisma, accountIdValue, { userId, showId, showName, season, episode, videoId })
      } catch (e) {
        console.warn('[WatchTogether] check failed:', e?.message)
      }
    }

    // Upsert the episode watch (updates watchedAt if already exists)
    await prisma.episodeWatchHistory.upsert({
      where: {
        accountId_userId_videoId: {
          accountId: accountIdValue,
          userId,
          videoId
        }
      },
      create: {
        accountId: accountIdValue,
        userId,
        showId,
        showName,
        videoId,
        season,
        episode,
        episodeName,
        poster,
        profileLabel,
        profileKey,
        watchedAt,
        durationSeconds,
        debridService,
        completed
      },
      update: {
        watchedAt: effectiveWatchedAt, // Only move forward on real new progress - see MEANINGFUL_PROGRESS_SECONDS
        showName, // Update in case show name changed
        poster, // Update in case poster changed
        profileLabel,
        profileKey,
        durationSeconds,
        // Only overwrite if we found something this time - never blank out
        // an already-confirmed label just because a later poll's window no
        // longer catches the original proxy session.
        ...(debridService ? { debridService } : {}),
        ...(episodeName ? { episodeName } : {}),
        ...(completed !== null && completed !== undefined ? { completed } : {})
      }
    })

    // watch.finished on the real completion EDGE only: not already true,
    // true now. Reuses the exact same computed value the record stores, so
    // "finished" means what the history means, and because completion never
    // reverts this can fire at most once per (user, episode).
    if (existing?.completed !== true && completed === true) {
      try {
        const { emitAutomationEvent } = require('./automation/engine')
        await emitAutomationEvent(prisma, accountIdValue, 'watch.finished', {
          username: users?.find?.((u) => u.id === userId)?.username || '',
          userId,
          itemName: showName,
          itemId: showId,
          contentType: 'series',
          season,
          episode,
        })
      } catch { /* emit never throws; guards the require itself */ }
    }

    // Brand-new row (never seen this episode before) with no WatchSession
    // at all for the show - the proxy never had a chance to notify. See
    // notifyNativeWatchDetected's comment for why session (not
    // sessionDuration/videoId-matched) is the right check here. Also gated
    // on watchedAt being recent - see NOTIFY_RECENCY_WINDOW_MS's comment.
    if (!existing && !session && (Date.now() - watchedAt.getTime()) <= NOTIFY_RECENCY_WINDOW_MS) {
      notifyNativeWatchDetected(prisma, accountIdValue, {
        title: showName, poster, itemType: 'series', season, episode, userId, users, itemId: showId,
      })
    }

    return true
  } catch (error) {
    // Silently fail - episode history is optional
    if (error.code !== 'P2002') { // Ignore unique constraint errors
      console.warn(`[MetricsProcessor] Error recording episode watch:`, error.message)
    }
    return false
  }
}

/**
 * Record movie watch in history (for movie items) — the movie equivalent
 * of recordEpisodeWatch above. WatchActivity records that a movie was
 * watched for aggregate counts, but has no title/poster to display; this
 * captures that metadata the same way EpisodeWatchHistory does for series.
 */
async function recordMovieWatch(prisma, accountId, userId, item, users = []) {
  try {
    if (item.type !== 'movie') return false

    const itemId = item._id || item.id
    if (!itemId) return false
    // No title at all from the provider's own library - see the matching
    // guard in sessionTracker.js/recordEpisodeWatch above.
    if (!item.name || !String(item.name).trim()) return false

    const itemName = item.name
    const poster = await resolveSinglePoster(itemId, 'movie', item.poster || null)
    const profileLabel = item.state?.profileLabel || item.state?.nuvioProfile || null
    // A household profile's id, kept beside its name (utils/profileKeys.js).
    const profileKey = (item.state?.profileLabel && item.state?.profileKey) || null

    // Get watch date from item
    // IMPORTANT: Only use state.lastWatched - this is the actual watch timestamp
    let watchedAt = new Date()
    if (item.state?.lastWatched) {
      const d = new Date(item.state.lastWatched)
      if (!isNaN(d.getTime())) watchedAt = d
    }

    const accountIdValue = accountId || 'default'

    // Only process movies with real watch progress - a bare library bookmark
    // (no video_id, no position) was previously sailing through here
    // unconditionally, since the only check was item.type === 'movie'. But
    // isActuallyWatched()'s 5%-of-runtime threshold has its own false
    // negative: a movie stopped a few minutes into a 2h+ runtime never
    // crosses 5%, so a genuinely-watched debrid/torrent stream silently
    // never became a MovieWatchHistory row at all (confirmed real case -
    // proxy clearly saw an 8-12min connection, isActuallyWatched's ratio
    // landed at 4.76%, just under the threshold). hasConfirmedProxyPlayback
    // rescues that case: if the proxy independently confirms a real,
    // sustained connection existed for this title, that's stronger evidence
    // of real playback than the ratio heuristic (which exists only to catch
    // preview/hover-autoplay noise the proxy never sees in the first place).
    if (!isActuallyWatched(item)) {
      const confirmedByProxy = await hasConfirmedProxyPlayback(prisma, {
        accountId: accountIdValue, userId, title: itemName, watchedAt, users, type: 'movie'
      })
      if (!confirmedByProxy) return false
    }

    // durationSeconds was previously never written here at all - it only ever
    // got "backfilled" in-memory for the Activity feed's API response
    // (metricsBuilder.js's mergeCrossPipelineDuplicates), never persisted to
    // this row. WatchSession has the real duration, keyed the same way for
    // movies (one row per (user, item)). max() against the row's own
    // existing value for the same reason every other duration merge in this
    // codebase does - never let a later, possibly stale/lower reading
    // regress an already-recorded higher one.
    const [existing, session] = await Promise.all([
      prisma.movieWatchHistory.findUnique({
        where: { accountId_userId_itemId: { accountId: accountIdValue, userId, itemId } },
        select: { watchedAt: true, durationSeconds: true, debridService: true, completed: true }
      }),
      prisma.watchSession.findUnique({
        where: { accountId_userId_itemId: { accountId: accountIdValue, userId, itemId } },
        select: { durationSeconds: true, startTime: true }
      })
    ])
    const durationSeconds = Math.max(existing?.durationSeconds || 0, session?.durationSeconds || 0) || undefined

    // Only move watchedAt forward when this poll actually observed real new
    // progress - see MEANINGFUL_PROGRESS_SECONDS's comment. Without an
    // existing row there's nothing to preserve, so the first-ever write
    // always uses the real watchedAt.
    const effectiveWatchedAt = movesWatchedAt(existing, session, session?.durationSeconds || 0) ? watchedAt : existing.watchedAt

    // Real completion - once true, stays true (finishing can't un-finish; a
    // later partial re-watch of the same title mustn't flip it back).
    const computedCompleted = computeCompleted(item.state, await finishedRatioFor(prisma, accountId))
    const completed = existing?.completed === true ? true : computedCompleted

    // See recordEpisodeWatch's matching comment - only look up if not
    // already confirmed.
    const debridService = existing?.debridService
      || await findDebridServiceForWatch(prisma, { accountId: accountIdValue, userId, title: itemName, watchedAt, users, type: 'movie' })

    // Upsert the movie watch (updates watchedAt if already exists)
    await prisma.movieWatchHistory.upsert({
      where: {
        accountId_userId_itemId: {
          accountId: accountIdValue,
          userId,
          itemId
        }
      },
      create: {
        accountId: accountIdValue,
        userId,
        itemId,
        itemName,
        poster,
        profileLabel,
        profileKey,
        watchedAt,
        durationSeconds,
        debridService,
        completed
      },
      update: {
        watchedAt: effectiveWatchedAt, // Only move forward on real new progress - see MEANINGFUL_PROGRESS_SECONDS
        itemName, // Update in case name changed
        poster, // Update in case poster changed
        profileLabel,
        profileKey,
        durationSeconds,
        ...(debridService ? { debridService } : {}),
        // Only write when we have a verdict, and never downgrade a prior true.
        ...(completed !== null && completed !== undefined ? { completed } : {})
      }
    })

    // Same completion EDGE as recordEpisodeWatch - see its comment.
    if (existing?.completed !== true && completed === true) {
      try {
        const { emitAutomationEvent } = require('./automation/engine')
        await emitAutomationEvent(prisma, accountIdValue, 'watch.finished', {
          username: users?.find?.((u) => u.id === userId)?.username || '',
          userId,
          itemName,
          itemId,
          contentType: 'movie',
          season: null,
          episode: null,
        })
      } catch { /* emit never throws; guards the require itself */ }
    }

    // Brand-new row with no WatchSession at all for this item - the proxy
    // never had a chance to notify. See notifyNativeWatchDetected's comment.
    // Also gated on watchedAt being recent - see NOTIFY_RECENCY_WINDOW_MS's
    // comment.
    if (!existing && !session && (Date.now() - watchedAt.getTime()) <= NOTIFY_RECENCY_WINDOW_MS) {
      notifyNativeWatchDetected(prisma, accountIdValue, {
        title: itemName, poster, itemType: 'movie', season: null, episode: null, userId, users, itemId,
      })
    }

    return true
  } catch (error) {
    // Silently fail - movie history is optional
    if (error.code !== 'P2002') { // Ignore unique constraint errors
      console.warn(`[MetricsProcessor] Error recording movie watch:`, error.message)
    }
    return false
  }
}

// How much past the real elapsed time a position-based provider's progress
// may add in one observation - one activity-monitor pass, with room to spare.
const WALL_CLOCK_SLACK_SECONDS = 120
// The same room for a provider whose saves carry their own times (Nuvio).
const SAVED_AT_STOPS_SLACK_SECONDS = 60
// The smallest step such a provider's progress is recorded in (see the
// minimum-delta comment in processLibraryItem).
const WALL_CLOCK_MIN_DELTA_SECONDS = 10
// How recently a title must have been played for a too-small advance to be
// carried to the next pass rather than let go (see processLibraryItem).
const HOLD_BASELINE_WINDOW_MS = 5 * 60 * 1000
// How recently a title seen for the first time must have been played for the
// progress already on it to count (see processLibraryItem).
const FIRST_SIGHTING_WINDOW_MS = 24 * 60 * 60 * 1000
// Progress carried over from another sign-in (see carriedFromElsewhere): how
// close two positions must be to be the same resume point, the smallest jump
// looked at, how many account days back the other sign-in's position counts,
// and how far into the runtime a position is left alone because finishing
// puts every app at the end.
const CARRIED_TOLERANCE_MS = 90 * 1000
const CARRIED_MIN_SECONDS = 10 * 60
const CARRIED_WINDOW_DAYS = 2
const CARRIED_END_RATIO = 0.9
const DAY_MS = 24 * 60 * 60 * 1000

/** What streamStart.js matches a stream by. */
const streamOf = (item) => ({ title: item.name, series: item.type === 'series' })

/**
 * Seconds to credit for a title on its first sighting: its position in the
 * video, bounded by the lifetime figure and by the runtime. Zero unless the
 * runtime is known and it was played within the last day.
 */
function firstSightingSeconds(state, lastWatched) {
  const playedAt = lastWatched instanceof Date ? lastWatched.getTime() : NaN
  if (!Number.isFinite(playedAt) || Math.abs(Date.now() - playedAt) > FIRST_SIGHTING_WINDOW_MS) return 0
  const runtimeMs = Number(state?.duration ?? NaN)
  // Stremio's lifetime figure stays at 0 through a title's first video, so
  // the time played in this video stands in for it.
  const overallMs = Math.max(Number(state?.overallTimeWatched) || 0, Number(state?.timeWatched) || 0)
  if (!(runtimeMs > 0) || !(overallMs > 0)) return 0
  const positionMs = Number(state?.timeOffset ?? NaN)
  const bounds = [overallMs, runtimeMs]
  if (positionMs > 0) bounds.push(positionMs)
  return Math.floor(Math.min(...bounds) / 1000)
}

/**
 * Whether a jump in a title's progress is a resume point carried over from
 * another sign-in rather than watching: it lands, within a minute and a half,
 * on the spot another sign-in on this account reached for the same video in
 * the last couple of days. Real case (Nov 15 2026): Nuvio's Main Profile went
 * from 7 minutes to 1h59m two minutes after the AIOStreams sign-in got there,
 * and the same 1h52m was booked a second time.
 *
 * Left alone, so ordinary viewing is never lost: jumps under ten minutes
 * (live progress, short sittings), positions near the end (finishing puts
 * every app there), and titles with no known runtime to tell. Two people
 * pausing their own copies at the same spot would look the same - rare enough
 * to accept against counting a film twice. Any failure reads as "not carried".
 */
async function carriedFromElsewhere(prisma, { accountId, userId, itemId, videoId, positionMs, runtimeMs, todayDate }) {
  if (!(positionMs > 0) || !(runtimeMs > 0) || positionMs >= runtimeMs * CARRIED_END_RATIO) return null
  try {
    const todayMs = new Date(todayDate).getTime()
    const since = new Date((Number.isFinite(todayMs) ? todayMs : Date.now()) - CARRIED_WINDOW_DAYS * DAY_MS)
    const rows = await prisma.watchSnapshot.findMany({
      where: { accountId, itemId, userId: { not: userId }, date: { gte: since } },
      select: { userId: true, videoId: true, timeOffset: true, overallTimeWatched: true, timeWatched: true },
    })
    if (!Array.isArray(rows)) return null
    // A film's video is its own id, or nothing, depending on the app.
    const videoOf = (v) => (!v || v === itemId ? '' : String(v))
    const near = (v) => {
      const ms = Number(v)
      return Number.isFinite(ms) && ms > 0 && Math.abs(ms - positionMs) <= CARRIED_TOLERANCE_MS
    }
    // A snapshot's position, and its furthest point where that is a position
    // too (Stremio's overallTimeWatched is a lifetime figure instead).
    return rows.find((r) => videoOf(r.videoId) === videoOf(videoId) && (near(r.timeOffset) || (!r.timeWatched && near(r.overallTimeWatched)))) || null
  } catch {
    return null
  }
}

// Ratio of runtime a movie's position must drop below to count as "restarted".
const REWATCH_ARM_RATIO = 0.15

/**
 * Rewatch detection for MOVIES. A small, deliberately isolated state machine
 * that only ever writes rewatchCount / rewatchArmed on MovieWatchHistory -
 * never any watch-time, delta, snapshot, or activity field - so it physically
 * cannot inflate Watch Time (the recurring failure mode this codebase guards
 * against everywhere else).
 *
 * How it works, using the live playback position (state.timeOffset) against
 * the movie's runtime (state.duration):
 *   - Only a movie that has ALREADY been completed once can be rewatched, so
 *     we do nothing until completed === true.
 *   - "arm" when a finished movie's position dips back near the start
 *     (<= REWATCH_ARM_RATIO of runtime): the viewer started it over. This runs
 *     from processLibraryItem, which sees every library item every poll (no
 *     isActuallyWatched gate), so the low-position moment is observable even
 *     though recordMovieWatch would early-return on it.
 *   - "count" when an armed movie's position reaches the end again
 *     (>= COMPLETE_RATIO): increment rewatchCount and disarm. One increment per
 *     dip-then-finish cycle - the persistent rewatchArmed flag is what makes it
 *     edge-triggered rather than firing every poll while near the end.
 * Series are intentionally out of scope: their timeOffset is per-episode, so a
 * reset is just the next episode starting, not a rewatch.
 *
 * While armed it also keeps rewatchReachedMs, the furthest point this rewatch
 * has reached (set at the dip, only ever raised, cleared at the finish). The
 * per-day record measures a rewatch from it (rewatchReachedMs below), and
 * there every move still passes the real-time caps and must be a newer save,
 * so what it can add is bounded by the time that really passed.
 */
async function detectMovieRewatch(prisma, accountId, userId, item) {
  try {
    if (item.type !== 'movie') return
    const itemId = item._id || item.id
    if (!itemId) return
    const dur = Number(item.state?.duration || 0)
    const off = Number(item.state?.timeOffset || 0)
    if (!(dur > 0) || !(off >= 0)) return
    const ratio = off / dur

    const row = await prisma.movieWatchHistory.findUnique({
      where: { accountId_userId_itemId: { accountId: accountId || 'default', userId, itemId } },
      select: { completed: true, rewatchArmed: true, rewatchReachedMs: true }
    })
    // Only a previously-finished movie can be rewatched; if there's no row yet
    // (or it was never completed) there's nothing to detect.
    if (!row || row.completed !== true) return

    const where = { accountId_userId_itemId: { accountId: accountId || 'default', userId, itemId } }
    if (!row.rewatchArmed && ratio <= REWATCH_ARM_RATIO) {
      await prisma.movieWatchHistory.update({ where, data: { rewatchArmed: true, rewatchReachedMs: Math.round(off) } })
    } else if (row.rewatchArmed && ratio >= await finishedRatioFor(prisma, accountId)) {
      await prisma.movieWatchHistory.update({
        where,
        data: { rewatchArmed: false, rewatchCount: { increment: 1 }, rewatchReachedMs: null }
      })
    } else if (row.rewatchArmed && !(off <= (row.rewatchReachedMs ?? -1))) {
      // The rewatch's furthest point only ever rises; going back leaves it.
      await prisma.movieWatchHistory.update({ where, data: { rewatchReachedMs: Math.round(off) } })
    }
  } catch (error) {
    // Best-effort only - rewatch tracking must never block metrics processing.
    if (error?.code !== 'P2002') {
      console.warn(`[MetricsProcessor] Rewatch detection failed for ${userId}/${item?._id || item?.id}:`, error.message)
    }
  }
}

/**
 * Where a rewatch in progress has reached (ms), or null when the film is not
 * being rewatched - see detectMovieRewatch. Never throws.
 */
async function rewatchReachedMs(prisma, accountId, userId, itemId) {
  try {
    const row = await prisma.movieWatchHistory.findUnique({
      where: { accountId_userId_itemId: { accountId: accountId || 'default', userId, itemId } },
      select: { completed: true, rewatchArmed: true, rewatchReachedMs: true }
    })
    const reached = Number(row?.rewatchReachedMs)
    return row && row.completed === true && row.rewatchArmed && row.rewatchReachedMs != null && Number.isFinite(reached) ? reached : null
  } catch {
    return null
  }
}

/**
 * Get the most recent snapshot for an item on or before today.
 * This lets us compute deltas within the same day as well as across days.
 */
async function getPreviousSnapshot(prisma, accountId, userId, itemId, today, timeZone) {
  const todayDate = getAccountDateString(today, timeZone)

  try {
    const snapshot = await prisma.watchSnapshot.findFirst({
      where: {
        accountId: accountId || 'default',
        userId,
        itemId,
        date: {
          lte: new Date(todayDate)
        }
      },
      orderBy: {
        date: 'desc'
      }
    })
    return snapshot
  } catch (error) {
    console.warn(
      `[MetricsProcessor] Error fetching previous snapshot for ${userId}/${itemId}:`,
      error.message
    )
    return null
  }
}

/**
 * Highest overallTimeWatched ever recorded for this (user, item), across all
 * history - not just the single most recent snapshot. Nuvio's multi-profile
 * merge (server/providers/nuvio.js) falls back to an empty progress array
 * for a profile whose sync_pull_watch_progress call fails transiently on a
 * given poll; if a second, unrelated profile happens to have watched the
 * same item long ago and is fetched successfully that same poll, its old,
 * frozen reading can briefly become the only available data for that item -
 * a real regression that self-corrects the moment the active profile's next
 * poll succeeds. Comparing against the single prior snapshot treats that
 * recovery-back-up-to-an-old-value as new watching (confirmed real case:
 * a snapshot dropped from 6543120 to 909494 across two profile-fetch
 * failures, then "recovered" to exactly 6389553 - a value already recorded
 * six days earlier - producing a bogus 5480-second delta). Comparing
 * against the running max instead means recovering to a previously-seen
 * value can never register as progress, since the max already accounts for
 * it. This can only ever reduce a delta relative to the old single-snapshot
 * comparison, never inflate one - a real rewatch that resets progress to
 * near-zero and climbs back up would also be suppressed, which is an
 * accepted tradeoff consistent with this app's existing "one History row
 * per title, a rewatch moves the card rather than duplicating it" design.
 */
//
// The same goes for timeWatched, Stremio's time played in one video, which is
// kept per video the same way.
async function getMaxSeen(prisma, accountId, userId, itemId, videoId = null) {
  try {
    const snapshots = await prisma.watchSnapshot.findMany({
      // Scoped to the same episode (videoId) when known - a series' overallTimeWatched
      // is only genuinely monotonic WITHIN one episode (see the episode-change
      // handling in processLibraryItem for why mixing episodes here reintroduces
      // the exact bug this function was built to prevent, just from the other
      // direction). videoId is null for movies, where this scoping is a no-op.
      where: { accountId: accountId || 'default', userId, itemId, videoId },
      select: { overallTimeWatched: true, timeWatched: true }
    })
    let overall = null
    let timeWatched = null
    for (const s of snapshots) {
      if (s.overallTimeWatched) {
        const value = BigInt(s.overallTimeWatched)
        if (overall === null || value > overall) overall = value
      }
      if (s.timeWatched) {
        const value = BigInt(s.timeWatched)
        if (timeWatched === null || value > timeWatched) timeWatched = value
      }
    }
    return { overall, timeWatched }
  } catch (error) {
    console.warn(
      `[MetricsProcessor] Error fetching max snapshot for ${userId}/${itemId}:`,
      error.message
    )
    return { overall: null, timeWatched: null }
  }
}

/**
 * Check if snapshot values have changed
 */
function hasChanged(previous, current) {
  if (!previous) return true // First time seeing this item

  const prevOverall = previous.overallTimeWatched ? BigInt(previous.overallTimeWatched) : 0n
  const currOverall = current.overallTimeWatched ? BigInt(current.overallTimeWatched) : 0n

  const prevOffset = previous.timeOffset ? BigInt(previous.timeOffset) : 0n
  const currOffset = current.timeOffset ? BigInt(current.timeOffset) : 0n

  // Changed if overallTimeWatched or timeOffset changed
  return prevOverall !== currOverall || prevOffset !== currOffset
}

/**
 * Process a single library item and store snapshot/delta
 */
// `userId` keys the item's progress baselines (snapshots). `recordUserId`,
// when given, is who the viewing is recorded for - history and watch time.
// They differ only for a merged person's absorbed login (see
// activityMonitor.js): its baselines stay apart from the main login's,
// because Stremio and Nuvio count progress differently, while what it
// watched lands on the person.
async function processLibraryItem(prisma, accountId, userId, item, today, users = [], { recordUserId = userId } = {}) {
  try {
    const itemId = item._id || item.id
    if (!itemId || !item.type) return { snapshotCreated: false, activityCreated: false }
    // No title at all from the provider's own library (confirmed real case:
    // a raw/direct stream with no proper Cinemeta-backed catalog entry lands
    // in Stremio/Nuvio's library nameless) - skip snapshot/WatchActivity/
    // history entirely rather than count a placeholder toward Watch Time
    // Today with nothing real to show for it. Same guard as
    // sessionTracker.js's own library loop.
    if (!item.name || !String(item.name).trim()) return { snapshotCreated: false, activityCreated: false }

    const accountIdValue = accountId || 'default'
    const timeZone = await resolveAccountTimezone(prisma, accountIdValue)
    const todayDate = getAccountDateString(today, timeZone)

    // Get previous snapshot (for baseline comparison)
    const previous = await getPreviousSnapshot(prisma, accountIdValue, userId, itemId, today, timeZone)

    // Current state
    const current = {
      overallTimeWatched: item.state?.overallTimeWatched ? String(item.state.overallTimeWatched) : null,
      timeOffset: item.state?.timeOffset ? String(item.state.timeOffset) : null,
      // Stremio's time played in this video. Its overallTimeWatched only takes
      // in a video's time once the title moves on to the next one (measured
      // 2026-11-02: it stayed at 0 through a whole first episode and did not
      // move again through the second), so this is what shows watching as it
      // happens. Nuvio and Jellyfin leave it at 0.
      timeWatched: Number(item.state?.timeWatched) > 0 ? String(Math.floor(Number(item.state.timeWatched))) : null,
      // Which episode this poll's overallTimeWatched/timeOffset actually
      // describes. For a series, item is one row per SHOW (itemId stays
      // constant across episodes) - video_id is what actually changes.
      videoId: item.state?.video_id || null,
      lastWatched: item.state?.lastWatched ? new Date(item.state.lastWatched) : null,
      mtime: item._mtime ? new Date(item._mtime) : null
    }

    // Always fetch the latest snapshot for today (if it exists)
    let latestSnapshot = await prisma.watchSnapshot.findFirst({
      where: {
        accountId: accountIdValue,
        userId,
        itemId,
        date: new Date(todayDate)
      }
    })

    // If no snapshot for today exists, use previous (from yesterday or earlier)
    if (!latestSnapshot) {
      latestSnapshot = previous
    }

    // Store the old snapshot value for delta calculation
    const oldSnapshotValue = latestSnapshot?.overallTimeWatched || null

    // A series' overallTimeWatched is only monotonic WITHIN one episode -
    // Nuvio's own position for the show resets to a small value every time
    // the viewer advances to a new episode (confirmed: nuvio.js maps a
    // series' progress row to overallTimeWatched = p.position, the same
    // per-episode value as timeOffset, not a true lifetime counter the way
    // Stremio's is - see docs/DEVELOPMENT.md's Watch tracking notes). Without this
    // check, the code below treated that legitimate reset as either a
    // regression to reject (silently dropping the new episode's watch time
    // entirely, since it never exceeds the old episode's higher max) or a
    // multi-profile-merge glitch to clamp back up (see the clamp comment
    // further down) - both wrong here. video_id changing between polls for
    // the same itemId (itemId stays the show's base ID for series, per
    // getBaseItemId's own comment) is what actually distinguishes a real
    // episode change from either of those.
    const previousVideoId = latestSnapshot?.videoId || null
    const episodeChanged = !!(current.videoId && previousVideoId && current.videoId !== previousVideoId)

    let snapshotCreated = false
    let activityCreated = false

    // Check if current library value differs from latest snapshot
    // Within one video only a higher timeWatched is news: the snapshot keeps the
    // most seen, so a lower reading would otherwise be rewritten on every pass.
    const timeWatchedMoved = !!current.timeWatched && !!latestSnapshot && (
      !latestSnapshot.timeWatched ||
      latestSnapshot.videoId !== current.videoId ||
      BigInt(current.timeWatched) > BigInt(latestSnapshot.timeWatched)
    )
    const snapshotChanged = !latestSnapshot ||
      BigInt(latestSnapshot.overallTimeWatched || '0') !== BigInt(current.overallTimeWatched || '0') ||
      timeWatchedMoved
    const hasProgress = !!(current.overallTimeWatched || current.timeWatched)
    // A snapshot from before, holding either counter.
    const seenBefore = !!(oldSnapshotValue || latestSnapshot?.timeWatched)

    // Decide whether to record an activity delta - this part is pure
    // decision-making (reads only), the actual writes happen atomically
    // below.
    // Highest overallTimeWatched ever recorded for this (user,item) across all
    // days - the monotonic high-water-mark. Computed once and reused for BOTH
    // the delta baseline below AND clamping the snapshot write further down, so
    // the snapshot can never regress it (see the clamp comment at the write).
    // Scoped to the current episode (videoId) - see getMaxSeen's
    // own comment for why mixing episodes here would reintroduce this same
    // class of bug from the other direction.
    let maxSeenBig = null
    let maxTimeWatchedBig = null
    if (hasProgress) {
      try {
        const maxSeen = await getMaxSeen(prisma, accountIdValue, userId, itemId, current.videoId)
        maxSeenBig = maxSeen.overall
        maxTimeWatchedBig = maxSeen.timeWatched
      } catch {}
    }

    let activityDeltaSeconds = null
    // Progress seen on this pass that was too little to record on its own.
    let unrecordedDeltaSeconds = 0
    if (hasProgress && snapshotChanged) {
      let totalDeltaSeconds = 0

      if (seenBefore && !episodeChanged) {
        // A finished film started over, on a provider whose figure is where
        // playback stands: the furthest point the first viewing reached says
        // nothing about this one, and measuring against it counted a rewatch
        // only once it passed that point (Dec 13 2026: 22 seconds recorded for
        // a film rewatched to its 68th minute). The rewatch's own furthest
        // point is the baseline instead (see detectMovieRewatch). Stremio's
        // lifetime counter keeps growing through a rewatch, so it is not
        // affected.
        const rewatchFromMs = item.type === 'movie' && (item.state?.wallClockCapped || item.state?.savedAtStops)
          ? await rewatchReachedMs(prisma, accountIdValue, recordUserId, itemId)
          : null
        // Existing item: calculate delta from the highest overallTimeWatched
        // ever recorded for this item, not just the single most recent
        // snapshot - see getMaxSeen's comment for why. Falls
        // back to the plain prior-snapshot comparison only in the
        // practically-unreachable case where the max lookup itself fails.
        const deltaBaseline = rewatchFromMs !== null ? BigInt(rewatchFromMs)
          : maxSeenBig !== null ? maxSeenBig : (oldSnapshotValue ? BigInt(oldSnapshotValue) : null)
        const overallDeltaMs = (current.overallTimeWatched && deltaBaseline !== null)
          ? BigInt(current.overallTimeWatched) - deltaBaseline
          : 0n
        // Stremio's time played in this video, against the most it was ever
        // seen at for this same video - so a stale copy of the library written
        // back by another device, or a replay that starts the counter over,
        // adds nothing until it passes what was already counted. No baseline
        // for this video yet (its first sighting) adds nothing either.
        const timeWatchedDeltaMs = (current.timeWatched && maxTimeWatchedBig !== null)
          ? BigInt(current.timeWatched) - maxTimeWatchedBig
          : 0n
        // An app whose lifetime figure does grow while playing moves both
        // counters for the same minutes, so the larger of the two counts, never
        // their sum.
        const totalDeltaMs = overallDeltaMs > timeWatchedDeltaMs ? overallDeltaMs : timeWatchedDeltaMs

        // Only create activity if delta is significant (> 60 seconds) and positive
        if (totalDeltaMs > 0) {
          totalDeltaSeconds = Number(totalDeltaMs / 1000n)
        }

        // A Jellyfin server reports where playback IS, not time spent: seeking
        // ahead, or marking a title played halfway through, moves it without
        // anyone watching. For those items a jump adds no more than the real
        // time between this observation and the last one, plus the length of
        // a pass. Only the Jellyfin provider sets this flag, so Stremio and
        // Nuvio are counted exactly as before.
        //
        // Nuvio reports a position too, saved when playback pauses, seeks,
        // ends or exits, each save stamped with its own time. Skipping the
        // credits moved it twelve minutes in six and all twelve were booked
        // (state.savedAtStops, set by the Nuvio provider). Only applied when
        // the newer save really is later than the one before it.
        const jumpSlackSeconds = item.state?.wallClockCapped ? WALL_CLOCK_SLACK_SECONDS
          : item.state?.savedAtStops ? SAVED_AT_STOPS_SLACK_SECONDS
            : null
        if (jumpSlackSeconds !== null && totalDeltaSeconds > 0) {
          const prevAt = latestSnapshot?.lastWatched ? new Date(latestSnapshot.lastWatched).getTime() : NaN
          const currAt = current.lastWatched ? current.lastWatched.getTime() : NaN
          if (Number.isFinite(prevAt) && Number.isFinite(currAt) && (item.state?.wallClockCapped || currAt > prevAt)) {
            const capSeconds = Math.max(0, Math.floor((currAt - prevAt) / 1000)) + jumpSlackSeconds
            totalDeltaSeconds = Math.min(totalDeltaSeconds, capSeconds)
          }
          // A sitting's first save has no earlier save of its own, so the
          // time since the last one can be a day: the time since the stream
          // opened bounds it instead (streamStart.js).
          if (item.state?.savedAtStops && Number.isFinite(prevAt)) {
            totalDeltaSeconds = await limitToStreamStart(prisma, totalDeltaSeconds, {
              ...streamOf(item), accountId: accountIdValue, userIds: [userId, recordUserId], users, afterMs: prevAt,
            })
          }
          // A rewatch's baseline sits low, so an old spot bouncing back (a
          // second device, a profile merge) would read as a long climb: during
          // a rewatch only a save newer than the last one counts at all.
          if (rewatchFromMs !== null && !(Number.isFinite(prevAt) && Number.isFinite(currAt) && currAt > prevAt)) {
            totalDeltaSeconds = 0
          }
        }
      } else {
        // Either first-time ever seeing this item (no prior snapshot exists),
        // or a new episode just started (episodeChanged) - either way,
        // oldSnapshotValue isn't a valid baseline for THIS observation's
        // delta. overallTimeWatched can represent CUMULATIVE watch time
        // across many past sessions/episodes, not "new today" - treating the
        // whole absolute value as today's delta produced wildly inflated
        // one-time entries (confirmed: a 16.5-hour single entry for one
        // series, created in a single instant). Just establish the
        // baseline with zero delta here; real incremental watching gets
        // captured correctly starting from the next observation onward.
        totalDeltaSeconds = 0
        // One exception, tightly bounded: a title seen for the very first
        // time that was played within the last day. A provider that only
        // writes progress at pause or stop shows a new title with its first
        // sitting already on it, and counting none of that left every new
        // title short (a 98-minute film watched in one evening totalled 72).
        // What counts is where playback stands in THIS video, never the
        // lifetime figure, and never more than its runtime - so a library
        // entry from long ago, or a series with hours behind it, still adds
        // nothing. Not for a new episode of a known show (flipping between
        // two episodes would count each again), and not for providers whose
        // position can jump without anyone watching.
        if (!seenBefore && !item.state?.wallClockCapped) {
          totalDeltaSeconds = firstSightingSeconds(item.state, current.lastWatched)
          // A new title opened, skipped ahead in and paused has the skip in
          // its position: no more than its stream has been open.
          totalDeltaSeconds = await limitToStreamStart(prisma, totalDeltaSeconds, {
            ...streamOf(item), accountId: accountIdValue, userIds: [userId, recordUserId], users, afterMs: null,
          })
        }
      }

      // Progress that arrived from somewhere else is not watching here: a
      // resume point SlickSync wrote itself (Copy watch history, Keep in
      // step), or one carried over from another sign-in (see
      // carriedFromElsewhere). The baseline still moves to it below, so what
      // is played from there on counts as usual.
      if (totalDeltaSeconds > 0) {
        let carriedFrom = null
        // A copy into a merged person's absorbed login is noted under the
        // person (watchCopy's signInId), not the login's own id.
        if (ownWrites.isOwn(userId, itemId, item) || (recordUserId !== userId && ownWrites.isOwn(recordUserId, itemId, item))) {
          carriedFrom = 'a copy SlickSync wrote'
        } else if (totalDeltaSeconds >= CARRIED_MIN_SECONDS) {
          const offsetMs = Number(item.state?.timeOffset)
          const match = await carriedFromElsewhere(prisma, {
            accountId: accountIdValue,
            userId,
            itemId,
            videoId: current.videoId,
            // Where playback stands. Nuvio and Jellyfin have no other figure;
            // Stremio's overallTimeWatched is a lifetime count, never used.
            positionMs: offsetMs > 0 ? offsetMs : (current.timeWatched ? NaN : Number(current.overallTimeWatched)),
            runtimeMs: Number(item.state?.duration),
            todayDate,
          })
          if (match) carriedFrom = 'the spot another sign-in reached'
        }
        if (carriedFrom) {
          console.log(`[MetricsProcessor] Not counting ${totalDeltaSeconds}s for ${userId}/${itemId}: progress from ${carriedFrom}, not watched here`)
          totalDeltaSeconds = 0
        }
      }

      // Get the most recent activity for this item to see when we last recorded
      // We only want to subtract activities that were recorded AFTER the snapshot baseline was set
      const mostRecentActivity = await prisma.watchActivity.findFirst({
        where: {
          accountId: accountIdValue,
          userId: recordUserId,
          itemId,
          date: new Date(todayDate)
        },
        orderBy: {
          createdAt: 'desc'
        }
      })

      // If we have a recent activity, check if it was created very recently (within last 30 seconds)
      // This prevents double-counting if we just created an activity in a previous processing cycle
      let shouldSubtractRecent = false
      let recentRecordedSeconds = 0

      if (mostRecentActivity) {
        const secondsSinceLastActivity = (new Date() - mostRecentActivity.createdAt) / 1000
        // Only subtract if activity was created in the last 30 seconds (very recent, might be duplicate)
        if (secondsSinceLastActivity < 30) {
          shouldSubtractRecent = true
          recentRecordedSeconds = mostRecentActivity.watchTimeSeconds
        }
      }

      // Calculate remaining delta: total delta minus what we've very recently recorded (if any)
      const remainingDeltaSeconds = totalDeltaSeconds - recentRecordedSeconds

      // Record the remaining delta (if >= 60 seconds)
      // Note: We record the FULL delta, not just remaining, because:
      // 1. The snapshot represents the baseline we've accounted for
      // 2. When snapshot updates, it means library increased, so we should record that increase
      // 3. The only exception is if we JUST created an activity (within 30 seconds), then we skip to avoid duplicates
      // A Jellyfin server is read every pass while something plays, so its
      // progress arrives a minute at a time - often a second or two under
      // 60. The snapshot advances either way, so the 60-second floor meant
      // for providers that report in bigger steps would throw much of that
      // viewing away.
      const minDeltaSeconds = item.state?.wallClockCapped ? WALL_CLOCK_MIN_DELTA_SECONDS : 60
      if (remainingDeltaSeconds >= minDeltaSeconds && !shouldSubtractRecent) {
        activityDeltaSeconds = totalDeltaSeconds
      } else {
        unrecordedDeltaSeconds = totalDeltaSeconds
        if (shouldSubtractRecent) {
          // Log when we skip creating activity due to very recent activity
          console.log(`[MetricsProcessor] Skipping activity creation for ${userId}/${itemId}: recent activity created ${Math.floor((new Date() - mostRecentActivity.createdAt) / 1000)}s ago`)
        }
      }
    }

    // An advance too small to record used to move the baseline anyway, so
    // those seconds were gone for good - a title whose progress arrives in
    // steps just under a minute lost most of its time that way. While the
    // title is still being played the baseline now stays where it is and the
    // next pass measures from it: two 40-second advances make one 80-second
    // entry instead of nothing. Once the title has gone quiet the short tail
    // is let go as before, so a stopped title is not re-examined on every
    // pass for ever. The baseline only ever lags by this - it is never
    // lowered, so the high-water mark below keeps its meaning.
    let holdBaseline = false
    if (activityDeltaSeconds === null && unrecordedDeltaSeconds > 0) {
      const movedAt = (current.lastWatched || current.mtime)?.getTime()
      holdBaseline = Number.isFinite(movedAt) && Math.abs(Date.now() - movedAt) <= HOLD_BASELINE_WINDOW_MS
    }
    const writeSnapshot = snapshotChanged && hasProgress && !holdBaseline

    // Record the activity delta (if any) and advance the snapshot baseline
    // together in one transaction. These used to be two separate writes -
    // if the process was interrupted between them (e.g. a container
    // restart landing mid-cycle, which the activity monitor's immediate
    // on-boot poll makes a real possibility whenever a deploy happens
    // while a previous cycle's snapshot write hadn't committed yet), the
    // activity got recorded but the baseline never advanced - so the next
    // poll recomputed and recorded the EXACT SAME delta again. Confirmed
    // with real data: the same item's delta appearing 2-3 times
    // identically within one day, wildly inflating Watch Time Today.
    // Wrapping both writes atomically means either both land or neither
    // does, so a mid-cycle interruption can no longer leave the delta
    // recorded without the baseline that's supposed to prevent recording
    // it again.
    if (activityDeltaSeconds !== null || writeSnapshot) {
      const ops = []
      if (activityDeltaSeconds !== null) {
        ops.push(prisma.watchActivity.create({
          data: {
            accountId: accountIdValue,
            userId: recordUserId,
            itemId,
            date: new Date(todayDate),
            watchTimeSeconds: activityDeltaSeconds,
            itemType: item.type,
            // Which episode this delta belongs to. The delta was already
            // computed against a baseline scoped to this same videoId (see
            // maxSeenBig above), so recording it keeps the row as specific as
            // the number already was. null for movies.
            videoId: current.videoId || null,
            // The Nuvio profile it was watched under, so the time can follow
            // the profile if it is ever given to someone else.
            profileLabel: item.state?.profileLabel || item.state?.nuvioProfile || null,
            profileKey: (item.state?.profileLabel && item.state?.profileKey) || null
          }
        }))
      }
      if (writeSnapshot) {
        // Clamp the stored overallTimeWatched to the monotonic high-water-mark:
        // never let a snapshot regress below the max ever seen for THIS episode
        // (maxSeenBig is scoped by videoId above). WITHIN one episode,
        // overallTimeWatched only ever grows in reality, so a same-episode drop
        // is always a data artifact - specifically Nuvio's multi-profile merge
        // transiently dropping a profile's progress (documented in docs/DEVELOPMENT.md).
        // Before this clamp, that drop overwrote the snapshot LOWER, which erased
        // the high-water-mark getMaxSeen relies on - so when the
        // value recovered, the recovery re-registered as a fresh delta, over and
        // over (confirmed real case 2026-07-30: the identical 19104-second delta
        // recorded 8x in one day for one series, inflating Watch Time Today by
        // 5+ hours). Keeping overallTimeWatched monotonic per-episode makes a
        // drop-then-recover a no-op by construction, while a genuine episode
        // change (different videoId) naturally clamps against nothing (no prior
        // snapshot exists yet for the new episode) and stores the new value as
        //-is. timeOffset / lastWatched / mtime still reflect current (those
        // legitimately move).
        const currOverallBig = current.overallTimeWatched ? BigInt(current.overallTimeWatched) : null
        const overallToStore = (maxSeenBig !== null && (currOverallBig === null || maxSeenBig > currOverallBig))
          ? maxSeenBig.toString()
          : current.overallTimeWatched
        // Same rule for Stremio's per-video counter.
        const currTimeWatchedBig = current.timeWatched ? BigInt(current.timeWatched) : null
        const timeWatchedToStore = (maxTimeWatchedBig !== null && (currTimeWatchedBig === null || maxTimeWatchedBig > currTimeWatchedBig))
          ? maxTimeWatchedBig.toString()
          : current.timeWatched
        ops.push(prisma.watchSnapshot.upsert({
          where: {
            accountId_userId_itemId_date: {
              accountId: accountIdValue,
              userId,
              itemId,
              date: new Date(todayDate)
            }
          },
          create: {
            accountId: accountIdValue,
            userId,
            itemId,
            date: new Date(todayDate),
            overallTimeWatched: overallToStore,
            timeOffset: current.timeOffset,
            timeWatched: timeWatchedToStore,
            videoId: current.videoId,
            lastWatched: current.lastWatched,
            mtime: current.mtime
          },
          update: {
            overallTimeWatched: overallToStore,
            timeOffset: current.timeOffset,
            timeWatched: timeWatchedToStore,
            videoId: current.videoId,
            lastWatched: current.lastWatched,
            mtime: current.mtime
          }
        }))
      }

      try {
        await prisma.$transaction(ops)
        if (activityDeltaSeconds !== null) activityCreated = true
        if (writeSnapshot) {
          snapshotCreated = true
          // Debug: Log snapshot updates for items with significant changes
          if (latestSnapshot && latestSnapshot.overallTimeWatched && current.overallTimeWatched) {
            const deltaMs = BigInt(current.overallTimeWatched) - BigInt(latestSnapshot.overallTimeWatched)
            const deltaSeconds = Number(deltaMs / 1000n)
            if (deltaSeconds >= 60) {
              console.log(`[MetricsProcessor] Updated snapshot for ${userId}/${itemId}: ${latestSnapshot.overallTimeWatched} -> ${current.overallTimeWatched} (delta: ${deltaSeconds}s, activity created: ${activityCreated})`)
            }
          }
        }
      } catch (error) {
        // Ignore duplicate key errors (idempotent)
        if (!error.message.includes('Unique constraint')) {
          console.warn(`[MetricsProcessor] Error recording activity/snapshot for ${userId}/${itemId}:`, error.message)
          console.warn(`[MetricsProcessor] Error stack:`, error.stack)
        }
      }
    }

    // Record episode watch history for series items, or movie watch history
    // for movies. This runs regardless of whether snapshot changed, to
    // capture all watched items.
    if (item.type === 'series' && item.state?.video_id) {
      await recordEpisodeWatch(prisma, accountIdValue, recordUserId, item, users)
    } else if (item.type === 'movie') {
      await recordMovieWatch(prisma, accountIdValue, recordUserId, item, users)
      await detectMovieRewatch(prisma, accountIdValue, recordUserId, item)
    }

    return { snapshotCreated, activityCreated }
  } catch (error) {
    console.warn(`[MetricsProcessor] Error processing item ${item._id || item.id} for user ${userId}:`, error.message)
    return { snapshotCreated: false, activityCreated: false }
  }
}

// Unchanged items are not re-processed every minute.
//
// processLibraryItem is a function of the library item and of database rows
// that only it writes, so feeding it the same item again yields the same
// result - at the cost of four or five database round trips per item. On
// a real library that was several thousand queries a minute, every minute,
// with nothing playing: the single largest consumer of CPU on an idle
// instance. Each (user, item) remembers the item exactly as it was last
// processed, and is skipped while the provider keeps returning the same
// thing.
//
// Two deliberate limits keep this from ever being wrong for long:
// - an item is re-processed in full at least every UNCHANGED_RECHECK_MS,
//   so anything that reads state written elsewhere (proxy confirmation of
//   a short watch, a restored backup) catches up within that window;
// - the day, in the account's timezone, is part of the fingerprint, so the
//   first pass of a new day processes everything.
// The memo is per process: a restart processes everything once.
//
// Nuvio stamps _mtime/_ctime with the fetch time, so those two fields are
// left out of the comparison; they never decide anything on their own (the
// snapshot copies _mtime, but only when the watch state itself moved).
const UNCHANGED_RECHECK_MS = 15 * 60 * 1000
const lastProcessed = new Map() // `${accountId}:${userId}` -> Map(itemId -> { fp, at })

function itemFingerprint(item, todayDate) {
  try {
    // Hashed: only compared for equality, and the full JSON per item was held forever.
    const json = todayDate + '|' + JSON.stringify(item, (key, value) => (key === '_mtime' || key === '_ctime') ? undefined : value)
    return require('crypto').createHash('md5').update(json).digest('hex')
  } catch {
    return null
  }
}

/**
 * Process all library items for a user
 */
async function processUserLibrary(prisma, accountId, userId, library, today = new Date(), users = [], options = {}) {
  if (!library || !Array.isArray(library) || library.length === 0) {
    console.log(`[MetricsProcessor] No library items for user ${userId}`)
    return { snapshotsCreated: 0, activitiesCreated: 0 }
  }

  let processed = 0
  let skipped = 0
  let errors = 0
  let snapshotsCreated = 0
  let activitiesCreated = 0

  const accountIdValue = accountId || 'default'
  let todayDate = ''
  try { todayDate = getAccountDateString(today, await resolveAccountTimezone(prisma, accountIdValue)) } catch { /* fingerprint without the day */ }
  const memoKey = `${accountIdValue}:${userId}`
  const before = lastProcessed.get(memoKey) || new Map()
  const after = new Map()
  const now = Date.now()

  for (const item of library) {
    const itemId = item?._id || item?.id
    const fp = itemId ? itemFingerprint(item, todayDate) : null
    const prev = fp ? before.get(itemId) : null
    if (prev && prev.fp === fp && now - prev.at < UNCHANGED_RECHECK_MS) {
      after.set(itemId, prev)
      skipped++
      continue
    }
    try {
      const result = await processLibraryItem(prisma, accountId, userId, item, today, users, options)
      processed++
      if (result?.snapshotCreated) snapshotsCreated++
      if (result?.activityCreated) activitiesCreated++
      if (fp) after.set(itemId, { fp, at: now })
    } catch (error) {
      errors++
      console.warn(`[MetricsProcessor] Error processing item ${item._id || item.id} for user ${userId}:`, error.message)
    }
  }
  // Items no longer in the library fall out of the memo here.
  lastProcessed.set(memoKey, after)

  if (processed > 0 || errors > 0 || skipped > 0) {
    console.log(`[MetricsProcessor] User ${userId}: Processed ${processed} items (${skipped} unchanged, skipped), ${snapshotsCreated} snapshots, ${activitiesCreated} activities (${errors} errors)`)
  }

  return { snapshotsCreated, activitiesCreated }
}

/**
 * Process metrics for all users in an account
 */
async function processAccountMetrics(prisma, accountId, users, getLibraryForUser, today = new Date(), onlyUserIds = null) {
  const accountIdValue = accountId || 'default'
  let totalProcessed = 0
  let totalErrors = 0
  let totalSnapshots = 0
  let totalActivities = 0

  console.log(`[MetricsProcessor] Processing metrics for account ${accountIdValue}, ${users.length} users`)

  for (const user of users) {
    // A read asked for by one person (activityMonitor.checkActivityForUser).
    if (onlyUserIds && !onlyUserIds.has(user.__recordAs || user.id)) continue
    try {
      const library = await getLibraryForUser(user)
      if (library && Array.isArray(library) && library.length > 0) {
        console.log(`[MetricsProcessor] Processing ${library.length} items for user ${user.id}`)
        // A merged person's absorbed login is recorded for that person.
        const result = await processUserLibrary(prisma, accountIdValue, user.id, library, today, users, user.__recordAs ? { recordUserId: user.__recordAs } : {})
        totalProcessed += library.length
        if (result) {
          totalSnapshots += result.snapshotsCreated || 0
          totalActivities += result.activitiesCreated || 0
        }
      } else {
        console.log(`[MetricsProcessor] No library items for user ${user.id}`)
      }
    } catch (error) {
      totalErrors++
      console.error(`[MetricsProcessor] Error processing user ${user.id}:`, error.message)
      console.error(`[MetricsProcessor] Error stack:`, error.stack)
    }
  }

  console.log(`[MetricsProcessor] Account ${accountIdValue}: Processed ${totalProcessed} items across ${users.length} users, ${totalSnapshots} snapshots, ${totalActivities} activities (${totalErrors} errors)`)
}

module.exports = {
  processLibraryItem,
  processUserLibrary,
  processAccountMetrics,
  getPreviousSnapshot,
  movesWatchedAt
}

