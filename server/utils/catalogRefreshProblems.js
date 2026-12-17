// Catalogs that refresh themselves and can't: say why, once per problem.
//
// An unattended refresh either applies, is held back (the source came back
// empty or more than 30% smaller - see catalogAutoRefresh.js), or fails (a
// key stopped working, the source can't be reached). The last two are kept on
// the catalog as CustomList.refreshProblem (JSON), which the Catalogs page
// shows as a "Needs a look" tag and the catalog's own page as a banner.
//
// One bell notice and push per problem, not per daily run: a catalog that
// fails the same way every day tells you once. The first refresh that applies
// again clears the problem and sends one "updating again" notice.
//
// Follows the "Catalog update problems" switch (notifyOnCatalogProblems), on
// by default.

function readProblem(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

// Which key a catalog's refresh leans on, by where it came from.
function keyNameFor(list, provider) {
  if (list?.smartRuleJson) return 'TMDb'
  switch (provider) {
    case 'tmdb':
    case 'anilist':
      return 'TMDb'
    case 'trakt':
      return 'Trakt'
    case 'myanimelist':
      return 'MyAnimeList'
    case 'mdblist':
      return 'MDBList'
    default:
      return null
  }
}

/** A failed refresh in plain words: { short (for the card), body }. */
function describeFailure(err, list, provider, { noKey = false } = {}) {
  const msg = String(err?.message || err || '')
  const keyName = keyNameFor(list, provider)
  if (/no longer recognized/i.test(msg)) {
    return { short: 'source link', body: 'Its source link is no longer recognized. Import it again to keep it updating.' }
  }
  if (keyName && (noKey || /\b40[13]\b|api.?key|client.?id|invalid key|unauthori[sz]ed|forbidden|no .*key|key .*(missing|required|not (set|configured))/i.test(msg))) {
    return { short: `${keyName} key`, body: `Its ${keyName} key stopped working. Fix the key and it picks up again.` }
  }
  if (/\b404\b|not found|private/i.test(msg)) {
    return { short: 'source not found', body: 'Its source list could not be found. It may have been deleted or made private.' }
  }
  return { short: 'source unreachable', body: 'Its source could not be reached. It tries again at the next refresh.' }
}

function heldProblem(fromCount, toCount) {
  const empty = toCount <= 0
  return {
    kind: 'held',
    short: 'Held back, review it',
    from: fromCount,
    to: Math.max(0, toCount),
    body: empty
      ? 'Its source came back empty, so your old list was kept. Review it.'
      : 'Its source shrank a lot, so your old list was kept. Review it.',
  }
}

function failedProblem(described) {
  return { kind: 'failed', short: `Can’t update: ${described.short}`, body: described.body }
}

async function catalogNoticesOn(prisma, accountId) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    return !(cfg && typeof cfg === 'object' && cfg.notifyOnCatalogProblems === false)
  } catch { return true }
}

async function sendCatalogNotice(prisma, list, title, body, dedupeKey) {
  try {
    const accountId = list.accountId
    if (!(await catalogNoticesOn(prisma, accountId))) return
    const { queueIfDigest } = require('./notificationDigest')
    if (await queueIfDigest(prisma, accountId, { switchKey: 'notifyOnCatalogProblems', onByDefault: true, category: 'catalog', summary: `${title} — ${body}` })) return
    const url = `/catalogs/${list.id}`
    const { createNotification } = require('./notificationStore')
    await createNotification(prisma, accountId, { type: 'catalog', title, body, url, dedupeKey })
    const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')
    if (isPushEnabled()) await sendPushToAccount(prisma, accountId, { title, body, icon: '/android-chrome-192x192.png', url })
  } catch (e) {
    console.warn('[CatalogAutoRefresh] Notice failed:', e?.message)
  }
}

const sameProblem = (a, b) => !!a && !!b && a.kind === b.kind && a.short === b.short

/**
 * Keep a problem on the catalog. Tells once: the same problem on a later run
 * only refreshes the numbers. Returns true when a notice went out.
 */
async function recordProblem(prisma, list, problem, now = new Date()) {
  const current = readProblem(list.refreshProblem)
  const next = { ...problem, since: sameProblem(current, problem) ? current.since : now.toISOString() }
  await prisma.customList.update({ where: { id: list.id }, data: { refreshProblem: JSON.stringify(next) } })
  if (sameProblem(current, problem)) return false
  const name = list.name || 'Untitled catalog'
  const title = problem.kind === 'held' ? `Catalog “${name}” was held back` : `Catalog “${name}” can’t update`
  await sendCatalogNotice(prisma, list, title, problem.body, `catalog-problem:${list.id}:${next.since}`)
  return true
}

/**
 * The refresh applied: the problem goes. `notify: false` when a person
 * applied it themselves (they don't need telling). Returns true if one was
 * cleared.
 */
async function clearProblem(prisma, list, { notify = true, now = new Date() } = {}) {
  if (!readProblem(list.refreshProblem)) return false
  await prisma.customList.update({ where: { id: list.id }, data: { refreshProblem: null } })
  if (notify) {
    const name = list.name || 'Untitled catalog'
    await sendCatalogNotice(prisma, list, `Catalog “${name}” is updating again`, 'Its last refresh worked.', `catalog-ok:${list.id}:${now.toISOString()}`)
  }
  return true
}

module.exports = { readProblem, describeFailure, heldProblem, failedProblem, recordProblem, clearProblem, keyNameFor }
