// "Also remove it from AIOMetadata" on Remove from Activity
// (utils/removeViewing.js): the same viewing taken out of the person's
// history on their AIOMetadata too, and marked watched there again when the
// Trash restores it.
//
// AIOMetadata keeps every viewing with its date and, from 4.3, takes one back
// through its own page's API: POST /api/dashboard/jellyfin/<uuid>/history/remove
// { itemId, at, profile } answers 'removed' (it was watched more than once:
// that viewing goes) or 'unwatched' (it was the only one: the title turns
// unwatched), and 409 when it has no viewing near `at`. AIOMetadata passes it
// on to the trackers it tells about watches, as when it is deleted on its page.
//
// That API takes a session opened with the configuration password
// (POST /api/own-page/<uuid>/session -> { token, profiles }, the token sent
// as x-own-page), so the switch is offered only when:
//   - SlickSync keeps the password (aiometadataHousehold.rememberAccess); a
//     household user separated into a person of their own uses their owner's,
//     and a sign-in that came from a merge the one it was added with;
//   - the instance has its personal pages on (JELLYFIN_OWN_PAGES there,
//     read from /api/own-page/status);
//   - the person's profile opens without a PIN (SlickSync never keeps PINs).
//
// The Trash can put back only a viewing that left the title unwatched: it is
// marked watched again on its own date (AIOMetadata keeps that from 4.0).
// AIOMetadata has no way to add a second viewing at a date, so a removed
// rewatch stays removed there - the title is still watched, from the others.

const { canManage, configOf, accessFor, userIdFor, request } = require('./aiometadataHousehold')
const { plainId, refOf, userIdOf } = require('./profileKeys')

const KEY = 'aiometadata'
const NAME = 'AIOMetadata'
const MIN_VERSION = [4, 3, 0]
const SESSION_MS = 12 * 60 * 60 * 1000 // AIOMetadata's own sessions last 24h
const REFUSED_MS = 10 * 60 * 1000 // a refused password is not tried again for this long
const RELIST_MS = 5 * 60 * 1000 // a session opened to look for an unlisted profile is not opened again for this long
const STATUS_MS = 10 * 60 * 1000
// Two of SlickSync's times this close are the same viewing there.
const SAME_VIEWING_MS = 30 * 60 * 1000

const OWNER_SELECT = {
  id: true, username: true, accountId: true, providerType: true, jellyfinServerUrl: true, jellyfinServerKind: true,
  jellyfinServerId: true, jellyfinUserId: true, jellyfinUserName: true, jellyfinToken: true, aioConfigId: true, aioConfigPassword: true,
}

function defaultDeps(accountId) {
  const { decrypt, encrypt } = require('./encryption')
  const req = { appAccountId: accountId }
  return {
    decrypt: (text, opts) => decrypt(text, opts || req),
    createProvider: (row, { prisma }) => require('../providers').makeCreateProvider({ prisma, encrypt, getAccountId: () => accountId })(row, { decrypt: (t) => decrypt(t, req), req }),
  }
}

/**
 * The person's row as their Jellyfin-type sign-in: their own, or the
 * AIOMetadata one a merge gave them beside the sign-in it kept - with the
 * configuration it was added with, read from the merge's record
 * (userMerge.configOfMerged). Null when they have neither.
 */
async function signInOf(prisma, accountId, userId, dataDir) {
  const own = await prisma.user.findFirst({ where: { id: userId, accountId }, select: OWNER_SELECT })
  if (!own || own.providerType === 'jellyfin') return own
  const c = await prisma.userProviderCredential.findFirst({ where: { userId: own.id, providerType: 'jellyfin' } })
  if (c?.jellyfinServerKind !== KEY) return null
  return {
    ...own,
    providerType: 'jellyfin',
    jellyfinServerUrl: c.jellyfinServerUrl,
    jellyfinServerKind: c.jellyfinServerKind,
    jellyfinServerId: c.jellyfinServerId,
    jellyfinUserId: c.jellyfinUserId,
    jellyfinUserName: c.jellyfinUserName,
    jellyfinToken: c.jellyfinToken,
    __credentialId: c.id,
    ...require('./userMerge').configOfMerged(c, own.accountId, dataDir ? { dataDir } : undefined),
  }
}

/**
 * Whose configuration it is and which of its users are this person:
 * { me, where: { base, uuid, password }, targets: [{ jellyfinUserId, profile }] }
 * - `profile` is how SlickSync reads that user on `me`'s sign-in: by its id
 * there ("id:<user id>", utils/profileKeys.js), which a rename doesn't change
 * (null: the sign-in's own user). Null when SlickSync can't reach it.
 */
async function accessOf(prisma, accountId, userId, decrypt, dataDir) {
  const me = await signInOf(prisma, accountId, userId, dataDir)
  if (!me || me.providerType !== 'jellyfin' || me.jellyfinServerKind !== KEY || !me.jellyfinToken) return null
  if (canManage(me) && configOf(me.jellyfinServerUrl)) {
    // Household users merged into them watch as them - those SlickSync can
    // also mark watched again (it holds their sign-in).
    const merged = await require('./jellyfinProfiles').trackedProfiles(prisma, (t, o) => decrypt(t, o), me.id).catch(() => [])
    return {
      me,
      where: accessFor(me, decrypt),
      targets: [{ jellyfinUserId: me.jellyfinUserId, profile: null }, ...merged.map((p) => ({ jellyfinUserId: p.jellyfinUserId, profile: refOf(p.jellyfinUserId) }))],
    }
  }
  // A household user separated into a person of their own: their own sign-in,
  // their owner's password.
  const own = await prisma.jellyfinProfile.findFirst({ where: { ownUserId: me.id }, select: { ownerUserId: true, jellyfinUserId: true } })
  const owner = own && await signInOf(prisma, accountId, own.ownerUserId, dataDir)
  if (!owner || !canManage(owner) || !configOf(owner.jellyfinServerUrl)) return null
  return { me, where: accessFor(owner, decrypt), targets: [{ jellyfinUserId: own.jellyfinUserId || me.jellyfinUserId, profile: null }] }
}

const statusByBase = new Map() // base -> { at, on }
async function pagesOn(base) {
  const hit = statusByBase.get(base)
  if (hit && Date.now() - hit.at < STATUS_MS) return hit.on
  let on = false
  try { on = (await request(`${base}/api/own-page/status`))?.enabled === true } catch { on = false }
  statusByBase.set(base, { at: Date.now(), on })
  if (statusByBase.size > 200) statusByBase.delete(statusByBase.keys().next().value)
  return on
}

const sessions = new Map() // `${base}|${uuid}` -> { at, token, profiles, relistedAt, relistRefused, retry } or { at, refused }
async function sessionFor(where, { fresh = false, relisted = false } = {}) {
  const key = `${where.base}|${where.uuid}`
  const hit = sessions.get(key)
  if (!fresh && hit && Date.now() - hit.at < (hit.refused ? REFUSED_MS : SESSION_MS)) {
    if (hit.refused) throw Object.assign(new Error(hit.refused), { status: 409 })
    return hit
  }
  try {
    const data = await request(`${where.base}/api/own-page/${encodeURIComponent(where.uuid)}/session`, { method: 'POST', body: { password: where.password } })
    if (!data?.token) throw Object.assign(new Error('AIOMetadata opened no session'), { status: 502 })
    const held = { at: Date.now(), token: data.token, profiles: Array.isArray(data.profiles) ? data.profiles : [], relistedAt: relisted ? Date.now() : 0 }
    sessions.set(key, held)
    return held
  } catch (e) {
    // A wrong password counts against the instance's sign-in limit, so it
    // waits; anything else (the instance down) is tried again next time.
    if (e?.upstream === 401 || e?.upstream === 404) {
      sessions.set(key, { at: Date.now(), refused: e.message })
      e.status = 409
    }
    throw e
  } finally {
    if (sessions.size > 200) sessions.delete(sessions.keys().next().value)
  }
}

/**
 * A new session, to look for a profile the one in hand doesn't list. When it is
 * refused, the one in hand still works for the profiles it does list: it is
 * kept, with why and when, so neither the switch nor the removal goes with it
 * and it isn't asked for again on every removal. When it lists none of the
 * profiles asked for (`listed` false), only a refused password has to wait like
 * that; anything else is thrown and tried again next time (`retry`).
 */
async function relist(where, session, listed) {
  try {
    return await sessionFor(where, { fresh: true, relisted: true })
  } catch (e) {
    const key = `${where.base}|${where.uuid}`
    // Another removal got a new one meanwhile: that one, not the older one in hand.
    const newer = sessions.get(key)
    if (newer !== session && newer?.token) return newer
    const password = e?.upstream === 401 || e?.upstream === 404
    if (!listed && !password) throw e
    const held = { ...session, relistedAt: Date.now(), relistRefused: e?.message || 'AIOMetadata did not answer', retry: !password }
    sessions.set(key, held)
    return held
  }
}

/** The profile key AIOMetadata knows a user by ('' is the main one), or null. */
function keyOf(uuid, jellyfinUserId, profiles) {
  const id = plainId(jellyfinUserId)
  if (!id) return null
  if (id === plainId(uuid)) return ''
  const p = profiles.find((x) => typeof x?.key === 'string' && x.key && userIdFor(uuid, x.key) === id)
  return p ? p.key : null
}

/** This person's users the session can reach: [{ key, profile }] (PIN-locked ones left out). */
function openTargets(access, session) {
  const out = []
  for (const t of access.targets) {
    const key = keyOf(access.where.uuid, t.jellyfinUserId, session.profiles)
    if (key == null || out.some((o) => o.key === key)) continue
    const p = session.profiles.find((x) => x?.key === key)
    if (p && p.open !== false) out.push({ key, profile: t.profile })
  }
  return out
}

async function usable(prisma, accountId, userId, deps) {
  const access = await accessOf(prisma, accountId, userId, deps.decrypt, deps.dataDir).catch(() => null)
  if (!access) return null
  const { aiomAtLeast } = require('../providers/jellyfin')
  if (!(await aiomAtLeast(access.me.jellyfinServerUrl, MIN_VERSION))) return null
  if (!(await pagesOn(access.where.base))) return null
  return access
}

/**
 * The apps Remove from Activity can also take this person's viewing out of:
 * [{ key, name }] - empty when none.
 */
async function appsFor(prisma, accountId, userId, deps = defaultDeps(accountId)) {
  try {
    const access = await usable(prisma, accountId, userId, deps)
    if (!access) return []
    const session = await sessionFor(access.where)
    return openTargets(access, session).length ? [{ key: KEY, name: NAME }] : []
  } catch {
    return []
  }
}

/**
 * Takes the viewing out of their AIOMetadata. `ats` are SlickSync's times for
 * it (ms): the history entries of that day, else when its sessions ended.
 * `profileLabels` are the household profiles those rows name - [] when one of
 * the rows is the main profile's own, with the ones named beside it in
 * `besideMain`. Each is named by its id on the server ("id:<user id>",
 * utils/profileKeys.js) when the row has its key, else by the name the row
 * carries.
 * Returns { key, name, outcome, record } - outcome 'removed' | 'unwatched'
 * (as AIOMetadata did), 'none' (no viewing there then), 'locked',
 * 'unavailable' or 'failed' (with `message`); `record` is what the Trash
 * needs to put it back.
 */
async function takeBack(prisma, accountId, userId, { itemId, videoId = null, ats = [], profileLabel = null, profileLabels = profileLabel ? [profileLabel] : [], besideMain = [] }, deps = defaultDeps(accountId)) {
  const out = (outcome, extra = {}) => ({ key: KEY, name: NAME, outcome, ...extra })
  try {
    const access = await usable(prisma, accountId, userId, deps)
    if (!access) return out('unavailable')
    const times = []
    for (const at of [...ats].filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b)) {
      if (!times.length || at - times[times.length - 1] > SAME_VIEWING_MS) times.push(at)
    }
    if (!times.length) return out('none')
    const provider = deps.createProvider(access.me, { prisma })
    const aiomItem = provider && await provider.findItem(videoId || itemId, videoId ? 'series' : 'movie')
    if (!aiomItem) return out('none')
    let session = await sessionFor(access.where)
    // Which users on the server those rows name. A row with a key names its
    // user outright, whatever the profile is called now. One without a key
    // goes by the name it carries, as before.
    const unkeyed = [...new Set([profileLabel, ...profileLabels, ...besideMain].filter((p) => p && !userIdOf(p)))]
    const byName = unkeyed.length ? await prisma.jellyfinProfile.findMany({ where: { ownerUserId: access.me.id, name: { in: unkeyed } }, select: { jellyfinUserId: true, name: true } }) : []
    const usersOf = (p) => (userIdOf(p) ? [userIdOf(p)] : byName.filter((r) => r.name === p).map((r) => plainId(r.jellyfinUserId)))
    // The sign-in's own user, named by its id, is the main profile's own row.
    const ownId = plainId(access.targets.find((t) => !t.profile)?.jellyfinUserId)
    const isOwn = (p) => !!ownId && userIdOf(p) === ownId
    if (profileLabels.some(isOwn)) {
      besideMain = profileLabels.filter((p) => !isOwn(p))
      profileLabels = []
    }
    const first = new Set(profileLabel && !isOwn(profileLabel) ? usersOf(profileLabel) : [])
    const beside = new Set(besideMain.flatMap(usersOf))
    // Recorded under household profiles of theirs: those profiles' histories
    // only, never the main one's instead. One SlickSync isn't signed in to
    // keeps its viewing: the Trash couldn't put it back.
    const named = [...new Set(profileLabels.flatMap(usersOf))].map((id) => ({ jellyfinUserId: id }))
    const theirs = named.length ? access.targets.filter((t) => t.profile && named.some((n) => n.jellyfinUserId === plainId(t.jellyfinUserId))) : access.targets
    if (!theirs.length) return out('failed', { message: 'that sign-in needs reconnecting' })
    // A profile added on AIOMetadata since the session was opened is in a new
    // one. A row no session lists (signed in, from a configuration they had
    // before) asks for one again only after a while, not on every removal -
    // unless the last one was refused and none of these is in the one in hand.
    const keyIn = (row) => keyOf(access.where.uuid, row.jellyfinUserId, session.profiles)
    const isListed = (row) => keyIn(row) != null
    const relisted = () => Date.now() - (session.relistedAt || 0) < RELIST_MS && (!session.retry || theirs.some(isListed))
    if (named.length && !theirs.every(isListed) && !relisted()) session = await relist(access.where, session, theirs.some(isListed))
    // Refused, so one of them may be there and wasn't looked in.
    const refusal = named.length && !theirs.every(isListed) ? session.relistRefused : null
    // Their own profile's viewing, and AIOMetadata keeps that profile behind a
    // PIN: it can't be looked in, and no other profile stands in for it. A
    // household profile is asked only when that day's rows name it as well.
    const own = profileLabels.length ? null : theirs.find((t) => !t.profile)
    const ownPinned = !!own && session.profiles.some((p) => p?.key === keyIn(own) && p.open === false)
    // The profile it was recorded under first, when SlickSync knows it.
    const targets = openTargets({ ...access, targets: theirs }, session)
      .filter((o) => !ownPinned || (o.profile && beside.has(userIdOf(o.profile))))
      .sort((a, b) => (b.profile && first.has(userIdOf(b.profile)) ? 1 : 0) - (a.profile && first.has(userIdOf(a.profile)) ? 1 : 0))
    if (!targets.length && !named.length) return out('locked')
    // What is said when nothing is taken out: why a new session was refused,
    // when one was needed. Else a profile it was recorded under
    // that couldn't be looked in may still have it. One behind a PIN first,
    // then one AIOMetadata lists that SlickSync isn't signed in to - told by
    // the key it is listed under, so a row from a configuration they had
    // before is no other profile. Neither: it is gone from AIOMetadata, or
    // has no viewing of it then.
    const keys = new Set(theirs.map(keyIn).filter((k) => k != null))
    const pinned = named.length > 0 && [...keys].some((k) => !targets.some((o) => o.key === k))
    const signedOut = named.some((n) => { const k = keyIn(n); return k != null && !keys.has(k) })
    const nothing = () => (refusal ? out('failed', { message: refusal }) : pinned || ownPinned ? out('locked') : signedOut ? out('failed', { message: 'that sign-in needs reconnecting' }) : out('none'))
    if (!targets.length) return nothing()
    const send = async (body) => {
      const url = `${access.where.base}/api/dashboard/jellyfin/${encodeURIComponent(access.where.uuid)}/history/remove`
      try {
        return await request(url, { method: 'POST', body, headers: { 'x-own-page': session.token } })
      } catch (e) {
        if (e?.upstream !== 401) throw e
        session = await sessionFor(access.where, { fresh: true }) // it ran out
        return request(url, { method: 'POST', body, headers: { 'x-own-page': session.token } })
      }
    }
    const done = []
    for (const at of times) {
      for (const t of targets) {
        try {
          const r = await send({ itemId: aiomItem, at: Math.round(at), profile: t.key })
          if (r?.outcome === 'removed' || r?.outcome === 'unwatched') { done.push({ at: Math.round(at), outcome: r.outcome, profile: t.profile }); break }
        } catch (e) {
          if (e?.upstream === 409) continue // not this profile's, or not then
          throw e
        }
      }
    }
    if (!done.length) return nothing()
    const outcome = done.some((d) => d.outcome === 'unwatched') ? 'unwatched' : 'removed'
    return out(outcome, { record: { key: KEY, userId, itemId: aiomItem, done } })
  } catch (e) {
    return out('failed', { message: e?.message || 'AIOMetadata did not answer' })
  }
}

/** From the Trash: marks watched again, on its date, what takeBack left unwatched. Returns how many. */
async function putBack(prisma, accountId, record, deps = defaultDeps(accountId)) {
  if (record?.key !== KEY) return 0
  const unwatched = (record.done || []).filter((d) => d.outcome === 'unwatched')
  if (!unwatched.length) return 0
  const me = await signInOf(prisma, accountId, record.userId, deps.dataDir)
  const provider = me && deps.createProvider(me, { prisma })
  if (!provider) return 0
  let restored = 0
  for (const d of unwatched) {
    try { await provider.setPlayedAt(record.itemId, d.at, d.profile || null); restored++ } catch { /* left as it is there */ }
  }
  return restored
}

function forgetForTests() {
  sessions.clear()
  statusByBase.clear()
}

module.exports = { appsFor, takeBack, putBack, defaultDeps, forgetForTests, KEY }
