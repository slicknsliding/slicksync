// "Update their rows when catalogs change": each person's own choice, off by
// default (the household owns its own setup).
//
// SlickTrax rows live in a manifest the apps keep a copy of: Stremio stores
// the copy on the account at sync, and Nuvio caches it by its address. Items
// inside a catalog are always live, but a catalog that is added, renamed or
// removed only reaches someone's home when their SlickTrax address changes
// (routes/traxAddon.js traxPathVersion). For people with this switch on, the
// address carries a short fingerprint of the account's catalogs, so a change
// to them is a new address; the watcher below then syncs those people once
// the catalogs have stopped changing, so a burst of edits makes one sync.
//
// Kept in the account settings under traxFollowCatalogs[userId] = true, like
// the other per-person switches beside it (utils/screenTime.js patchEntry).

const crypto = require('crypto')
const { readSync, patchEntry } = require('./screenTime')

const KEY = 'traxFollowCatalogs'
const TICK_MS = 30 * 1000

/** A short fingerprint of what the rows show: each catalog's id and name. */
function catalogFingerprint(lists) {
  const parts = (lists || []).map((l) => [String(l.id), String(l.name || '')]).sort((a, b) => a[0].localeCompare(b[0]))
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 6)
}

const followsIn = (cfg, userId) => cfg?.[KEY]?.[userId] === true

async function isFollowing(prisma, accountId, userId) {
  const { cfg } = await readSync(prisma, accountId)
  return followsIn(cfg, userId)
}

async function setFollowing(prisma, accountId, userId, on) {
  await patchEntry(prisma, accountId, KEY, userId, on ? true : null)
  return !!on
}

/**
 * The version segment of this person's SlickTrax address, catalogs included
 * when they follow them. `lists` may be passed in when the caller has them.
 */
async function addressVersion(prisma, user, lists = null) {
  const { traxPathVersion, getListsForAccount } = require('../routes/traxAddon')
  if (!user?.accountId || !(await isFollowing(prisma, user.accountId, user.id))) return traxPathVersion(user)
  const all = lists || await getListsForAccount(prisma, user.accountId)
  return traxPathVersion(user, { catalogs: catalogFingerprint(all) })
}

// ---------------------------------------------------------------------------
// The watcher: every half minute, each account with followers has its
// catalogs fingerprinted. A new fingerprint waits one more tick unchanged
// (the burst is over), then everyone following there is synced once.

let syncPerson = null
/** Set by routes/users.js, which holds what a sync needs: (accountId, userId) => Promise. */
function useSync(fn) { syncPerson = fn || null }

/** Sync one person now, in the background (after they flip the switch themselves). */
function syncSoon(accountId, userId) {
  if (!syncPerson) return
  setImmediate(() => Promise.resolve(syncPerson(accountId, userId)).catch((e) => console.warn(`[SlickTrax] sync after catalog follow change ${userId}:`, e?.message)))
}

const seen = new Map() // accountId -> { synced, pending }

/** One pass. Returns the ids it synced, for tests. */
async function checkCatalogFollow(prisma) {
  const people = await prisma.user.findMany({
    where: { traxAddonEnabled: true, isActive: true, providerType: { in: ['stremio', 'nuvio'] } },
    select: { id: true, accountId: true },
  })
  const byAccount = new Map()
  for (const p of people) {
    if (!p.accountId) continue
    if (!byAccount.has(p.accountId)) byAccount.set(p.accountId, [])
    byAccount.get(p.accountId).push(p.id)
  }
  const synced = []
  for (const [accountId, ids] of byAccount) {
    const { cfg } = await readSync(prisma, accountId)
    const followers = ids.filter((id) => followsIn(cfg, id))
    if (!followers.length) { seen.delete(accountId); continue }
    const { getListsForAccount } = require('../routes/traxAddon')
    const fp = catalogFingerprint(await getListsForAccount(prisma, accountId))
    const state = seen.get(accountId)
    // First look (a restart, or the first follower): what their last sync
    // carried is not known here. Taking these catalogs as synced lost a
    // change made in between (seen live: a follower synced, a catalog added
    // seconds later, then the first look - the row never came). So they are
    // synced once more when the next look finds the catalogs unchanged; a
    // sync with nothing to change leaves their app as it is.
    if (!state) { seen.set(accountId, { synced: null, pending: fp }); continue }
    if (fp === state.synced) { state.pending = null; continue }
    if (state.pending !== fp) { state.pending = fp; continue }
    state.synced = fp
    state.pending = null
    if (!syncPerson) continue
    for (const id of followers) {
      try { await syncPerson(accountId, id); synced.push(id) } catch (e) { console.warn(`[SlickTrax] catalog follow sync ${id}:`, e?.message) }
    }
  }
  for (const accountId of [...seen.keys()]) if (!byAccount.has(accountId)) seen.delete(accountId)
  return synced
}

let timer = null
function scheduleCatalogFollow(prisma) {
  if (timer) clearInterval(timer)
  timer = setInterval(() => {
    if (require('./shutdownState').isShuttingDown()) return
    checkCatalogFollow(prisma).catch((e) => console.warn('[SlickTrax] catalog follow check failed:', e?.message))
  }, TICK_MS)
}

module.exports = {
  KEY, catalogFingerprint, isFollowing, setFollowing, addressVersion,
  useSync, syncSoon, checkCatalogFollow, scheduleCatalogFollow,
  forgetForTests: () => seen.clear(),
}
