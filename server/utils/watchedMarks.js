// Watched marks: what someone says was watched that SlickSync never saw.
//
// Two kinds, both SlickSync's own. Neither is written to watch history (which
// feeds stats, Activity and what is sent back to apps) and neither is sent to
// anyone's Stremio, Nuvio, Jellyfin or AIOStreams.
//
// - A person's "Already finished" on a Continue Watching card (WatchedMark):
//   that episode or movie is done for them, so their card moves on. For each
//   title the newer of their mark and their history decides, so playing any
//   of it afterwards wins. History rows only move forward on real new
//   progress (metricsProcessor's MEANINGFUL_PROGRESS_SECONDS), so a poll that
//   merely sees the old position again never undoes a mark.
// - The household's marks on an episode in the details window
//   (ManualWatchOverride, keyed by the episode's id tt123:2:6), like the
//   title's own Watched pill: shown watched or not watched over what history
//   says, history kept.

const episodeId = (showId, season, episode) => `${showId}:${season}:${episode}`
const key = (season, episode) => `${season}:${episode}`

const videoIdFor = (showId, season, episode) =>
  (Number.isInteger(season) && Number.isInteger(episode) ? episodeId(showId, season, episode) : showId)

/**
 * Records that a person finished this episode now (or the movie, with no
 * season and episode). Returns when an earlier mark on it was made, or null,
 * so Undo can put things back exactly as they were.
 */
async function markFinished(prisma, accountId, { userId, showId, season = null, episode = null, at = new Date() }) {
  const isEpisode = Number.isInteger(season) && Number.isInteger(episode)
  const videoId = videoIdFor(showId, season, episode)
  const where = { accountId_userId_videoId: { accountId, userId, videoId } }
  const before = await prisma.watchedMark.findFirst({ where: { accountId, userId, videoId }, select: { at: true } }).catch(() => null)
  const previousAt = before?.at ? new Date(before.at).toISOString() : null
  await prisma.watchedMark.upsert({
    where,
    create: { accountId, userId, showId, videoId, season: isEpisode ? season : null, episode: isEpisode ? episode : null, at },
    update: { at },
  })
  return { videoId, previousAt }
}

/** Undo for markFinished: the earlier mark comes back if there was one, otherwise the mark goes. */
async function undoFinished(prisma, accountId, { userId, showId, season = null, episode = null, previousAt = null }) {
  const videoId = videoIdFor(showId, season, episode)
  const at = previousAt ? new Date(previousAt) : null
  if (at && !Number.isNaN(at.getTime())) {
    await prisma.watchedMark.updateMany({ where: { accountId, userId, videoId }, data: { at } })
  } else {
    await prisma.watchedMark.deleteMany({ where: { accountId, userId, videoId } })
  }
  return videoId
}

/** Each person's newest mark per title: a Map of `${userId}:${showId}` to the mark. */
async function latestMarks(prisma, accountId, onlyUserId = null) {
  const out = new Map()
  if (!prisma.watchedMark?.findMany) return out
  let rows
  try {
    rows = await prisma.watchedMark.findMany({ where: { accountId, ...(onlyUserId ? { userId: onlyUserId } : {}) }, orderBy: { at: 'desc' } })
  } catch { return out }
  for (const m of rows) {
    const k = `${m.userId}:${m.showId}`
    if (!out.has(k)) out.set(k, m)
  }
  return out
}

/** A mark at least as new as the person's last viewing of that title decides it. */
function markWins(mark, watchedAt) {
  if (!mark) return false
  return new Date(mark.at).getTime() >= new Date(watchedAt).getTime()
}

/** Episodes of a show that history and people's marks say were watched, as "season:episode". */
async function seenEpisodes(prisma, accountId, showId) {
  const [history, marks] = await Promise.all([
    prisma.episodeWatchHistory.findMany({ where: { accountId, showId }, select: { season: true, episode: true } }).catch(() => []),
    prisma.watchedMark?.findMany
      ? prisma.watchedMark.findMany({ where: { accountId, showId }, select: { season: true, episode: true } }).catch(() => [])
      : [],
  ])
  return {
    history: new Set(history.map((w) => key(w.season, w.episode))),
    marked: new Set(marks.filter((m) => m.season != null && m.episode != null).map((m) => key(m.season, m.episode))),
  }
}

/**
 * How the details window shows a show's episodes: watched when someone's
 * history or someone's own mark says so, unless the household marked it
 * otherwise. Returns watched(season, episode) and the history-only set.
 */
async function episodeWatchedView(prisma, accountId, showId) {
  const [{ history, marked }, overrides] = await Promise.all([
    seenEpisodes(prisma, accountId, showId),
    prisma.manualWatchOverride?.findMany
      ? prisma.manualWatchOverride.findMany({ where: { accountId, itemId: { startsWith: `${showId}:` } }, select: { itemId: true, watched: true } }).catch(() => [])
      : [],
  ])
  const forced = new Map()
  for (const o of overrides) {
    const [, s, e] = String(o.itemId).split(':')
    forced.set(key(Number(s), Number(e)), o.watched)
  }
  const watched = (season, episode) => {
    const k = key(season, episode)
    return forced.has(k) ? forced.get(k) : (history.has(k) || marked.has(k))
  }
  return { watched, history }
}

/**
 * The household marks episodes of a show watched or not watched. A mark is
 * kept only where it differs from what history and people's own marks say.
 * Marking one not watched also takes back anyone's "Already finished" on it,
 * so their Continue Watching card goes back to where their history has them.
 */
async function markEpisodes(prisma, accountId, showId, episodes, watched) {
  const list = episodes.filter((e) => Number.isInteger(e?.season) && Number.isInteger(e?.episode))
  if (!list.length) return 0
  const { history, marked } = await seenEpisodes(prisma, accountId, showId)
  const ids = list.map((e) => episodeId(showId, e.season, e.episode))
  if (!watched && prisma.watchedMark?.deleteMany) await prisma.watchedMark.deleteMany({ where: { accountId, videoId: { in: ids } } })
  const drop = []
  for (const e of list) {
    const k = key(e.season, e.episode)
    const itemId = episodeId(showId, e.season, e.episode)
    const shown = history.has(k) || (watched && marked.has(k))
    if (shown === watched) { drop.push(itemId); continue }
    await prisma.manualWatchOverride.upsert({
      where: { accountId_itemId: { accountId, itemId } },
      create: { accountId, itemId, watched },
      update: { watched, markedAt: new Date() },
    })
  }
  if (drop.length) await prisma.manualWatchOverride.deleteMany({ where: { accountId, itemId: { in: drop } } })
  return list.length
}

module.exports = { markFinished, undoFinished, latestMarks, markWins, episodeWatchedView, markEpisodes, episodeId }
