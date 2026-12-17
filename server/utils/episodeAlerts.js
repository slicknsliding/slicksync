/**
 * New-episode alerts: for every show someone on this instance is actively
 * watching (has an EpisodeWatchHistory row in the recent window), watch
 * Cinemeta's episode list for newly-RELEASED episodes and alert when one
 * appears - Discord (via the account's existing webhook) plus an
 * EpisodeAlert row the notification bell reads.
 *
 * "New" is defined against a stored per-show baseline (ShowEpisodeAlertState),
 * not against what the user has watched - a person 3 episodes behind
 * shouldn't get re-alerted about episodes that were already out when this
 * feature first saw the show. The first poll for a show only records the
 * baseline; alerts start from the second poll onward.
 *
 * Cinemeta's episode lists include FUTURE episodes with future `released`
 * dates (that's how it renders upcoming-episode placeholders), so the
 * baseline/comparison only ever considers episodes whose released date is in
 * the past - otherwise a whole announced-but-unaired season would "alert"
 * the moment Cinemeta lists it.
 */

const { fetchMetadata, postDiscord } = require('./notify')
const { getAccountDayNumber, resolveAccountTimezone } = require('./dateUtils')

const POLL_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6h - episode drops are a daily-scale event
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000 // let boot-time work settle first
const RECENT_WATCH_WINDOW_DAYS = 120 // same "actively watching" window Continue Watching uses

function episodeOrder(season, episode) {
  return season * 10000 + episode
}

/**
 * A metadata provider's `released` field is a plain calendar day (typically
 * serialized as literal T00:00:00.000Z, not a real airtime), so its OWN
 * calendar-day components are read as encoded (timeZone: 'UTC'), not
 * converted through the account's timezone - that would shift a July 30
 * release date to July 29 for a UTC-7 account, moving the bug in the wrong
 * direction. It's `todayDayNumber` (see resolveTodayDayNumber below) that
 * needs to be account-timezone-aware, not this.
 */
function releasedDayNumber(ep) {
  const d = new Date(ep.released)
  if (isNaN(d.getTime())) return null
  return getAccountDayNumber(d, 'UTC')
}

/** Latest episode in the list whose released day is on or before today (in the account's own timezone - see module comment / getAccountDayNumber). */
function latestReleasedEpisode(allEpisodes, todayDayNumber) {
  let latest = null
  for (const ep of allEpisodes) {
    if (!ep.released) continue
    const day = releasedDayNumber(ep)
    if (day === null || day > todayDayNumber) continue
    if (!latest || episodeOrder(ep.season, ep.episode) > episodeOrder(latest.season, latest.episode)) {
      latest = ep
    }
  }
  return latest
}

/** Soonest episode whose released day is still after today (by air date, account-timezone-aware). */
function nextUpcomingEpisode(allEpisodes, todayDayNumber) {
  let next = null
  let nextDay = Infinity
  for (const ep of allEpisodes) {
    if (!ep.released) continue
    const day = releasedDayNumber(ep)
    if (day === null || day <= todayDayNumber) continue
    if (day < nextDay) { next = ep; nextDay = day }
  }
  return next
}

/**
 * The Dashboard "Coming up" calendar: the next upcoming episode for every show
 * someone here is mid-season on. Reads the fields the poller stores on
 * ShowEpisodeAlertState — no Cinemeta call on page load. Keeps rows whose air
 * date is today or later (a small back-buffer so "airs today" stays visible
 * between the 6h polls that would otherwise roll it forward).
 */
async function getUpcomingEpisodes(prisma, accountId, limit = 24) {
  const cutoff = new Date(Date.now() - 12 * 60 * 60 * 1000)
  const rows = await prisma.showEpisodeAlertState.findMany({
    where: { accountId, nextAirDate: { gte: cutoff } },
    orderBy: { nextAirDate: 'asc' },
    take: limit,
  })
  let candidates = rows.filter((r) => r.nextSeason != null && r.nextEpisode != null && r.nextAirDate)

  try {
    const muted = await prisma.mutedShow.findMany({
      where: { accountId, showId: { in: candidates.map((r) => r.showId) } },
      select: { showId: true },
    })
    const mutedIds = new Set(muted.map((m) => m.showId))
    candidates = candidates.filter((r) => !mutedIds.has(r.showId))
  } catch {} // Table may not exist yet on a very-first boot before db push runs.

  // Filter out dismissed episodes — the (season, episode) tuple is intentional,
  // so once the poller advances the show to a NEW next episode, that new one
  // isn't in the dismiss list and re-appears without any manual reset.
  let dismissed = new Set()
  try {
    const rowsD = await prisma.dismissedUpcomingEpisode.findMany({
      where: { accountId, showId: { in: candidates.map((r) => r.showId) } },
      select: { showId: true, season: true, episode: true },
    })
    dismissed = new Set(rowsD.map((r) => `${r.showId}::${r.season}::${r.episode}`))
  } catch {} // Table may not exist yet on a very-first boot before db push runs.

  return candidates
    .filter((r) => !dismissed.has(`${r.showId}::${r.nextSeason}::${r.nextEpisode}`))
    .map((r) => ({
      showId: r.showId,
      showName: r.showName || null,
      poster: r.poster || null,
      season: r.nextSeason,
      episode: r.nextEpisode,
      title: r.nextTitle || null,
      airDate: r.nextAirDate,
    }))
}

/**
 * Hide an upcoming episode from the "Coming up" panel. Persisted server-side
 * so a dismissal from one browser/device carries across the account.
 */
async function dismissUpcomingEpisode(prisma, accountId, showId, season, episode) {
  const accountIdValue = accountId || 'default'
  await prisma.dismissedUpcomingEpisode.upsert({
    where: { accountId_showId_season_episode: { accountId: accountIdValue, showId, season, episode } },
    create: { accountId: accountIdValue, showId, season, episode },
    update: {},
  })
}

/**
 * Whole-show opt-out: stops the show appearing in "Coming up" AND stops
 * new-episode alerts (push/Discord) for it, until unmuted. Unlike dismissing
 * one episode, this doesn't wear off when the show advances.
 */
async function muteShow(prisma, accountId, showId, showName, poster) {
  const accountIdValue = accountId || 'default'
  await prisma.mutedShow.upsert({
    where: { accountId_showId: { accountId: accountIdValue, showId } },
    create: { accountId: accountIdValue, showId, showName: showName || null, poster: poster || null },
    update: {},
  })
}

async function unmuteShow(prisma, accountId, showId) {
  const accountIdValue = accountId || 'default'
  await prisma.mutedShow.deleteMany({ where: { accountId: accountIdValue, showId } })
}

async function getMutedShows(prisma, accountId) {
  return prisma.mutedShow.findMany({
    where: { accountId },
    orderBy: { createdAt: 'desc' },
  })
}

async function getNotifyTarget(prisma, accountId) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    // Rides the existing activity toggle rather than adding a new settings
    // field - "a new episode of something you watch is out" is activity-
    // adjacent, and the Settings UI stays untouched.
    return {
      enabled: cfg?.notifyOnActivity === true,
      webhookUrl: cfg?.webhookUrl || null,
    }
  } catch {
    return { enabled: false, webhookUrl: null }
  }
}

async function checkForNewEpisodes(prisma) {
  const since = new Date(Date.now() - RECENT_WATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000)

  // Every show with recent watch history, across all accounts (private mode
  // has exactly one). Track each show's watchers so the alert can say who's
  // behind.
  const rows = await prisma.episodeWatchHistory.findMany({
    where: { watchedAt: { gte: since } },
    select: { accountId: true, userId: true, showId: true, showName: true, poster: true, season: true, episode: true, videoId: true, watchedAt: true },
    orderBy: { watchedAt: 'desc' },
  })

  // (accountId, showId) -> { showName, poster, videoId, watchers: Map<userId, latest {season, episode}> }
  const shows = new Map()
  for (const row of rows) {
    const key = `${row.accountId}::${row.showId}`
    if (!shows.has(key)) {
      shows.set(key, { accountId: row.accountId, showId: row.showId, showName: row.showName, poster: row.poster, videoId: row.videoId, watchers: new Map() })
    }
    const show = shows.get(key)
    // rows are newest-first, so first sighting per user IS their latest episode
    if (!show.watchers.has(row.userId) && row.season != null && row.episode != null) {
      show.watchers.set(row.userId, { season: row.season, episode: row.episode })
    }
  }

  // Muted shows are skipped entirely below - no baseline/nextFields refresh,
  // no alert, no push, no Discord - until unmuted.
  const mutedRows = await prisma.mutedShow.findMany({ select: { accountId: true, showId: true } }).catch(() => [])
  const mutedKeys = new Set(mutedRows.map((m) => `${m.accountId}::${m.showId}`))

  // People with "New episodes" on in their own Settings (personEpisodePush.js).
  // The admin muting a show doesn't mute it for them: such a show is still
  // checked when one of them watches it, and only their pushes go out.
  const personPush = require('./personEpisodePush')
  const listening = await personPush.listeners(prisma)

  // Resolved once per account (not per show) and cached for this run - shows
  // can span multiple accounts, and each account may have its own configured
  // timezone (AppAccount.sync.accountTimezone).
  const todayDayNumberByAccount = new Map()
  async function todayDayNumberFor(accountId) {
    if (todayDayNumberByAccount.has(accountId)) return todayDayNumberByAccount.get(accountId)
    const tz = await resolveAccountTimezone(prisma, accountId)
    const value = getAccountDayNumber(new Date(), tz)
    todayDayNumberByAccount.set(accountId, value)
    return value
  }

  const omdbKeyByAccount = new Map()
  async function omdbKeyFor(accountId) {
    if (omdbKeyByAccount.has(accountId)) return omdbKeyByAccount.get(accountId)
    const { resolveOmdbKeyForAccount } = require('./listImport')
    const value = await resolveOmdbKeyForAccount(prisma, accountId)
    omdbKeyByAccount.set(accountId, value)
    return value
  }

  let alertsFired = 0
  for (const show of shows.values()) {
    const adminMuted = mutedKeys.has(`${show.accountId}::${show.showId}`)
    if (adminMuted && !personPush.anyoneListening(listening, show)) continue
    try {
      const metadata = await fetchMetadata(show.showId, 'series', show.videoId, await omdbKeyFor(show.accountId))
      if (!metadata?.allEpisodes?.length) continue

      const todayDayNumber = await todayDayNumberFor(show.accountId)
      const latest = latestReleasedEpisode(metadata.allEpisodes, todayDayNumber)
      if (!latest) continue

      // Upcoming-episode + display fields for the "Coming up" calendar, kept
      // fresh on every poll independently of the alert baseline below.
      const next = nextUpcomingEpisode(metadata.allEpisodes, todayDayNumber)
      const nextFields = {
        showName: metadata.title || show.showName || null,
        poster: metadata.poster || show.poster || null,
        nextSeason: next ? next.season : null,
        nextEpisode: next ? next.episode : null,
        nextTitle: next ? (next.title || null) : null,
        nextAirDate: next ? new Date(next.released) : null,
      }

      const state = await prisma.showEpisodeAlertState.findUnique({
        where: { accountId_showId: { accountId: show.accountId, showId: show.showId } },
      })

      if (!state) {
        // First sighting: record the baseline, never alert - see module comment.
        await prisma.showEpisodeAlertState.create({
          data: { accountId: show.accountId, showId: show.showId, lastSeason: latest.season, lastEpisode: latest.episode, ...nextFields },
        })
        continue
      }

      // Refresh the upcoming/display fields every poll (air dates approach; a
      // show can gain or lose an announced next episode). Baseline untouched.
      await prisma.showEpisodeAlertState.update({
        where: { accountId_showId: { accountId: show.accountId, showId: show.showId } },
        data: nextFields,
      }).catch(() => {})

      if (episodeOrder(latest.season, latest.episode) <= episodeOrder(state.lastSeason, state.lastEpisode)) {
        continue // nothing new
      }

      // Advance the baseline FIRST - if the notification below throws, the
      // next poll must not re-alert the same episode (create() below would
      // also catch that via its unique constraint, but belt and suspenders).
      await prisma.showEpisodeAlertState.update({
        where: { accountId_showId: { accountId: show.accountId, showId: show.showId } },
        data: { lastSeason: latest.season, lastEpisode: latest.episode },
      })

      // Each watcher's own phone, when they turned "New episodes" on.
      await personPush.notifyWatchers(prisma, listening, {
        accountId: show.accountId, showId: show.showId, showName: metadata.title || show.showName,
        poster: metadata.poster || show.poster || null, season: latest.season, episode: latest.episode,
        title: latest.title || null, watchers: [...show.watchers.keys()], today: todayDayNumber,
      })
      if (adminMuted) continue // muted for the admin: no bell, push or Discord for them

      // Only the LATEST new episode alerts, even if several dropped between
      // polls (e.g. a full-season drop) - one "S05E09 is out" beats ten
      // rapid-fire pings, and the show page has the rest anyway.
      try {
        await prisma.episodeAlert.create({
          data: {
            accountId: show.accountId,
            showId: show.showId,
            showName: metadata.title || show.showName,
            season: latest.season,
            episode: latest.episode,
            title: latest.title || null,
            poster: metadata.poster || show.poster || null,
          },
        })
      } catch (e) {
        // Unique-constraint hit = already alerted (shouldn't happen given the
        // baseline check, but restarts/races are cheap to be safe against).
        continue
      }
      alertsFired++

      const epLabel = `S${String(latest.season).padStart(2, '0')}E${String(latest.episode).padStart(2, '0')}`

      const { queueIfDigest } = require('./notificationDigest')
      // New episodes have no switch of their own, so digest mode alone queues.
      const digestOn = await queueIfDigest(prisma, show.accountId, {
        category: 'episode',
        summary: `${metadata.title || show.showName} ${epLabel}${latest.title ? ` · ${latest.title}` : ''}`,
      })

      // Native web-push to any PWA-installed device that opted in - fires even
      // when SlickSync isn't open. Best-effort; failures never block the rest.
      // Skipped when digest mode is on - the digest poller sends one push at
      // send time instead (push + bell are primary; Discord is secondary and
      // was the only channel this feature originally had).
      if (!digestOn) {
        try {
          const { sendPushToAccount } = require('./pushNotifications')
          await sendPushToAccount(prisma, show.accountId, {
            title: `New episode: ${metadata.title || show.showName}`,
            body: `${epLabel}${latest.title ? ` · ${latest.title}` : ''} is out`,
            icon: metadata.poster || show.poster || '/android-chrome-192x192.png',
            url: '/activity',
          })
        } catch {}
      }

      if (!digestOn) {
        // (When digest mode took it, it is queued above - regardless of
        // whether Discord is even configured; the digest poller decides which
        // channels to deliver it through.)
        const target = await getNotifyTarget(prisma, show.accountId)
        if (target.enabled && target.webhookUrl) {
          // "Who's behind" flavor - a watcher already past the new episode
          // (rewatch scenarios) is skipped.
          const behind = [...show.watchers.entries()]
            .filter(([, w]) => episodeOrder(w.season, w.episode) < episodeOrder(latest.season, latest.episode))
          let behindLine = ''
          if (behind.length > 0) {
            const userRows = await prisma.user.findMany({
              where: { id: { in: behind.map(([userId]) => userId) } },
              select: { id: true, username: true, email: true },
            })
            const nameById = new Map(userRows.map((u) => [u.id, u.username || u.email || 'someone']))
            behindLine = '\n' + behind
              .map(([userId, w]) => `${nameById.get(userId) || 'someone'} is on S${String(w.season).padStart(2, '0')}E${String(w.episode).padStart(2, '0')}`)
              .join(' · ')
          }
          await postDiscord(
            target.webhookUrl,
            `**New episode: ${metadata.title || show.showName} ${epLabel}${latest.title ? ` · ${latest.title}` : ''}**${behindLine}`
          ).catch(() => {})
        }
      }
    } catch (e) {
      console.warn(`[EpisodeAlerts] Failed to check ${show.showId}:`, e?.message)
    }
  }

  if (alertsFired > 0) {
    console.log(`[EpisodeAlerts] Fired ${alertsFired} new-episode alert${alertsFired !== 1 ? 's' : ''}`)
  }
  return alertsFired
}

function scheduleEpisodeAlerts(prisma) {
  const run = () => checkForNewEpisodes(prisma).catch((e) => console.warn('[EpisodeAlerts] Poll failed:', e?.message))
  setTimeout(run, FIRST_RUN_DELAY_MS)
  setInterval(run, POLL_INTERVAL_MS)
}

module.exports = { scheduleEpisodeAlerts, checkForNewEpisodes, getUpcomingEpisodes, dismissUpcomingEpisode, muteShow, unmuteShow, getMutedShows }
