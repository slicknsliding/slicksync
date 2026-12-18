// Follow alerts: the two "tell me when this changes" feeds.
//
//   person - an actor or director you follow; alerts when they have a NEW
//            release (TMDb credits), which is the gap between "I loved their
//            last film" and ever hearing about the next one.
//   show   - a show someone finished; alerts when TMDb's status changes
//            (renewed / canceled / a premiere date appears). The episode
//            calendar covers a show while it is airing; nothing covered the
//            wait afterwards, which is exactly when people forget.
//
// Both ride the existing notification plumbing (push + bell primary), and
// both are muteable per subject - the user asked for that explicitly, and a
// feed you cannot quiet is one people switch off entirely. A muted row is
// skipped here but kept, so the UI can still show it and un-muting restores
// the alert without losing what was already announced.
//
// Uses the account's own TMDb key (resolveKeyFromSettings, same as every
// other integration); with no key the sweep is a no-op rather than an error.

const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000 // twice a day - renewals and credits are not minute-scale news
const BOOT_DELAY_MS = 5 * 60 * 1000

const STATUS_LABEL = {
  'Returning Series': 'renewed and returning',
  'In Production': 'in production',
  'Planned': 'planned',
  'Canceled': 'canceled',
  'Ended': 'ended',
}

async function tmdbGet(path, tmdbKey) {
  try {
    const sep = path.includes('?') ? '&' : '?'
    const res = await fetch(`https://api.themoviedb.org/3${path}${sep}api_key=${encodeURIComponent(tmdbKey)}`, {
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** Show status changes: renewed, canceled, or a premiere date appearing. */
async function checkShow(prisma, accountId, row, tmdbKey) {
  const found = await tmdbGet(`/find/${encodeURIComponent(row.subjectId)}?external_source=imdb_id`, tmdbKey)
  const hit = found?.tv_results?.[0]
  if (!hit?.id) return null
  const detail = await tmdbGet(`/tv/${hit.id}`, tmdbKey)
  if (!detail?.status) return null

  // The signature is status + next air date together, so "renewed" and
  // "renewed AND now dated" are two separate pieces of news rather than one.
  const nextDate = detail.next_episode_to_air?.air_date || ''
  const signature = `${detail.status}|${nextDate}`
  if (row.lastSeen === signature) return null

  // First sight of a followed show just records where it stands - alerting
  // on the state it was already in would be noise, not news.
  if (!row.lastSeen) return { signature, silent: true }

  const label = STATUS_LABEL[detail.status] || detail.status
  const body = nextDate
    ? `${row.name} is ${label} - next episode airs ${nextDate}.`
    : `${row.name} is ${label}.`
  return { signature, title: `${row.name}: ${label}`, body, url: `/discover?q=${encodeURIComponent(row.name)}` }
}

// TV genres that are appearances, not work: Talk, News, Reality (awards
// shows and late-night spots are listed under these).
const APPEARANCE_GENRES = new Set([10767, 10763, 10764])
const AS_THEMSELVES = /\b(self|himself|herself|themselves)\b|archive footage/i

const creditDate = (c) => String(c?.release_date || c?.first_air_date || '')

/**
 * The credits that count as their work and are already out, newest first.
 * A title dated later is a listing, not news; a talk-show or awards spot, or
 * a role as themselves, is an appearance. Either one used to become the
 * remembered credit and swallow the alert for the real release after it.
 */
function releasedWork(credits, today) {
  const cast = (Array.isArray(credits?.cast) ? credits.cast : [])
    .filter((c) => !AS_THEMSELVES.test(String(c?.character || '')))
  const crew = (Array.isArray(credits?.crew) ? credits.crew : [])
    .filter((c) => c?.job !== 'Thanks')
  return [...cast, ...crew]
    .filter((c) => c?.id && /^\d{4}-\d{2}-\d{2}/.test(creditDate(c)) && creditDate(c).slice(0, 10) <= today)
    .filter((c) => !(Array.isArray(c.genre_ids) && c.genre_ids.some((g) => APPEARANCE_GENRES.has(g))))
    // Same date: the higher id first, so the pick doesn't flip between checks.
    .sort((a, b) => creditDate(b).localeCompare(creditDate(a)) || Number(b.id) - Number(a.id))
}

/** New credits for a followed person. */
async function checkPerson(prisma, accountId, row, tmdbKey, now = new Date()) {
  const credits = await tmdbGet(`/person/${encodeURIComponent(row.subjectId)}/combined_credits`, tmdbKey)
  const all = releasedWork(credits, now.toISOString().slice(0, 10))
  const newest = all[0]
  if (!newest) return null

  const signature = String(newest.id)
  if (row.lastSeen === signature) return null
  if (!row.lastSeen) return { signature, silent: true }
  // The remembered credit isn't among their released work: a listing or an
  // appearance remembered before this check existed (or one TMDb dropped).
  // Take the newest real release quietly - announcing it now would call an
  // older title new.
  if (!all.some((c) => String(c.id) === row.lastSeen)) return { signature, silent: true }

  const date = creditDate(newest)
  const title = newest.title || newest.name
  return {
    signature,
    title: `New from ${row.name}`,
    body: `${title}${date ? ` (${String(date).slice(0, 4)})` : ''} is out.`,
    url: `/discover?q=${encodeURIComponent(title || row.name)}`,
  }
}

async function runFollowSweep(prisma, deps = {}) {
  let rows
  try {
    rows = await prisma.followedSubject.findMany({ where: { muted: false, ...(deps.accountId ? { accountId: deps.accountId } : {}) } })
  } catch {
    return // table may not exist yet on an instance mid-upgrade
  }
  if (rows.length === 0) return

  for (const row of rows) {
    try {
      const tmdbKey = await deps.resolveTmdbKeyForAccount?.(prisma, row.accountId)
      if (!tmdbKey) continue
      const result = row.kind === 'person'
        ? await checkPerson(prisma, row.accountId, row, tmdbKey)
        : await checkShow(prisma, row.accountId, row, tmdbKey)
      if (!result) {
        await prisma.followedSubject.update({ where: { id: row.id }, data: { lastCheckedAt: new Date() } }).catch(() => {})
        continue
      }
      await prisma.followedSubject.update({
        where: { id: row.id },
        data: { lastSeen: result.signature, lastCheckedAt: new Date() },
      }).catch(() => {})
      if (result.silent) continue

      const { createNotification } = require('./notificationStore')
      await createNotification(prisma, row.accountId, {
        type: 'episode',
        title: result.title,
        body: result.body,
        poster: row.poster || null,
        url: result.url,
        dedupeKey: `follow-${row.kind}-${row.subjectId}-${result.signature}`,
      }).catch(() => {})
      const { sendPushToAccount } = require('./pushNotifications')
      await sendPushToAccount(prisma, row.accountId, {
        title: result.title,
        body: result.body,
        url: result.url,
      }).catch(() => {})
    } catch (e) {
      console.warn(`[FollowWatch] check failed for ${row.kind} ${row.subjectId}:`, e?.message)
    }
  }
}

let timer = null

function scheduleFollowWatch(prisma, deps) {
  if (timer) { clearInterval(timer); timer = null }
  const run = () => runFollowSweep(prisma, deps).then(() => require('./jobStatus').noteRun('followWatch', { ok: true })).catch((e) => require('./jobStatus').noteRun('followWatch', { ok: false, message: e?.message }))
  setTimeout(run, BOOT_DELAY_MS)
  timer = setInterval(run, SWEEP_INTERVAL_MS)
}

function clearFollowWatch() {
  if (timer) { clearInterval(timer); timer = null }
}

module.exports = { runFollowSweep, scheduleFollowWatch, clearFollowWatch, checkPerson, releasedWork }
