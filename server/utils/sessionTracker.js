/**
 * Session Tracker - Tracks individual watch sessions with start/end times
 *
 * Logic:
 * - When we detect activity on an item (recent _mtime), check for active session
 * - If no active session exists, create one with startTime = now
 * - If active session exists and same video_id, update duration
 * - If active session exists but different video_id, close old session and start new one
 * - If item activity stopped (old _mtime), close the active session
 */

const { extractSeasonEpisode } = require('./kitsuUtils')
const { resolveAccountTimezone, getAccountDayNumber } = require('./dateUtils')
const { postDiscord, fetchMetadata } = require('./notify')
const { getUserAvatarUrl } = require('./avatarUtils')
const { resolveSinglePoster } = require('./libraryHelpers')
const stremioSaves = require('./stremioSaves')
const ownWrites = require('./ownWrites')
const watchCredit = require('./watchCredit')
const streamStart = require('./streamStart')

// Shares the same debug log file as activityMonitor.js's heartbeat() - one
// combined trace of the whole pipeline from library fetch through gating.
function heartbeat(event, data = {}) {
  try {
    const fs = require('fs')
    const line = `[${new Date().toISOString()}] ${event} ${JSON.stringify(data)}\n`
    require('./debugLogFile').appendCapped('/app/data/activity-monitor-debug.log', line)
  } catch {}
}

// Intentionally NOT tied to activityMonitor's poll scheduling interval
// (which runs every 1 minute as of v1.9.27) - this is a freshness *window*,
// not a poll frequency, and needs to stay generous regardless of how often
// we check. Nuvio only writes a position/lastWatched checkpoint on
// pause/stop/background, not continuously, so a short window here would
// reintroduce the false-negative bug fixed in v1.9.26 (isActivelyWatching
// concluding "stopped" just because the provider hasn't checkpointed
// recently, even during genuine continuous playback).
const CHECK_INTERVAL_MS = 5 * 60 * 1000 // 5 minutes - freshness window base, not a poll interval

// Ceiling for the wall-clock fallback duration (used only when position data
// isn't available - see both call sites below). A WatchSession row is reused
// across every rewatch of the same item (@@unique on accountId/userId/itemId)
// and startTime only ever moves backward, never forward - if the row somehow
// stays "active" across a much longer stretch than a real single sitting
// (confirmed real case: a session created at a first, brief play stayed
// active until a much later replay, wall-clock fallback then computed ~14h
// from the frozen original startTime), the fallback shouldn't be trusted at
// face value. Capping it stops the absurd display regardless of why the
// session stayed open that long - a real single-sitting watch is never
// anywhere near this long anyway.
const MAX_WALLCLOCK_FALLBACK_SECONDS = 6 * 60 * 60 // 6h

/**
 * Format episode info to match UI display
 * - With season: S{season}E{episode}
 * - Without season (anime): E{episode}
 */
function formatEpisodeInfo(season, episode) {
  if (season !== null && season !== undefined) {
    return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
  }
  return `E${episode}`
}

/**
 * Send Discord notification when a watch session starts (now playing)
 */
async function sendSessionStartNotification(webhookUrl, session, user) {
  try {
    if (!webhookUrl) return

    // Build title with show/movie name and episode info for shows
    let itemTitle = session.itemName || 'Unknown'
    if (session.itemType === 'series' && session.episode !== null && session.episode !== undefined) {
      itemTitle += ` (${formatEpisodeInfo(session.season, session.episode)})`
    }

    // Fetch metadata for additional info
    const metadata = await fetchMetadata(session.itemId, session.itemType, session.videoId)

    const fields = []

    // Field 1: Started timestamp
    const startTime = session.startTime || new Date()
    fields.push({
      name: 'Started',
      value: `<t:${Math.floor(startTime.getTime() / 1000)}:R>`,
      inline: true
    })

    // Field 2: Overview (if available)
    let overviewText = null
    if (session.itemType === 'series' && metadata?.episode?.overview) {
      overviewText = metadata.episode.overview
    } else if (metadata?.description) {
      overviewText = metadata.description
    }

    if (overviewText) {
      fields.push({
        name: 'Overview',
        value: overviewText.length > 1024 ? overviewText.substring(0, 1021) + '...' : overviewText,
        inline: false
      })
    }

    // Field 3: Episode title (for series)
    if (session.itemType === 'series' && metadata?.episode?.title) {
      fields.push({
        name: 'Episode Title',
        value: metadata.episode.title,
        inline: true
      })
    }

    // Field 4: Links (TMDb and IMDb)
    const links = []
    if (metadata?.moviedb_id) {
      const tmdbUrl = session.itemType === 'movie'
        ? `https://www.themoviedb.org/movie/${metadata.moviedb_id}`
        : `https://www.themoviedb.org/tv/${metadata.moviedb_id}`
      links.push(`[TMDb](${tmdbUrl})`)
    }
    if (metadata?.imdb_id) {
      const imdbUrl = `https://www.imdb.com/title/${metadata.imdb_id}`
      links.push(`[IMDb](${imdbUrl})`)
    }

    if (links.length > 0) {
      fields.push({
        name: 'Links',
        value: links.join(' ∙ '),
        inline: true
      })
    }

    // Generate user avatar URL
    const avatarUrl = await getUserAvatarUrl(user.username, user.email, user.colorIndex)

    const embed = {
      title: itemTitle,
      author: {
        name: `${user.username} started watching`,
        icon_url: avatarUrl || undefined
      },
      description: '',
      color: 0x00ff00, // Green color to indicate active/started
      fields: fields,
      timestamp: new Date().toISOString()
    }

    // Add thumbnail (poster)
    if (session.poster) {
      embed.thumbnail = {
        url: session.poster
      }
    }

    // Add footer with SlickSync version
    let appVersion = process.env.NEXT_PUBLIC_APP_VERSION || process.env.APP_VERSION || ''
    if (!appVersion) {
      try { appVersion = require('../../package.json')?.version || '' } catch { }
    }
    if (appVersion) {
      embed.footer = { text: `SlickSync v${appVersion}` }
    }

    await postDiscord(webhookUrl, null, {
      embeds: [embed],
      avatar_url: 'https://raw.githubusercontent.com/iamneur0/slicksync/refs/heads/main/client/public/logo-black.png'
    })

    console.log(`[SessionTracker] Sent now playing notification for user ${user.username}, item: ${session.itemName}`)
    heartbeat('sessionTracker:discord_start_sent', { userId: user.id, itemName: session.itemName })
  } catch (error) {
    // console.warn alone is lost on the next container restart (docker logs
    // aren't persisted to the mounted volume) - confirmed real case
    // (2026-07-29): a "started watching" notification's Discord/push delivery
    // failed once, self-recovered on its own shortly after, and by the time
    // it was investigated the only surviving evidence was an indirect
    // inference from bell-notification/push-lastSeenAt timestamps in the DB -
    // there was no direct record of the failure itself. heartbeat() writes to
    // the same mounted-volume debug log sessionTracker already uses
    // elsewhere in this file, so a delivery failure is diagnosable after a
    // restart instead of requiring that kind of reconstruction.
    console.warn(`[SessionTracker] Failed to send session start notification:`, error.message)
    heartbeat('sessionTracker:discord_start_failed', { userId: user?.id, itemName: session?.itemName, message: error.message })
  }
}

/**
 * Send Discord notification when a proxied watch session ends (the
 * counterpart to sendSessionStartNotification, above). Deliberately lighter
 * than the start notification - no metadata/overview/links re-fetch, just
 * enough to confirm what stopped and roughly how long it ran. The elapsed
 * time shown here is display-only, never written to any duration/history
 * field - the proxy connection's wall-clock lifetime is not real watch
 * time (see docs/DEVELOPMENT.md on why durations come from native only).
 */
async function sendSessionStopNotification(webhookUrl, session, user) {
  try {
    if (!webhookUrl) return

    let itemTitle = session.itemName || 'Unknown'
    if (session.itemType === 'series' && session.episode !== null && session.episode !== undefined) {
      itemTitle += ` (${formatEpisodeInfo(session.season, session.episode)})`
    }

    const fields = []
    if (session.startTime) {
      const elapsedMs = Date.now() - new Date(session.startTime).getTime()
      const mins = Math.max(1, Math.round(elapsedMs / 60000))
      fields.push({ name: 'Watched for', value: mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`, inline: true })
    }

    const avatarUrl = await getUserAvatarUrl(user.username, user.email, user.colorIndex)

    const embed = {
      title: itemTitle,
      author: {
        name: `${user.username} finished watching`,
        icon_url: avatarUrl || undefined
      },
      description: '',
      color: 0x808080, // gray - distinct from the green "started" embed
      fields,
      timestamp: new Date().toISOString()
    }
    if (session.poster) embed.thumbnail = { url: session.poster }

    let appVersion = process.env.NEXT_PUBLIC_APP_VERSION || process.env.APP_VERSION || ''
    if (!appVersion) {
      try { appVersion = require('../../package.json')?.version || '' } catch { }
    }
    if (appVersion) embed.footer = { text: `SlickSync v${appVersion}` }

    await postDiscord(webhookUrl, null, {
      embeds: [embed],
      avatar_url: 'https://raw.githubusercontent.com/iamneur0/slicksync/refs/heads/main/client/public/logo-black.png'
    })

    console.log(`[SessionTracker] Sent stopped-watching notification for user ${user.username}, item: ${session.itemName}`)
    heartbeat('sessionTracker:discord_stop_sent', { userId: user.id, itemName: session.itemName })
  } catch (error) {
    console.warn(`[SessionTracker] Failed to send session stop notification:`, error.message)
    heartbeat('sessionTracker:discord_stop_failed', { userId: user?.id, itemName: session?.itemName, message: error.message })
  }
}

/**
 * Get watch date from library item
 * IMPORTANT: Only use state.lastWatched - this is the actual watch timestamp
 * Do NOT use _mtime - that's just when the library item was modified (e.g., added to library)
 */
function getWatchDate(item) {
  if (item.state?.lastWatched) {
    const d = new Date(item.state.lastWatched)
    if (!isNaN(d.getTime())) return d
  }
  return null
}

/**
 * Check if item is actively being watched.
 * Uses a time-based freshness check alone: lastWatched within the window.
 *
 * Previously also required the watch-state hash to change between two
 * consecutive 5-minute polls before counting as "still watching" (falling
 * back to a time-based check only on the very first observation after a
 * server restart). That state-comparison assumed the provider updates
 * lastWatched/position continuously during playback - but Nuvio only
 * writes a checkpoint on pause/stop/background, not continuously (see the
 * activity-tracking investigation elsewhere in this codebase). During
 * genuine continuous viewing the hash often doesn't change between polls
 * at all, so the comparison concluded "user stopped" while they were
 * actively still watching - a false negative on every poll after the
 * first. Time-based freshness alone is more reliable for this provider's
 * update cadence, at the cost of "Now Playing" potentially lingering up to
 * one window's worth of time after playback genuinely stops.
 *
 * Window at 3.6x (18min) as of this change, up from 3x (15min) - direct user
 * request for a bit more slack after confirming (real production check,
 * 2026-07-20) that a single pause is enough to write a checkpoint, but the
 * "Now Playing" that checkpoint produces then stays showing for the rest of
 * this window even while genuinely paused, not just while still playing -
 * there's no signal that distinguishes the two, only "a checkpoint landed
 * recently." 15min itself was already a deliberate walk-back from 4x
 * (20min) in v1.9.35, after direct user feedback that 20min of lingering
 * after a real stop was too long in practice - so this stops short of that
 * value rather than re-trying it outright. Inherent tension either way:
 * Nuvio's data only tells us "last saved position," never "user just
 * stopped" or "user just paused," so any fixed window trades missing
 * genuine slow-checkpoint sessions against lingering after a real stop/
 * pause. If this still lingers too long in practice, walk it back toward
 * 15min rather than raising it further.
 */
function isActivelyWatching(item, userId, now) {
  const watchDate = getWatchDate(item)
  if (!watchDate) return false

  return (now - watchDate.getTime()) < (CHECK_INTERVAL_MS * 3.6)
}

// The one checkpoint that does say "stopped": a position at the end of the
// runtime. The freshness window above exists because a checkpoint cannot
// tell a pause from a stop - but nothing plays past the end of the file, so
// a position there is playback that has ended, however recent the
// checkpoint is. Confirmed real case (2026-10-04): an episode that finished
// (26:12 of 26:12, Nuvio's final checkpoint) stayed in Now Playing, labelled
// "Paused at 26:12 of 26:12 (100%)", for the whole 18 minutes after.
// 98%, not 100%: players stop a little short of the end (credits, the
// autoplay countdown), and a position inside the last 2% is still a watch
// that is over, not one that is paused.
const END_OF_PLAYBACK_RATIO = 0.98

function hasReachedEnd(position, duration) {
  const pos = Number(position)
  const dur = Number(duration)
  if (!Number.isFinite(pos) || !Number.isFinite(dur) || dur <= 0) return false
  return pos >= dur * END_OF_PLAYBACK_RATIO
}

/**
 * Process watch sessions for a user's library
 * Called during each 5-minute sync
 */
async function processUserSessions(prisma, accountId, userId, library, now = new Date(), users = []) {
  if (!library || !Array.isArray(library) || library.length === 0) {
    console.log(`[SessionTracker] No library items for user ${userId}`)
    return { sessionsCreated: 0, sessionsUpdated: 0, sessionsClosed: 0 }
  }

  console.log(`[SessionTracker] Processing ${library.length} library items for user ${userId}`)

  const accountIdValue = accountId || 'default'
  const nowMs = now.getTime()
  let sessionsCreated = 0
  let sessionsUpdated = 0
  let sessionsClosed = 0

  // Fetch user data once (used for session records; the "started watching"
  // notification is sent from the proxy pipeline, not here - see the note
  // at the session-create site below).
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, username: true, email: true, colorIndex: true, discordWebhookUrl: true, providerType: true }
  })
  const readsStremioSaves = (user?.providerType || 'stremio') === 'stremio'
  // The newest opening in the whole library: lets a stream elsewhere be ruled
  // out as this app's (stremioSaves.openedNothingSince).
  if (readsStremioSaves) {
    let newestOpenedAt = null
    for (const it of library) {
      const t = Date.parse(it?.state?.lastWatched || '')
      if (Number.isFinite(t) && (newestOpenedAt == null || t > newestOpenedAt)) newestOpenedAt = t
    }
    stremioSaves.libraryRead(userId, newestOpenedAt, nowMs)
  }

  // Get all active sessions for this user
  const activeSessions = await prisma.watchSession.findMany({
    where: {
      accountId: accountIdValue,
      userId,
      isActive: true
    }
  })

  // The account's timezone, looked up once and only if something below needs
  // to know whether two moments fall on the same day for this household.
  let accountTimeZone = null
  const sameAccountDay = async (a, b) => {
    if (!accountTimeZone) accountTimeZone = await resolveAccountTimezone(prisma, accountIdValue)
    return getAccountDayNumber(a, accountTimeZone) === getAccountDayNumber(b, accountTimeZone)
  }
  // Rows this pass (re)opened. The close loop below works from the list read
  // at the top of the pass, which still describes such a row as it WAS.
  const reopenedSessionIds = new Set()

  // Create a map of active sessions by composite key: userId + itemId + videoId
  // This ensures we can have multiple active sessions for the same item (different episodes)
  // but prevents duplicates for the same user+item+videoId combination
  const activeSessionMap = new Map()
  const duplicateSessionsToClose = []

  // Helper to create composite key
  const getSessionKey = (session) => {
    return `${session.userId}:${session.itemId}:${session.videoId || 'null'}`
  }

  for (const session of activeSessions) {
    const key = getSessionKey(session)
    const existing = activeSessionMap.get(key)
    if (!existing) {
      activeSessionMap.set(key, session)
    } else {
      // Duplicate session for same user+item+videoId - keep the one with earliest startTime
      const existingTime = existing.startTime.getTime()
      const currentTime = session.startTime.getTime()
      if (currentTime < existingTime) {
        // Current session is older, replace existing
        duplicateSessionsToClose.push(existing)
        activeSessionMap.set(key, session)
      } else {
        // Existing session is older, mark current as duplicate
        duplicateSessionsToClose.push(session)
      }
    }
  }

  // Close duplicate sessions (keep only the oldest one per user+item+videoId)
  for (const duplicate of duplicateSessionsToClose) {
    const key = getSessionKey(duplicate)
    const keptSession = activeSessionMap.get(key)
    if (keptSession && keptSession.id !== duplicate.id) {
      await prisma.watchSession.update({
        where: { id: duplicate.id },
        data: {
          isActive: false,
          endTime: keptSession.startTime, // End when the kept session started
          durationSeconds: Math.max(0, Math.floor((keptSession.startTime.getTime() - duplicate.startTime.getTime()) / 1000))
        }
      })
      sessionsClosed++
    }
  }

  // Track which items are currently active
  const currentlyActiveItems = new Set()
  // Track last activity time per item from the library (lastWatched only)
  // NOTE: Do NOT use _mtime - that's modification time, not watch time
  const lastActivityByItemId = new Map()
  // Track last known playback position per item, so a closing session's
  // final duration can be computed the same real-progress way as an
  // updating one instead of falling back to a checkpoint timestamp that
  // may never have moved during the whole session.
  const lastPositionByItemId = new Map()

  // Process each library item
  for (const item of library) {
    const itemId = item._id || item.id
    if (!itemId) continue

    // Skip entirely when the provider's own library has no title for this
    // item - confirmed real case: a raw/direct stream (no proper Cinemeta-
    // backed catalog entry) lands in Stremio/Nuvio's library with an empty
    // name, and this used to fall through to a WatchSession/History row
    // literally titled "Unknown" with no poster, still counted in Watch
    // Time Today. There's nothing accurate to show for it - skip rather
    // than record a placeholder that pollutes the feed and the stats.
    if (!item.name || !String(item.name).trim()) continue

    // Check if item has watch progress or recent activity
    const state = item.state || {}

    // Consider item as having watch progress if:
    // 1. It has any time watched tracked
    // 2. It has a video_id (series with episode progress)
    // 3. It has a recent lastWatched (actively being watched)
    // NOTE: Do NOT use _mtime - that's just modification time, not watch time
    const hasTimeWatched = state.timeWatched > 0 || state.overallTimeWatched > 0 || state.timeOffset > 0
    const hasVideoId = !!state.video_id
    const watchDate = getWatchDate(item)
    // Same window as isActivelyWatching() above - kept in sync since v1.9.35
    // specifically to avoid this gate and that one disagreeing about what
    // counts as "recent."
    const hasRecentActivity = watchDate && (nowMs - watchDate.getTime()) < (CHECK_INTERVAL_MS * 3.6)

    const hasWatchProgress = hasTimeWatched || hasVideoId || hasRecentActivity

    if (!hasWatchProgress) continue

    // Update last activity tracking (watchDate is already defined above)
    if (watchDate) {
      lastActivityByItemId.set(itemId, watchDate)
    }
    // Stremio's lastWatched stays at the moment a title was opened, so it says
    // nothing about a viewing that is still going. Its saves do (stremioSaves.js):
    // the same window, counted from the last real save.
    let savedRecently = false
    if (readsStremioSaves) {
      stremioSaves.observe(userId, itemId, item, nowMs)
      const lastSave = stremioSaves.lastSaveAt(userId, itemId, nowMs)
      savedRecently = lastSave != null && (nowMs - lastSave) < (CHECK_INTERVAL_MS * 3.6)
        && !stremioSaves.viewing(userId, itemId, null, nowMs)?.ended
      if (lastSave != null && (!watchDate || lastSave > watchDate.getTime())) {
        lastActivityByItemId.set(itemId, new Date(lastSave))
      }
    }
    // state.timeOffset only, never state.overallTimeWatched here - the latter
    // is a lifetime-cumulative counter that can run to absurd values (see the
    // docs/DEVELOPMENT.md note this file already documents elsewhere), unsafe to treat
    // as a single-point-in-time "position" the way timeOffset is. Falling
    // back to it produced a bogus 92h+ duration badge on a session that had
    // been running for minutes, the one time timeOffset was momentarily
    // absent from a poll's state payload.
    const currentPositionForItem = Number(state.timeOffset ?? NaN)
    if (!Number.isNaN(currentPositionForItem)) {
      lastPositionByItemId.set(itemId, currentPositionForItem)
    }

    // A copy SlickSync made (Copy watch history, Keep in step) carries the
    // source's real date and a new position, but nobody is playing it here.
    // Only while the item is still exactly as written: real playback changes it.
    const isActive = !ownWrites.isOwn(userId, itemId, item) && (isActivelyWatching(item, userId, nowMs) || savedRecently)
    // Playback that ran to the end still gets its session created or
    // updated below, so the duration and the History row are recorded as
    // for any other checkpoint - it just is not kept open afterwards: it
    // is left out of currentlyActiveItems, so the close loop at the bottom
    // closes it on this same poll (an existing session) or the next one (a
    // session this poll creates), with endTime at the checkpoint itself.
    const reachedEnd = hasReachedEnd(state.timeOffset, state.duration)
    const videoId = item.type === 'series' ? state.video_id : null
    const { season, episode } = await extractSeasonEpisode(videoId)

    // Debug: log active items
    if (isActive) {
      const ageMinutes = watchDate ? Math.round((nowMs - watchDate.getTime()) / 60000) : 'unknown'
      console.log(`[SessionTracker] Active item: ${item.name} (${itemId}), age: ${ageMinutes}min, videoId: ${videoId}`)
      heartbeat('sessionTracker:item_active', { itemId, userId, itemName: item.name, ageMinutes, videoId })
    }

    if (isActive) {
      // Track active items by composite key (not just itemId) to prevent closing wrong sessions
      const sessionKey = `${userId}:${itemId}:${videoId || 'null'}`
      if (!reachedEnd) currentlyActiveItems.add(sessionKey)

      // Use composite key: userId + itemId + videoId for proper session matching
      const existingSession = activeSessionMap.get(sessionKey)

      if (existingSession) {
        // Same user+item+videoId - update existing session duration
        // Since we use composite key with videoId, different episodes create new sessions automatically
        //
        // durationSeconds now reflects real watched-content progress (how
        // far the playback position has actually advanced since this
        // session started), not wall-clock time since the session record
        // was created. The provider's position can go stale for several
        // minutes between checkpoints (see the freshness-window
        // investigation elsewhere in this file), so a session could sit
        // "active" for a long time with elapsed wall-clock time climbing
        // even though nothing new has actually been watched - a
        // wall-clock-based duration overstated real progress in exactly
        // that case. Falls back to the previous wall-clock calculation
        // only when a startPosition isn't available (older sessions, or a
        // provider/item that doesn't report a position at all).
        // state.timeOffset only - never state.overallTimeWatched, which is
        // lifetime-cumulative and can be huge; falling back to it here (when
        // timeOffset is momentarily missing from a poll) produced a one-poll
        // "duration" equal to that entire cumulative value once diffed
        // against a much smaller startPosition.
        //
        // Incremental against the session's own running durationSeconds
        // (added onto, never recomputed from startPosition directly) -
        // confirmed real case: a session's first-ever checkpoint arrived
        // ~26min into an episode (Nuvio only checkpoints on pause/stop, so
        // that's just whenever the first one happened to land), correctly
        // SEEDING durationSeconds to ~26min at creation (see the seeding
        // comment below) - but the next poll's checkpoint at ~53min then
        // computed 53-26=27min from startPosition and OVERWROTE the seed
        // instead of adding to it, permanently losing the first ~26 real
        // minutes (recorded 27min for what was actually a ~53min watch).
        // Delta against lastPosition (this session's most recently observed
        // position, not its fixed original startPosition) added onto the
        // existing durationSeconds is a proper running total instead - the
        // seed survives every subsequent poll since each one only adds its
        // own incremental progress rather than replacing the whole figure.
        const currentPosition = Number(state.timeOffset ?? NaN)
        const previousPosition = existingSession.lastPosition ?? existingSession.startPosition
        const hasPositionData = previousPosition != null && !Number.isNaN(currentPosition)
        // What the move is worth, not the move itself: only ground past the
        // furthest point reached, and never more than the real time since
        // the position last moved (see watchCredit.js - a skip ahead and an
        // older spot saved by a second device were both counted as viewing).
        const gainedSeconds = hasPositionData
          ? watchCredit.credit(existingSession, currentPosition, lastActivityByItemId.get(itemId)?.getTime(), nowMs)
          : 0
        const sessionDurationSeconds = hasPositionData
          ? (existingSession.durationSeconds || 0) + gainedSeconds
          : Math.min(MAX_WALLCLOCK_FALLBACK_SECONDS, Math.max(0, Math.floor(((watchDate ? watchDate.getTime() : nowMs) - existingSession.startTime.getTime()) / 1000)))

        // NEVER update startTime forward - only backward if we discover an earlier ping
        // This prevents resets when lastWatched gets updated to recent times
        const totalDurationValue = Number.isNaN(Number(state.duration ?? NaN)) ? null : Number(state.duration)
        const updateData = {
          durationSeconds: sessionDurationSeconds,
          lastPosition: Number.isNaN(currentPosition) ? null : currentPosition,
          totalDuration: totalDurationValue
        }

        // Update season/episode if they've changed (e.g., Kitsu API now returns correct season)
        // This fixes old sessions that were created with season=1
        if (season !== null && season !== existingSession.season) {
          updateData.season = season
        }
        if (episode !== null && episode !== existingSession.episode) {
          updateData.episode = episode
        }

        // Only update startTime if watchDate is at least 2 minutes earlier (conservative threshold)
        if (watchDate &&
          watchDate.getTime() < existingSession.startTime.getTime() &&
          (existingSession.startTime.getTime() - watchDate.getTime()) >= 120000) {
          updateData.startTime = watchDate
          console.log(`[SessionTracker] Correcting startTime backward for ${item.name}: ${existingSession.startTime.toISOString()} -> ${watchDate.toISOString()}`)
        }

        await prisma.watchSession.update({
          where: { id: existingSession.id },
          data: updateData
        })
        sessionsUpdated++
        if (hasPositionData && currentPosition !== previousPosition) {
          heartbeat('sessionTracker:position_moved', { itemId, sessionId: existingSession.id, fromSeconds: Math.floor(previousPosition / 1000), toSeconds: Math.floor(currentPosition / 1000), countedSeconds: gainedSeconds })
        }
        // The close loop below works from this same object: it must see what
        // was just written, or it would measure the same move a second time.
        existingSession.durationSeconds = sessionDurationSeconds
        if (!Number.isNaN(currentPosition)) existingSession.lastPosition = currentPosition
        heartbeat('sessionTracker:session_updated', { itemId, userId, sessionId: existingSession.id })
      } else {
        // No active session in memory for this item. A DB row may already
        // exist though (from a previous, now-closed watch of this same
        // item) - the schema's @@unique([accountId, userId, itemId])
        // constraint means there can only ever be ONE row per item, for
        // the account's whole lifetime, reused/reactivated across repeat
        // watches rather than one row per watch occasion. A plain create()
        // here threw "Unique constraint failed" on every single replay of
        // anything ever watched before, and that error was being silently
        // swallowed (assumed to be a harmless race-condition guard) -
        // meaning any item's second-and-later watch never produced a
        // session at all. Reactivating the existing row via upsert fixes
        // this properly instead of ignoring the failure.
        console.log(`[SessionTracker] Creating/reactivating session for ${item.name} (${itemId}), videoId: ${videoId}`)
        try {
          // Use watchDate if available and reasonable (not in the future), otherwise use now
          // Note: The early reactivation loop handles recently closed sessions,
          // so by the time we get here, we genuinely need a new/reactivated session
          const sessionStartTime = watchDate && watchDate.getTime() <= nowMs ? watchDate : now

          // state.timeOffset only - see the matching comments above on why
          // state.overallTimeWatched is never safe to use as a position here.
          const startPositionValue = Number.isNaN(Number(state.timeOffset ?? NaN))
            ? null
            : Number(state.timeOffset)
          const totalDurationValue = Number.isNaN(Number(state.duration ?? NaN)) ? null : Number(state.duration)
          const resolvedPoster = await resolveSinglePoster(itemId, item.type, item.poster)

          // If this row was closed moments ago (e.g. by proxyStreamMonitor.js
          // finalizing an AIOStreams-proxy-detected connection for this same
          // item), this isn't a new watch occasion - it's this poller
          // catching up on a viewing session that's still actually
          // continuing. Resetting durationSeconds to 0 in that case wiped
          // out whatever the other pipeline had just accumulated, producing
          // suspiciously short duration badges (e.g. 30s) right after a
          // proxy-tracked session closed. Preserve the prior duration as a
          // floor when the gap is small; a real re-watch after a longer gap
          // still starts fresh as before.
          let priorDurationSeconds = 0
          // True when the show's prior WatchSession row (there's only ever
          // one per show - see the @@unique([accountId, userId, itemId])
          // upsert below) belonged to a DIFFERENT episode and closed within
          // the last CHECK_INTERVAL_MS. Confirmed real case (2026-07-30):
          // Episode 2 of a show was first observed with state.timeOffset
          // already at 97% of its runtime just 67 SECONDS after Episode 1's
          // own session closed near-complete - physically impossible to
          // watch that much of Episode 2 in that time, so the position was
          // almost certainly Stremio/Nuvio briefly previewing or misreporting
          // the next episode's state right after Episode 1 finished, not
          // genuine viewing. Used below to withhold the near-complete seed
          // in exactly that transition window.
          let cameFromSiblingEpisode = false
          // Last known playback position for this exact item/episode, from
          // whenever its row was last touched - regardless of how long ago
          // that was (unlike priorDurationSeconds below, which only looks
          // back CHECK_INTERVAL_MS). Used below so the seeding step can tell
          // "resumed near where it was left off" apart from "genuinely
          // watched this much fresh in one sitting".
          let priorLastPosition = null
          // Whether that earlier viewing ran to the end: playing it again
          // from an earlier point is then a new viewing, not ground covered.
          let priorReachedEnd = false
          // When that last known position was saved (the row's end time).
          let priorSavedAtMs = null
          // What an earlier sitting of this same title TODAY had already
          // accumulated. There is one row per title, and reopening it used to
          // start its duration over - so a film watched in three sittings
          // across one evening ended up showing only the last sitting
          // (confirmed real case: 32m on the card for a 98-minute film
          // watched to the end). Carried over for the same account day only:
          // a row reopened on a later day is a new viewing and starts fresh,
          // which is what keeps an old row from re-crediting old time.
          let earlierTodaySeconds = 0
          try {
            const priorRow = await prisma.watchSession.findUnique({
              where: { accountId_userId_itemId: { accountId: accountIdValue, userId, itemId } },
              select: { durationSeconds: true, endTime: true, videoId: true, lastPosition: true, totalDuration: true }
            })
            priorReachedEnd = !!priorRow && hasReachedEnd(priorRow.lastPosition, priorRow.totalDuration ?? state.duration)
            if (priorRow && (!priorRow.videoId || priorRow.videoId === videoId)) {
              priorLastPosition = priorRow.lastPosition ?? null
              priorSavedAtMs = priorRow.endTime ? priorRow.endTime.getTime() : null
              if (priorRow.endTime && priorRow.durationSeconds > 0
                && (nowMs - priorRow.endTime.getTime()) > CHECK_INTERVAL_MS
                && await sameAccountDay(priorRow.endTime, sessionStartTime)) {
                earlierTodaySeconds = priorRow.durationSeconds
              }
            }
            // The finish was already recorded: this row closed (see
            // reachedEnd above) at the very position the provider still
            // reports, and the provider keeps reporting it for the rest of
            // the freshness window. Reactivating it here would reopen the
            // finished watch every poll, only for the close loop to shut it
            // again - a session flickering in and out of Now Playing for
            // 18 minutes. A rewatch starts from a lower position, so it is
            // not caught by this.
            if (reachedEnd && priorLastPosition != null && !Number.isNaN(currentPositionForItem)
              && currentPositionForItem <= priorLastPosition) {
              heartbeat('sessionTracker:finished_already_recorded', { itemId, userId, videoId })
              continue
            }
            if (priorRow?.endTime && (nowMs - priorRow.endTime.getTime()) <= CHECK_INTERVAL_MS) {
              if (priorRow.videoId && priorRow.videoId !== videoId) {
                // Different episode - the "still continuing, don't reset to
                // 0" floor below only makes sense for the SAME item/episode
                // (this poller catching up on itself, or the proxy pipeline
                // finalizing the same viewing). Inheriting Episode 1's
                // duration as Episode 2's own floor would be the identical
                // bug as the seed issue above, just via this other path.
                cameFromSiblingEpisode = true
              } else {
                priorDurationSeconds = priorRow.durationSeconds || 0
              }
            }
          } catch {}

          // A brand-new session (no recent prior row to inherit from) has no duration
          // yet, but the provider only checkpoints on pause/stop - so the very first
          // checkpoint we ever see for a single-sitting, no-pause watch is often ALSO
          // the only one we'll ever see, and durationSeconds would stay 0 forever
          // (the position-delta computed elsewhere in this file needs a SECOND
          // checkpoint to produce anything). state.timeOffset is safe to read
          // directly here, unlike state.overallTimeWatched: it's a per-item playback
          // position bounded by the item's own runtime, not a lifetime-cumulative
          // counter across a whole viewing history (confirmed against real API data -
          // see stremioWatchedDecoder.js's captured example, where timeOffset ~=
          // duration for the current video while overallTimeWatched is 30x larger).
          // Capped against state.duration as a safety net regardless.
          //
          // BUT: bounded-by-runtime doesn't mean the position is FRESH. Confirmed
          // real case (2026-07-30): a profile's very first-ever observed session
          // for an item had timeOffset already sitting at ~100% of duration
          // (startPosition === lastPosition === totalDuration, to the
          // millisecond) - seeding the full ~95min runtime as "watched right
          // now" produced a bogus full-length History entry for a movie that
          // was never actually watched in that sitting. A position already at
          // the end on the FIRST-ever observation is far more likely to mean
          // "this was finished at some earlier, untracked time and we're only
          // just now seeing that state" than "watched start-to-finish in the
          // instant between polls" - same principle as getMaxSeen
          // (metricsProcessor.js): recovering to/starting at an already-complete
          // value must never register as fresh progress. Don't seed in that case;
          // let it accrue from here via the normal incremental delta instead.
          // Refinement (2026-07-30): "near-complete on first observation" alone
          // isn't enough to decide old-vs-fresh. The Nutty Professor false
          // positive was a DIFFERENT profile's OLD finished state surfacing -
          // its lastWatched was old. A genuine just-finished single-sitting
          // watch (confirmed real case same day: a 120min movie watched
          // start-to-finish) has lastWatched ~= now, and NOT seeding it
          // under-counted the card to a few minutes. So: seed as normal unless
          // near-complete AND stale - i.e. still seed a near-complete watch
          // when it was finished recently (real just-watched), only skip the
          // seed when it's near-complete AND lastWatched is old (surfaced old
          // state). RECENT window is generous since the provider only
          // checkpoints at pause/stop and our poll may land a bit later.
          const NEAR_COMPLETE_RATIO = 0.95
          const RECENT_FINISH_MS = 6 * 60 * 60 * 1000
          let seedDurationSeconds = 0
          if (priorDurationSeconds === 0 && typeof state.timeOffset === 'number' && state.timeOffset > 0) {
            const durationMs = Number(state.duration ?? NaN)
            const hasRealDuration = !Number.isNaN(durationMs) && durationMs > 0
            const alreadyNearComplete = hasRealDuration && state.timeOffset >= durationMs * NEAR_COMPLETE_RATIO
            const finishedRecently = watchDate instanceof Date && (nowMs - watchDate.getTime()) < RECENT_FINISH_MS
            // A near-complete first observation is only trusted as "really
            // just finished" when it ISN'T also the immediate aftermath of a
            // sibling episode closing out - see cameFromSiblingEpisode above.
            if (!alreadyNearComplete || (finishedRecently && !cameFromSiblingEpisode)) {
              const cappedMs = hasRealDuration ? Math.min(state.timeOffset, durationMs) : state.timeOffset
              // Reactivating a session closed long enough ago that
              // priorDurationSeconds above didn't inherit it still
              // remembers its last known position - crediting the FULL
              // current position as freshly-watched double-counts whatever
              // had already accumulated in an earlier sitting (confirmed
              // real case: a movie resumed at the same ~33min mark it was
              // left at the day before re-credited the whole 33min as
              // "just watched" even though the position had barely moved
              // since). Only the portion beyond the last known position is
              // genuinely new.
              const baselineMs = priorLastPosition != null ? priorLastPosition : 0
              seedDurationSeconds = Math.max(0, Math.floor((cappedMs - baselineMs) / 1000))
              // And never more than the real time since that position was
              // saved: stopping at 40:00 and coming back twenty minutes
              // later at 75:00 is a skip, not 35 minutes of viewing.
              if (priorLastPosition != null && priorSavedAtMs != null && sessionStartTime.getTime() > priorSavedAtMs) {
                const sinceSaved = Math.floor((sessionStartTime.getTime() - priorSavedAtMs) / 1000) + watchCredit.SLACK_SECONDS
                seedDurationSeconds = Math.min(seedDurationSeconds, sinceSaved)
              }
              // Nor more than the time since its stream opened, when it
              // came through AIOStreams: opening a film, skipping ahead and
              // pausing is a skip too, and there is no earlier save of this
              // sitting to measure it from (streamStart.js).
              const sinceStreamOpened = await streamStart.limitToStreamStart(prisma, seedDurationSeconds, {
                accountId: accountIdValue,
                userIds: [userId],
                title: item.name,
                series: item.type === 'series',
                users,
                // No earlier save: a new title. A position with no save time: not known.
                afterMs: priorLastPosition == null ? null : (priorSavedAtMs ?? NaN),
                nowMs,
              })
              if (sinceStreamOpened < seedDurationSeconds) {
                heartbeat('sessionTracker:limited_to_stream_start', { itemId, userId, fromSeconds: seedDurationSeconds, toSeconds: sinceStreamOpened })
                seedDurationSeconds = sinceStreamOpened
              }
            }
          }
          // An earlier sitting today adds to this one: what it had, plus
          // whatever the position has moved since (the seed above is already
          // measured from where that sitting left off, never from zero).
          // Never more than the runtime at this point - further viewing
          // accrues from the checkpoints that follow, as always.
          let initialDurationSeconds = Math.max(priorDurationSeconds, seedDurationSeconds)
          if (earlierTodaySeconds > 0 && priorDurationSeconds === 0) {
            initialDurationSeconds = earlierTodaySeconds + seedDurationSeconds
            const runtimeMs = Number(state.duration ?? NaN)
            if (!Number.isNaN(runtimeMs) && runtimeMs > 0) {
              initialDurationSeconds = Math.min(initialDurationSeconds, Math.floor(runtimeMs / 1000))
            }
          }

          const newSession = await prisma.watchSession.upsert({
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
              videoId,
              itemName: item.name || 'Unknown',
              itemType: item.type || 'movie',
              season,
              episode,
              poster: resolvedPoster,
              // Use the first observed watch timestamp (first "ping"), not the sync time
              startTime: sessionStartTime,
              startPosition: startPositionValue,
              lastPosition: startPositionValue,
              totalDuration: totalDurationValue,
              isActive: true,
              durationSeconds: initialDurationSeconds
            },
            update: {
              videoId,
              itemName: item.name || 'Unknown',
              itemType: item.type || 'movie',
              season,
              episode,
              poster: resolvedPoster,
              startTime: sessionStartTime,
              startPosition: startPositionValue,
              lastPosition: startPositionValue,
              totalDuration: totalDurationValue,
              endTime: null,
              isActive: true,
              durationSeconds: initialDurationSeconds
            }
          })
          sessionsCreated++
          reopenedSessionIds.add(newSession.id)
          watchCredit.begin(newSession.id, {
            position: startPositionValue,
            savedAtMs: sessionStartTime.getTime(),
            alreadyReached: priorReachedEnd ? null : priorLastPosition,
          })
          heartbeat('sessionTracker:session_opened_at', { itemId, sessionId: newSession.id, positionSeconds: startPositionValue == null ? null : Math.floor(startPositionValue / 1000), lastKnownSeconds: priorLastPosition == null ? null : Math.floor(priorLastPosition / 1000), startsWithSeconds: initialDurationSeconds })
          console.log(`[SessionTracker] Session created/reactivated successfully`)
          heartbeat('sessionTracker:session_created', { itemId, userId, sessionId: newSession.id })

          // NOTE: the "started watching" Discord notification is NOT sent
          // from here anymore. The native pipeline only detects a session
          // once the provider writes a watch checkpoint (on pause/stop for
          // Nuvio), so this fired late - typically around when the user
          // STOPPED, not started. The instant "started watching"
          // notification is now sent from the proxy pipeline
          // (proxyStreamMonitor.js), which sees playback begin in real time.
        } catch (error) {
          // Ignore duplicate errors
          if (!error.message.includes('Unique constraint')) {
            console.warn(`[SessionTracker] Error creating session:`, error.message)
          }
          heartbeat('sessionTracker:session_create_error', { itemId, userId, message: error.message })
        }
      }
    }
  }

  // Close sessions for items that are no longer active
  // Use composite key to ensure we only close the correct session (not all sessions for an itemId)
  for (const session of activeSessions) {
    // Reopened a moment ago for the next episode: there is one row per show,
    // so `session` here is that same row as it was for the PREVIOUS episode.
    // Its key is not among the active ones, and closing it would shut the
    // episode that just started - it dropped out of Now Playing until the
    // next pass, and came back carrying the previous episode's duration.
    if (reopenedSessionIds.has(session.id)) continue
    const sessionKey = getSessionKey(session)
    if (!currentlyActiveItems.has(sessionKey)) {
      const lastActivity = lastActivityByItemId.get(session.itemId)
      const endTime = lastActivity || now

      // Prefer real watched-content progress (position delta since the
      // session started) over a checkpoint-timestamp-based duration -
      // without this, a session whose provider checkpoint never advanced
      // during the whole time it was open (state.lastWatched frozen at the
      // same value as the session's own startTime) closes with
      // endTime === startTime and a permanently stored durationSeconds of
      // exactly 0, regardless of how long it was actually active.
      // Same incremental-against-running-total fix as the update branch
      // above (added onto session.durationSeconds via the position observed
      // since session.lastPosition, not recomputed from the fixed
      // session.startPosition) - closing a session with the old
      // startPosition-relative formula had the identical seed-loss bug on
      // whichever poll happened to close it.
      const lastPositionValue = lastPositionByItemId.get(session.itemId)
      const previousPosition = session.lastPosition ?? session.startPosition
      const hasPositionData = previousPosition != null && lastPositionValue != null
      const sessionDurationSeconds = hasPositionData
        ? (session.durationSeconds || 0) + watchCredit.credit(session, lastPositionValue, endTime.getTime(), nowMs)
        : Math.min(MAX_WALLCLOCK_FALLBACK_SECONDS, Math.max(0, Math.floor((endTime.getTime() - session.startTime.getTime()) / 1000)))
      watchCredit.end(session.id)

      await prisma.watchSession.update({
        where: { id: session.id },
        data: {
          isActive: false,
          endTime,
          durationSeconds: sessionDurationSeconds,
          lastPosition: lastPositionValue ?? session.lastPosition
        }
      })
      sessionsClosed++
    }
  }

  if (sessionsCreated > 0 || sessionsUpdated > 0 || sessionsClosed > 0) {
    console.log(`[SessionTracker] User ${userId}: Created ${sessionsCreated}, Updated ${sessionsUpdated}, Closed ${sessionsClosed}`)
  }
  return { sessionsCreated, sessionsUpdated, sessionsClosed }
}

/**
 * Process sessions for all users in an account
 */
async function processAccountSessions(prisma, accountId, users, getLibraryForUser, now = new Date(), allUsers = users) {
  const accountIdValue = accountId || 'default'
  let totalCreated = 0
  let totalUpdated = 0
  let totalClosed = 0

  for (const user of users) {
    try {
      const library = await getLibraryForUser(user)
      if (library && Array.isArray(library) && library.length > 0) {
        const result = await processUserSessions(prisma, accountIdValue, user.id, library, now, allUsers)
        totalCreated += result.sessionsCreated
        totalUpdated += result.sessionsUpdated
        totalClosed += result.sessionsClosed
      }
    } catch (error) {
      console.warn(`[SessionTracker] Error processing user ${user.id}:`, error.message)
    }
  }

  if (totalCreated > 0 || totalUpdated > 0 || totalClosed > 0) {
    console.log(`[SessionTracker] Account ${accountIdValue}: Created ${totalCreated}, Updated ${totalUpdated}, Closed ${totalClosed} sessions`)
  }

  return { totalCreated, totalUpdated, totalClosed }
}

/**
 * Get recent watch sessions for an account
 */
async function getRecentSessions(prisma, accountId, since, limit = 100) {
  const accountIdValue = accountId || 'default'

  return prisma.watchSession.findMany({
    where: {
      accountId: accountIdValue,
      startTime: {
        gte: since
      }
    },
    orderBy: {
      startTime: 'desc'
    },
    take: limit
  })
}

/**
 * Get active sessions (currently watching)
 */
async function getActiveSessions(prisma, accountId) {
  const accountIdValue = accountId || 'default'

  // Sorted in JS, not SQL - see buildNowPlaying in metricsBuilder.js: the
  // ORDER BY made SQLite scan every session the account ever had.
  const sessions = await prisma.watchSession.findMany({
    where: {
      accountId: accountIdValue,
      isActive: true
    }
  })
  return sessions.sort((a, b) => b.startTime.getTime() - a.startTime.getTime())
}

module.exports = {
  processUserSessions,
  processAccountSessions,
  getRecentSessions,
  getActiveSessions,
  extractSeasonEpisode,
  sendSessionStartNotification,
  sendSessionStopNotification,
  hasReachedEnd
}
