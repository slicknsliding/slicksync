// "New episodes" in a person's own Settings: a push to their own devices
// (PersonPushSubscription) when a show they watched in the last four months
// gets a new episode, whichever app they watched it in. Their choice, off by
// default (the household owns its own setup); each show can be muted for
// them alone. Nobody else sees or changes it - the admin's own new-episode
// alert and its account-wide mutes (MutedShow) are separate.
//
// Kept on their own row, User.episodePushJson:
//   { on: true, muted: [showId], sent: { [showId]: dayNumber } }
// `sent` holds the account-timezone day a push last went out for a show, so
// several episodes out the same day make one push.
//
// The new episodes themselves are found by utils/episodeAlerts.js, which
// calls notifyWatchers() once per new episode it finds.

const WINDOW_DAYS = 120 // the same "watched in the last four months" window episodeAlerts.js uses
const MAX_MUTED = 500

function readPrefs(json) {
  let v = null
  try { v = JSON.parse(json || 'null') } catch { v = null }
  if (!v || typeof v !== 'object') v = {}
  return {
    on: v.on === true,
    muted: Array.isArray(v.muted) ? v.muted.filter((s) => typeof s === 'string').slice(0, MAX_MUTED) : [],
    sent: v.sent && typeof v.sent === 'object' ? v.sent : {},
  }
}

function writePrefs(prefs) {
  const out = {}
  if (prefs.on) out.on = true
  if (prefs.muted.length) out.muted = prefs.muted
  if (Object.keys(prefs.sent).length) out.sent = prefs.sent
  return Object.keys(out).length ? JSON.stringify(out) : null
}

async function loadPrefs(prisma, userId) {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { episodePushJson: true } })
  return readPrefs(row?.episodePushJson)
}

async function savePrefs(prisma, userId, prefs) {
  await prisma.user.update({ where: { id: userId }, data: { episodePushJson: writePrefs(prefs) } })
}

/** The shows they watched in the window, newest first, with whether each is muted. */
async function watchedShows(prisma, accountId, userId, { now = Date.now() } = {}) {
  const since = new Date(now - WINDOW_DAYS * 24 * 60 * 60 * 1000)
  const rows = await prisma.episodeWatchHistory.findMany({
    where: { accountId, userId, watchedAt: { gte: since } },
    select: { showId: true, showName: true, poster: true, watchedAt: true },
    orderBy: { watchedAt: 'desc' },
  })
  const seen = new Map()
  for (const r of rows) {
    if (!r.showId || seen.has(r.showId)) continue
    seen.set(r.showId, { showId: r.showId, name: r.showName || r.showId, poster: r.poster || null, lastWatchedAt: r.watchedAt })
  }
  return [...seen.values()]
}

/** What their Settings row shows: on or off, and the names of the muted shows they still watch. */
async function stateFor(prisma, accountId, userId) {
  const prefs = await loadPrefs(prisma, userId)
  const shows = await watchedShows(prisma, accountId, userId)
  const muted = new Set(prefs.muted)
  return { on: prefs.on, mutedNames: shows.filter((s) => muted.has(s.showId)).map((s) => s.name) }
}

/** The list behind "Change". */
async function showsFor(prisma, accountId, userId) {
  const prefs = await loadPrefs(prisma, userId)
  const muted = new Set(prefs.muted)
  return (await watchedShows(prisma, accountId, userId)).map((s) => ({ ...s, muted: muted.has(s.showId) }))
}

async function setOn(prisma, userId, on) {
  const prefs = await loadPrefs(prisma, userId)
  prefs.on = on === true
  await savePrefs(prisma, userId, prefs)
  return prefs.on
}

async function setMuted(prisma, userId, showId, muted) {
  const id = String(showId || '').slice(0, 200)
  if (!id) throw Object.assign(new Error('Which show?'), { status: 400 })
  const prefs = await loadPrefs(prisma, userId)
  const set = new Set(prefs.muted)
  if (muted) set.add(id)
  else set.delete(id)
  prefs.muted = [...set].slice(-MAX_MUTED)
  await savePrefs(prisma, userId, prefs)
  return muted === true
}

/**
 * Everyone who has "New episodes" on, read once per check:
 * Map userId -> { accountId, prefs }.
 */
async function listeners(prisma) {
  const rows = await prisma.user.findMany({ where: { episodePushJson: { not: null } }, select: { id: true, accountId: true, episodePushJson: true } }).catch(() => [])
  const out = new Map()
  for (const r of rows) {
    const prefs = readPrefs(r.episodePushJson)
    if (prefs.on) out.set(r.id, { accountId: r.accountId || 'default', prefs })
  }
  return out
}

/** Whether anyone watching this show would get a push for it. */
function anyoneListening(listening, show) {
  for (const userId of show.watchers.keys()) {
    const l = listening.get(userId)
    if (l && l.accountId === show.accountId && !l.prefs.muted.includes(show.showId)) return true
  }
  return false
}

/**
 * A new episode is out: push it to each watcher who has "New episodes" on and
 * hasn't muted the show, at most once per show per day. Never throws.
 * Returns how many people were sent a push.
 */
async function notifyWatchers(prisma, listening, { accountId, showId, showName, poster, season, episode, title, watchers, today }, { send } = {}) {
  const push = send || require('./pushNotifications').sendPushToPerson
  let told = 0
  for (const userId of watchers) {
    const l = listening.get(userId)
    if (!l || l.accountId !== accountId) continue
    try {
      // Read again: they may have changed it since the check started.
      const prefs = await loadPrefs(prisma, userId)
      if (!prefs.on || prefs.muted.includes(showId)) continue
      if (prefs.sent[showId] === today) continue
      prefs.sent[showId] = today
      // Only today's and yesterday's markers matter; drop the rest.
      for (const [k, day] of Object.entries(prefs.sent)) if (typeof day !== 'number' || day < today - 1) delete prefs.sent[k]
      await savePrefs(prisma, userId, prefs)
      await push(prisma, accountId, userId, {
        title: `New episode: ${showName}`,
        body: `S${season} E${episode}${title ? ` · ${title}` : ''} is out`,
        icon: poster || '/android-chrome-192x192.png',
        url: '/user',
      })
      told++
    } catch (e) {
      console.warn('[episode push] Could not tell someone about a new episode:', e?.message)
    }
  }
  return told
}

module.exports = { readPrefs, writePrefs, watchedShows, stateFor, showsFor, setOn, setMuted, listeners, anyoneListening, notifyWatchers, WINDOW_DAYS }
