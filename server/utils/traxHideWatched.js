// "Leave out what I've watched": each person's own choice, off by default.
// On, the SlickTrax Watchlist row on their Stremio or Nuvio home
// (routes/traxAddon.js) leaves out:
//   - movies they finished: a play SlickSync recorded that didn't stop early
//     (the Watched tab's "Stopped early" is the only kind left in), or their
//     own "Already finished" mark;
//   - shows where they have seen the latest episode that is out. The latest
//     episode comes from the new-episode check (ShowEpisodeAlertState, kept
//     by utils/episodeAlerts.js), so a show comes back when a new one lands.
//     A show that check doesn't know about, or that it is muted for (its
//     latest episode is no longer kept fresh), always stays.
// Nothing leaves the household watchlist; only this person's row changes.
//
// Kept in the account settings under traxHideWatched[userId] = true, beside
// "Update my rows when catalogs change" (utils/traxCatalogFollow.js).

const { readSync, patchEntry } = require('./screenTime')

const KEY = 'traxHideWatched'

async function isOn(prisma, accountId, userId) {
  const { cfg } = await readSync(prisma, accountId)
  return cfg?.[KEY]?.[userId] === true
}

async function setOn(prisma, accountId, userId, on) {
  await patchEntry(prisma, accountId, KEY, userId, on ? true : null)
  return !!on
}

const order = (season, episode) => (Number(season) || 0) * 10000 + (Number(episode) || 0)

/**
 * The ids among `itemIds` this person has finished: movies, or shows they
 * are caught up on. `type` is 'movie' or 'series'.
 */
async function finishedIds(prisma, accountId, userId, type, itemIds) {
  const ids = [...new Set(itemIds)].filter(Boolean)
  if (!ids.length) return new Set()
  const done = new Set()
  if (type === 'movie') {
    const [history, marks] = await Promise.all([
      prisma.movieWatchHistory.findMany({ where: { accountId, userId, itemId: { in: ids } }, select: { itemId: true, completed: true } }),
      prisma.watchedMark.findMany({ where: { accountId, userId, showId: { in: ids }, season: null }, select: { showId: true } }).catch(() => []),
    ])
    for (const h of history) if (h.completed !== false) done.add(h.itemId)
    for (const m of marks) done.add(m.showId)
    return done
  }

  const [states, muted, history, marks] = await Promise.all([
    prisma.showEpisodeAlertState.findMany({ where: { accountId, showId: { in: ids } }, select: { showId: true, lastSeason: true, lastEpisode: true } }),
    prisma.mutedShow.findMany({ where: { accountId, showId: { in: ids } }, select: { showId: true } }).catch(() => []),
    prisma.episodeWatchHistory.findMany({ where: { accountId, userId, showId: { in: ids } }, select: { showId: true, season: true, episode: true, completed: true } }),
    prisma.watchedMark.findMany({ where: { accountId, userId, showId: { in: ids }, season: { not: null } }, select: { showId: true, season: true, episode: true } }).catch(() => []),
  ])
  const mutedIds = new Set(muted.map((m) => m.showId))
  const furthest = new Map()
  const note = (showId, season, episode) => {
    if (season == null || episode == null || Number(season) === 0) return // specials never count
    const o = order(season, episode)
    if (o > (furthest.get(showId) || 0)) furthest.set(showId, o)
  }
  for (const h of history) if (h.completed !== false) note(h.showId, h.season, h.episode)
  for (const m of marks) note(m.showId, m.season, m.episode)
  for (const s of states) {
    if (mutedIds.has(s.showId) || s.lastSeason == null || s.lastEpisode == null) continue
    if ((furthest.get(s.showId) || 0) >= order(s.lastSeason, s.lastEpisode)) done.add(s.showId)
  }
  return done
}

/** The watchlist items to show this person: all of them, or the unfinished ones when the switch is on. */
async function filterWatchlist(prisma, accountId, userId, type, items) {
  if (!(await isOn(prisma, accountId, userId).catch(() => false))) return items
  const done = await finishedIds(prisma, accountId, userId, type, items.map((i) => i.itemId)).catch(() => new Set())
  return done.size ? items.filter((i) => !done.has(i.itemId)) : items
}

module.exports = { isOn, setOn, finishedIds, filterWatchlist, KEY }
