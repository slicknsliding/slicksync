// "Remove from Activity": one viewing - a person, a title (an episode for a
// show), one day - taken off the Activity page AND out of their watch time
// and history, because it was wrong (a test, someone else on their account).
//
// What it removes, all limited to that person, that title and that day:
//   - the history entry (a film's or an episode's watched record) if it was
//     recorded that day,
//   - that day's watch time for the title,
//   - the viewing sessions that started that day.
// Everything removed goes to the Trash first (kind 'viewing') and comes back
// from there for 30 days - see restoreExtendedKind in trash.js.
//
// With `apps` (switches the question offered - asked for each time, off by
// default) it also goes in those apps, after SlickSync's own is gone:
// 'aiometadata' takes that one viewing out of their AIOMetadata history
// (removeViewingApps.js); 'stremio', 'nuvio', 'jellyfin' and 'aiostreams'
// mark the title or episode unwatched there (removeViewingMarks.js). What each
// did is kept with the Trash entry so a restore can undo it there too.

const { forRecord, fromRecord, keyHistory, profileOf } = require('./profileKeys')

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

/**
 * from/to: the start and end of that day on the viewer's clock (ISO).
 * day: that day as YYYY-MM-DD, for the per-day watch time rows.
 */
async function removeViewing(prisma, accountId, userId, { itemId, videoId = null, day, from, to, apps = [] } = {}, deps = undefined) {
  if (!itemId || !day || !from || !to) throw fail('Missing which viewing to remove')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw fail('Bad day')
  const start = new Date(from)
  const end = new Date(to)
  if (!(start < end) || end - start > 2 * 86400000) throw fail('Bad day range')
  const person = await prisma.user.findFirst({ where: { id: userId, accountId }, select: { id: true, username: true } })
  if (!person) throw fail('Person not found', 404)

  const isEpisode = !!videoId
  // Watch time rows are dated by day; one either side of the viewer's day is
  // checked so a timezone difference can't miss it, but only rows whose own
  // date matches the day are taken.
  const dayStart = new Date(`${day}T00:00:00.000Z`)
  const near = { gte: new Date(dayStart.getTime() - 86400000), lt: new Date(dayStart.getTime() + 2 * 86400000) }
  const sameDay = (d) => new Date(d).toISOString().slice(0, 10) === day
  const inRange = { gte: start, lt: end }

  const [movies, episodes, activity, sessions] = await Promise.all([
    isEpisode ? [] : prisma.movieWatchHistory.findMany({ where: { accountId, userId, itemId, watchedAt: inRange } }),
    isEpisode ? prisma.episodeWatchHistory.findMany({ where: { accountId, userId, videoId, watchedAt: inRange } }) : [],
    prisma.watchActivity.findMany({ where: { accountId, userId, itemId, date: near, ...(isEpisode ? { videoId } : {}) } }).then((rows) => rows.filter((r) => sameDay(r.date))),
    prisma.watchSession.findMany({ where: { accountId, userId, itemId, startTime: inRange, isActive: false, ...(isEpisode ? { videoId } : {}) } }),
  ])
  const total = movies.length + episodes.length + activity.length + sessions.length
  if (!total) throw fail('Nothing recorded for that viewing - it may already be gone', 404)

  const name = movies[0]?.itemName || episodes[0]?.showName || sessions[0]?.itemName || itemId
  const ep = episodes[0] || sessions.find((s) => s.season != null)
  const what = ep?.season != null ? `${name} S${ep.season} E${ep.episode}` : name
  // The record keeps rows without their profile key, and the keys beside
  // them (utils/profileKeys.js).
  const keys = {}
  const kept = { userId, movies: forRecord(movies, keys), episodes: forRecord(episodes, keys), activity: forRecord(activity, keys), sessions }
  if (Object.keys(keys).length) kept.profileKeys = keys
  const trash = await prisma.trashItem.create({
    data: {
      accountId,
      kind: 'viewing',
      label: `${what} - ${person.username}, ${day}`,
      payload: JSON.stringify(kept),
    },
  })
  await prisma.$transaction([
    prisma.movieWatchHistory.deleteMany({ where: { id: { in: movies.map((r) => r.id) } } }),
    prisma.episodeWatchHistory.deleteMany({ where: { id: { in: episodes.map((r) => r.id) } } }),
    prisma.watchActivity.deleteMany({ where: { id: { in: activity.map((r) => r.id) } } }),
    prisma.watchSession.deleteMany({ where: { id: { in: sessions.map((r) => r.id) } } }),
  ])
  try { require('./metricsCache').clearMetricsForAccount(accountId) } catch { /* optional */ }
  try { require('./continueWatching').invalidateContinueWatching(accountId) } catch { /* optional */ }

  const inApps = []
  const wanted = new Set((Array.isArray(apps) ? apps : []).map(String))
  const viewingApps = require('./removeViewingApps')
  const marks = require('./removeViewingMarks')
  const history = [...movies, ...episodes]
  // The profile it was recorded under: said by what was finished that day,
  // else by its watch time. A household profile is named by its id on the
  // server when the row has its key (utils/profileKeys.js), so it is found
  // whatever it is called now; a row without one names it as it was then.
  // Where those rows name more than one, the main profile only if a row is
  // its own, else the first row's profile.
  const named = history.length ? history : activity
  const labels = new Set(named.map((r) => profileOf(r)))
  const profileLabel = labels.has(null) || !labels.size ? null : [...labels][0]
  // The name those rows carry. Nuvio knows its profiles by name alone, so it
  // goes by this also when the rows name a household profile by its id.
  const profileName = (profileLabel && named.find((r) => profileOf(r) === profileLabel)?.profileLabel) || null
  const jobs = []
  if (wanted.has(viewingApps.KEY)) {
    const msOf = (d) => (d ? new Date(d).getTime() : NaN)
    // The finished viewings that day; with none, when its sessions ended.
    const ats = history.length ? history.map((r) => msOf(r.watchedAt)) : sessions.map((s) => msOf(s.endTime || s.startTime))
    // AIOMetadata keeps a history per profile: each household profile those rows name is looked in.
    const profileLabels = labels.has(null) ? [] : [...labels]
    // With a row that is the main profile's own, the household profiles named beside it.
    const besideMain = labels.has(null) ? [...labels].filter(Boolean) : []
    jobs.push(viewingApps.takeBack(prisma, accountId, userId, { itemId, videoId, ats, profileLabel, profileLabels, besideMain }, deps))
  }
  for (const key of marks.KEYS) {
    if (wanted.has(key)) jobs.push(marks.takeBack(prisma, accountId, userId, key, { itemId, videoId, profileLabel, profileName }, deps))
  }
  const records = []
  for (const r of await Promise.all(jobs)) {
    inApps.push({ key: r.key, name: r.name, outcome: r.outcome, ...(r.message ? { message: r.message } : {}) })
    if (r.record) records.push(r.record)
  }
  if (records.length) {
    await prisma.trashItem.update({
      where: { id: trash.id },
      data: { payload: JSON.stringify({ ...kept, apps: records }) },
    }).catch(() => {})
  }
  return {
    trashId: trash.id,
    label: what,
    removed: { history: movies.length + episodes.length, watchTimeSeconds: activity.reduce((n, r) => n + (r.watchTimeSeconds || 0), 0), sessions: sessions.length },
    apps: inApps,
  }
}

/**
 * Puts a removed viewing back (from the Trash). Rows recorded again since are
 * kept. What it did in an app is undone there where it can be (`apps`).
 */
async function restoreViewing(prisma, payload, accountId = 'default', deps) {
  let restored = 0
  const put = async (model, rows) => {
    for (const row of rows || []) {
      try { await prisma[model].create({ data: fromRecord(row, payload.profileKeys) }); restored++ } catch { /* recorded again since - keep the newer row */ }
    }
  }
  await put('movieWatchHistory', payload.movies)
  await put('episodeWatchHistory', payload.episodes)
  await put('watchActivity', payload.activity)
  await put('watchSession', payload.sessions)
  // Rows from a record older than profile keys get theirs now.
  if (payload.userId) await keyHistory(prisma, { userIds: [payload.userId] }).catch(() => {})
  let inApps = 0
  for (const record of payload.apps || []) {
    const mod = record?.key === require('./removeViewingApps').KEY ? require('./removeViewingApps') : require('./removeViewingMarks')
    try { inApps += await mod.putBack(prisma, accountId, record, deps) } catch { /* left as it is there */ }
  }
  return { restored, inApps }
}

module.exports = { removeViewing, restoreViewing }
