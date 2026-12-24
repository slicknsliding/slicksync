// "Keep my apps in step" (client: app/(admin)/in-step): everyone's profiles on
// every app, put on one row per person, and each row kept in step.
//
// A row is nothing new: it is the Keep in step setting (keepInStep.js) of one
// of the people on it, with the others' sign-ins as linked places. Nobody is
// merged and nothing is moved, so a row can be changed at any time.
//
// A place is one profile on one app, named "<person id>|<side>" - the side as
// in watchCopy/index.js. `main` marks the profile a person here simply is; the
// rest are profiles that count as part of somebody else. A row made only of
// those has nobody to keep its setting, so one of them gets a person of its
// own (what "Give them their own person" does on the Users page).

const kis = require('./keepInStep')

const APPS = ['stremio', 'nuvio', 'jellyfin', 'aiostreams', 'aiometadata']
const PLACES_FOR_MS = 2 * 60 * 1000

const fail = (message, status = 400) => Object.assign(new Error(message), { status })
const parse = (json) => { try { return JSON.parse(json) || [] } catch { return [] } }
const ownIndex = (u) => (Number(u.nuvioProfileId) > 0 ? Number(u.nuvioProfileId) : 1)

const cache = new Map() // account -> { at, value, turn }
// A list that was still being read when a place was renamed or handed on may
// be from before that: it is used that once and not kept, and neither is an
// older one it was read to replace.
let forgotten = 0
function forget(accountId) { forgotten++; cache.delete(accountId) }
// Two lists being read at once can answer in either order: the one asked for
// last is the one kept.
let reads = 0

async function placesFor(prisma, deps, accountId, { fresh = false, now = Date.now() } = {}) {
  const hit = cache.get(accountId)
  if (!fresh && hit && now - hit.at < PLACES_FOR_MS) return hit.value
  const before = forgotten
  const turn = ++reads
  const value = await readPlaces(prisma, deps, accountId)
  if (before !== forgotten) { cache.delete(accountId); return value }
  if (cache.get(accountId)?.turn > turn) return value
  if (cache.size > 2000) cache.delete(cache.keys().next().value)
  cache.set(accountId, { at: now, value, turn })
  return value
}

/**
 * Every profile on every app signed in here, and how else each can be named:
 * { places: [{ key, app, name, names, personId, main, splits, avatar, color, person, locked, unlock }], sameAs: { otherKey: key } }
 * `splits`: a profile that can get a person of its own (not one that came in
 * with a merge).
 */
async function readPlaces(prisma, deps, accountId) {
  const users = await prisma.user.findMany({ where: { accountId }, orderBy: [{ position: 'asc' }, { id: 'asc' }] })
  const creds = await prisma.userProviderCredential.findMany({ where: { userId: { in: users.map((u) => u.id) } } }).catch(() => [])
  const byId = new Map(users.map((u) => [u.id, u]))
  const places = []
  const sameAs = {}
  const person = (u) => ({ id: u.id, username: u.username, email: u.email || null, avatarUrl: u.avatarUrl || null, useGravatar: u.useGravatar === true, colorIndex: u.colorIndex ?? 0 })
  const add = (place, u, names) => {
    const all = [...new Set(names.map((n) => String(n || '').trim()).filter(Boolean))]
    places.push({ avatar: null, color: null, locked: null, unlock: null, main: false, splits: false, ...place, name: all[0] || u.username, names: all, personId: u.id, person: place.main ? person(u) : null })
  }

  // Stremio: the account's own profile, and the others on it.
  const stremio = users.filter((u) => (u.providerType || 'stremio') === 'stremio' && u.stremioAuthKey)
  const profilesOf = new Map() // Stremio account -> its rows
  await Promise.all(stremio.filter((u) => !u.stremioProfileId).map(async (u) => {
    let rows = null
    try {
      const synced = await require('../stremioProfiles').syncProfiles(prisma, { accountId, mainUser: u, authKey: deps.decrypt(u.stremioAuthKey) })
      rows = synced?.rows || null
    } catch { /* Stremio isn't answering: what is known here will do */ }
    if (!rows && u.stremioAccountId) rows = await prisma.stremioProfile.findMany({ where: { accountId, stremioAccountId: u.stremioAccountId } }).catch(() => [])
    if (u.stremioAccountId) profilesOf.set(u.stremioAccountId, (rows || []).sort((a, b) => a.slot - b.slot))
  }))
  const listed = new Set()
  for (const u of stremio) {
    const rows = profilesOf.get(u.stremioAccountId) || []
    const row = rows.find((r) => (u.stremioProfileId ? r.profileId === u.stremioProfileId : r.slot === 1))
    add({ key: `${u.id}|stremio`, app: 'stremio', main: true }, u, rows.length > 1 ? [row?.name, u.username] : [u.username, row?.name])
    if (u.stremioProfileId) continue
    for (const r of rows.filter((x) => x.slot > 1)) {
      const key = `${u.id}|stremio:${r.slot}`
      const own = stremio.find((x) => x.stremioProfileId === r.profileId && x.stremioAccountId === u.stremioAccountId)
      if (own) { sameAs[key] = `${own.id}|stremio`; continue }
      const at = `${u.stremioAccountId}:${r.slot}`
      if (listed.has(at)) continue
      listed.add(at)
      add({ key, app: 'stremio', splits: true, locked: r.authKey ? null : 'pin', unlock: r.authKey ? null : { app: 'stremio', userId: u.id, index: r.slot } }, u, [r.name || `Profile ${r.slot}`])
    }
  }
  for (const c of creds.filter((x) => x.providerType === 'stremio' && x.stremioAuthKey)) {
    const u = byId.get(c.userId)
    add({ key: `${u.id}|stremio`, app: 'stremio', main: true }, u, [u.username])
  }

  // Nuvio: one read per account, however many people are on it.
  const nuvio = [
    ...users.filter((u) => u.providerType === 'nuvio' && u.nuvioRefreshToken).map((u) => ({ u, row: u, index: ownIndex(u), account: u.nuvioUserId || u.id })),
    ...creds.filter((c) => c.providerType === 'nuvio' && c.nuvioRefreshToken).map((c) => ({ u: byId.get(c.userId), row: null, index: 1, account: c.nuvioUserId || c.id })),
  ]
  const nuvioAccounts = new Map()
  for (const n of nuvio) nuvioAccounts.set(n.account, [...(nuvioAccounts.get(n.account) || []), n])
  const { personWithSignIns } = require('./index')
  await Promise.all([...nuvioAccounts.values()].map(async (on) => {
    on.sort((a, b) => a.index - b.index)
    let profiles = []
    let avatars = null
    for (const n of on) {
      try {
        const { rows } = await personWithSignIns(prisma, accountId, n.u.id)
        const provider = deps.createProvider(rows.nuvio)
        const read = await Promise.all([provider.getProfiles(), provider.getProfileAvatars?.().catch(() => null)])
        profiles = read[0].map((p) => ({ index: Number(p.profile_index ?? p.profileIndex), name: p.name, color: p.avatar_color_hex || null })).filter((p) => p.index > 0)
        avatars = read[1]
        break
      } catch { /* signed out on this one: the next person on the account may still be in */ }
    }
    n: for (const n of on) {
      if (places.some((p) => p.key === `${n.u.id}|nuvio:${n.index}`)) continue n
      const p = profiles.find((x) => x.index === n.index)
      add({ key: `${n.u.id}|nuvio:${n.index}`, app: 'nuvio', main: true, avatar: avatars?.get(n.index)?.url || null, color: p?.color || null }, n.u, profiles.length > 1 ? [p?.name, n.u.username] : [n.u.username, p?.name])
    }
    for (const p of profiles.sort((a, b) => a.index - b.index)) {
      const own = on.find((n) => n.index === p.index)
      const key = own ? `${own.u.id}|nuvio:${p.index}` : `${on[0].u.id}|nuvio:${p.index}`
      for (const n of on) if (`${n.u.id}|nuvio:${p.index}` !== key) sameAs[`${n.u.id}|nuvio:${p.index}`] = key
      if (!own) add({ key, app: 'nuvio', splits: !!on[0].row, avatar: avatars?.get(p.index)?.url || null, color: p.color }, on[0].u, [p.name || `Profile ${p.index}`])
    }
  }))

  // Jellyfin, AIOStreams and AIOMetadata: the sign-in, and its household.
  const { describeHousehold } = require('../jellyfinProfiles')
  const servers = [
    ...users.filter((u) => u.providerType === 'jellyfin' && u.jellyfinToken).map((u) => ({ u, row: u })),
    ...creds.filter((c) => c.providerType === 'jellyfin' && c.jellyfinToken).map((c) => ({ u: byId.get(c.userId), row: c })),
  ]
  for (const { u, row } of servers) {
    const app = APPS.includes(row.jellyfinServerKind) ? row.jellyfinServerKind : 'jellyfin'
    add({ key: `${u.id}|jellyfin`, app, main: true }, u, [u.username, row.jellyfinUserName])
    if (app === 'jellyfin') continue
    for (const h of await describeHousehold(prisma, u.id).catch(() => [])) {
      const key = `${u.id}|jellyfin:${encodeURIComponent(h.name)}`
      if (h.status === 'own') { sameAs[key] = `${h.person.id}|jellyfin`; continue }
      if (h.status === 'untracked') continue
      const locked = h.status === 'needs-pin' ? 'pin' : h.status === 'needs-sign-in' ? 'password' : null
      add({ key, app, splits: row === u, avatar: h.avatarUrl, locked, unlock: locked ? { app, profileId: h.id } : null, profileId: h.id }, u, [h.name])
    }
  }
  places.sort((a, b) => APPS.indexOf(a.app) - APPS.indexOf(b.app) || 0)
  return { places, sameAs }
}

const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/**
 * Who is who, by name: the same name on two apps is one row (then the same
 * email; sign-ins that already are one person here stay together). `rows` (arrays
 * of keys) are kept as they are and only filled up, never with one that was
 * left out of that row (`leftOut`, a set per row). With one profile on each
 * app there is nobody else it could be, so those go together whatever they
 * are called.
 */
function matchRows(places, rows = [], leftOut = []) {
  const byKey = new Map(places.map((p) => [p.key, p]))
  const out = rows.map((keys) => keys.map((k) => byKey.get(k)).filter(Boolean))
  const placed = new Set(out.flat().map((p) => p.key))
  const open = places.filter((p) => !placed.has(p.key))
  const hasApp = (row, app) => row.some((p) => p.app === app)
  const namesOf = (p) => p.names.map(norm).filter(Boolean)
  const same = (a, b) => namesOf(a).some((n) => namesOf(b).includes(n))
  const samePerson = (a, b) => a.main && b.main && a.personId === b.personId
  const sameEmail = (a, b) => a.main && b.main && a.person?.email && a.person.email.toLowerCase() === b.person?.email?.toLowerCase()
  for (const p of open) {
    const row = [samePerson, same, sameEmail].reduce((found, rule) => found || out.find((r, i) => !leftOut[i]?.has(p.key) && !hasApp(r, p.app) && r.some((x) => rule(x, p))), null)
    if (row) row.push(p); else out.push([p])
  }
  if (!rows.length) {
    const perApp = new Map()
    for (const p of places) perApp.set(p.app, (perApp.get(p.app) || 0) + 1)
    if (perApp.size > 1 && [...perApp.values()].every((n) => n === 1)) return [places.map((p) => p.key)]
  }
  return out.filter((r) => r.length).map((r) => r.map((p) => p.key))
}

/** The rows that are on: each Keep in step setting, with every place named in full. */
async function currentRows(prisma, accountId, { places, sameAs }) {
  const settings = await prisma.watchSyncSetting.findMany({ where: { accountId, enabled: true } })
  if (!settings.length) return []
  const byKey = new Map(places.map((p) => [p.key, p]))
  const moves = await Promise.all(settings.map((s) => prisma.watchSyncMove.findMany({ where: { userId: s.userId }, orderBy: { at: 'desc' }, take: 10 }).catch(() => [])))
  return settings.map((s, i) => {
    const members = parse(s.members)
    const mode = new Map(members.map((m) => [m.side.includes('|') ? m.side : `${s.userId}|${m.side}`, m.mode]))
    // Their own sign-ins take part unless told otherwise; the rest are the
    // ones chosen. (The same rule as keepInStep.describe.)
    const keys = new Set(places.filter((p) => p.main && p.personId === s.userId && (mode.get(p.key) || 'both') !== 'off').map((p) => p.key))
    const leftOut = new Set()
    const picked = new Map()
    for (const [key, m] of mode) {
      const k = sameAs[key] || key
      if (byKey.has(k)) { (m === 'off' ? leftOut : keys).add(k); picked.set(k, m) }
    }
    const ordered = places.filter((p) => keys.has(p.key)).map((p) => p.key)
    // Nothing is said of a place while the row has nothing to move: fewer
    // than two places, or none that sends (as keepInStep.describe). A household
    // profile of their own that isn't signed in is no place meanwhile.
    const moving = ordered.filter((k) => { const p = byKey.get(k); return !(p.locked && p.app !== 'stremio' && p.personId === s.userId) })
    const sends = moving.length > 1 && moving.some((k) => (picked.get(k) || 'both') === 'both')
    return {
      id: s.userId,
      places: ordered,
      leftOut,
      since: s.enabledAt,
      lastPass: s.lastPassAt,
      error: s.lastError || null,
      last: kis.movesWithMissed(moves[i], sends ? kis.readMissed(s.missed) : [])[0] || null,
    }
  })
}

/** The current rows as the page shows them: a place on the first one that has it, and none of fewer than two. */
function onPage(rows) {
  const seen = new Set()
  return rows
    .map((r) => ({ ...r, places: r.places.filter((k) => !seen.has(k) && seen.add(k)) }))
    .filter((r) => r.places.length > 1)
}

/** What the page shows: every app's profiles, the rows that are on, and the rows it would make. */
async function state(prisma, deps, accountId, { fresh = false } = {}) {
  const found = await placesFor(prisma, deps, accountId, { fresh })
  const rows = onPage(await currentRows(prisma, accountId, found))
  return {
    places: found.places.map(({ names, profileId, splits, ...p }) => p),
    rows: rows.map(({ leftOut, ...r }) => r),
    proposal: matchRows(found.places, rows.map((r) => r.places), rows.map((r) => r.leftOut)),
  }
}

/**
 * Keep exactly these rows in step: [[key, key], ...]. A row of one is left
 * out, and whoever is on no row any more is switched off.
 */
async function saveRows(prisma, deps, accountId, rows, now = Date.now()) {
  if (!Array.isArray(rows)) throw fail('Nothing to keep in step')
  let found = await placesFor(prisma, deps, accountId)
  let byKey = new Map(found.places.map((p) => [p.key, p]))
  // One that is on already stays on, also while it can't be read.
  const rowsNow = await currentRows(prisma, accountId, found)
  const already = new Set(rowsNow.flatMap((r) => r.places))
  const used = new Set()
  const wanted = []
  for (const row of rows) {
    const keys = [...new Set((Array.isArray(row) ? row : []).map(String))]
    for (const k of keys) {
      const p = byKey.get(k)
      if (!p) throw fail('One of those profiles is no longer there - try again', 409)
      if (p.locked && !already.has(k)) throw fail(`${p.name} on ${kis.APP_NAME[p.app]} needs its ${p.locked === 'pin' ? 'PIN' : 'password'} first`)
      if (used.has(k)) throw fail(`${p.name} on ${kis.APP_NAME[p.app]} is on two rows`)
      used.add(k)
    }
    if (keys.length > 1) wanted.push(keys)
  }

  const settings = await prisma.watchSyncSetting.findMany({ where: { accountId } })
  const on = new Set(settings.filter((s) => s.enabled).map((s) => s.userId))
  const holders = new Set()
  // Whose own sign-in is on one of the rows: that row is the one they can keep.
  const placed = new Set(wanted.flat().map((k) => byKey.get(k)).filter((p) => p.main).map((p) => p.personId))
  // The one a row belongs to now, while a profile of theirs is on it and their
  // own sign-in is on no row (a profile's person was merged back into them).
  const keeper = (keys) => rowsNow.find((r) => !placed.has(r.id) && !holders.has(r.id)
    && keys.some((k) => byKey.get(k).personId === r.id) && r.places.some((k) => keys.includes(k)))?.id || null
  // Whoever holds a row while a sign-in of their own is not on it, or has one on
  // somebody else's row (both after a merge), would take the other row or lose
  // their own. Then everybody the page shows a row for is settled first.
  const shown = onPage(rowsNow)
  const settle = rowsNow.some(({ id }) => found.places.some((p) => p.main && p.personId === id
    && shown.some((r) => (r.id === id) !== r.places.includes(p.key))))
  const signedInOn = (r, keys) => keys.some((k) => byKey.get(k).main && byKey.get(k).personId === r.id)
  const holds = (r, keys) => r.places.some((k) => keys.includes(k)) && keys.some((k) => byKey.get(k).personId === r.id)
  const shared = (r, keys) => r.places.filter((k) => keys.includes(k)).length
  // The one with more of their row on it goes first. With as much from each, it is
  // the one whose sign-in, else whose profile, comes first on it, so that it
  // never depends on the order the settings are read in.
  const first = (keys, ids) => [...keys.filter((k) => byKey.get(k).main), ...keys].map((k) => byKey.get(k).personId).find((id) => ids.includes(id))
  const ahead = (o, r, keys) => shared(o, keys) > shared(r, keys)
    || (shared(o, keys) === shared(r, keys) && first(keys, [o.id, r.id]) === o.id)
  const kept = new Map()
  // Who keeps a row's setting: someone it already belonged to, else the first
  // person on it, else a profile that becomes a person for it.
  const choose = () => wanted.map((keys) => {
    const people = keys.map((k) => byKey.get(k)).filter((p) => p.main && !holders.has(p.personId))
    const holder = kept.get(keys)?.id || people.find((p) => on.has(p.personId))?.personId || keeper(keys) || people[0]?.personId || null
    if (holder) holders.add(holder)
    return { keys, holderId: holder }
  })
  // As it goes when nobody is settled first.
  const other = choose()
  holders.clear()
  const waiting = shown.filter(() => settle)
  for (const r of waiting) {
    // A row with their own sign-in on it comes first, then any other. Of several, it
    // is the one with the most of their row on it. With as much on each, it is the one
    // that would be theirs anyway, so that what only receives there still does, else
    // the one with the first of their places, whichever way the rows are listed.
    const was = (keys) => other.some((x) => x.keys === keys && x.holderId === r.id)
    const at = (keys) => r.places.findIndex((k) => keys.includes(k))
    const byMost = (a, b) => shared(r, b) - shared(r, a) || was(b) - was(a) || at(a) - at(b)
    const free = (keys) => !kept.has(keys) || ahead(r, kept.get(keys), keys)
    // One with nothing of their row but a sign-in has to be theirs anyway, and
    // nobody else's now: they don't leave their own row for it.
    const own = wanted.filter((keys) => signedInOn(r, keys) && free(keys)
      && (shared(r, keys) || (was(keys) && !shown.some((o) => holds(o, keys)))))
    const row = own.sort(byMost)[0]
      || wanted.filter((keys) => holds(r, keys)).sort(byMost).find(free)
    if (!row) continue
    // Whoever had it until now looks for another one.
    if (kept.has(row)) waiting.push(kept.get(row))
    kept.set(row, r)
  }
  for (const r of kept.values()) holders.add(r.id)
  let plan = choose()
  // Settling them first can cost another row its holder. Without it is better
  // when that starts fewer rows afresh, makes fewer persons, or is the only way
  // for a row with no profile that could become one.
  const cost = (p) => p.reduce((sum, r) => sum + (on.has(r.holderId) ? 0 : r.holderId ? 1 : r.keys.some((k) => byKey.get(k).splits) ? 2 : Infinity), 0)
  if (cost(other) < cost(plan)) plan = other
  for (const row of plan) {
    if (row.holderId) continue
    const inside = row.keys.map((k) => byKey.get(k)).filter((x) => !x.main)
    const p = inside.find((x) => x.splits)
    if (!p && inside.length) throw fail(`${inside[0].name} is part of a merged sign-in, so it can't have a row of its own`)
    if (!p) throw fail(`${byKey.get(row.keys[0]).person.username} is one person here, so their sign-ins stay on one row`)
    const side = p.key.slice(p.key.indexOf('|') + 1)
    const id = await deps.ownPerson({ personId: p.personId, app: p.app, side, profileId: p.profileId || null })
    const newKey = `${id}|${side.startsWith('nuvio:') ? side : side.split(':')[0]}`
    row.keys = row.keys.map((k) => (k === p.key ? newKey : k))
    row.holderId = id
  }
  if (plan.some((r) => r.keys.some((k) => !byKey.has(k)))) {
    found = await placesFor(prisma, deps, accountId, { fresh: true })
    byKey = new Map(found.places.map((p) => [p.key, p]))
  }

  const offered = matchRows(found.places, plan.map((r) => r.keys))
  for (const [i, row] of plan.entries()) {
    const current = settings.find((s) => s.userId === row.holderId)
    const modes = new Map(parse(current?.members).map((m) => { const k = m.side.includes('|') ? m.side : `${row.holderId}|${m.side}`; return [found.sameAs[k] || k, m.mode] }))
    const members = []
    // Their own places, named without a prefix: on the row or left out.
    // (Their other Stremio profiles are only ever there in full.)
    const isOwn = (p) => p.personId === row.holderId && (p.app !== 'stremio' || p.main)
    for (const p of found.places.filter(isOwn)) {
      members.push({ side: p.key.slice(p.key.indexOf('|') + 1), mode: row.keys.includes(p.key) ? chosen(modes.get(p.key)) : 'off' })
    }
    for (const k of row.keys) {
      const p = byKey.get(k)
      if (p && !isOwn(p)) members.push({ side: k, mode: chosen(modes.get(k)), label: p.name })
    }
    // What would have gone on this row by name and isn't there was left out on
    // purpose: kept as that, so it isn't offered back.
    const before = [...modes].filter(([, m]) => m === 'off').map(([k]) => k)
    for (const k of new Set([...before, ...(offered[i] || [])])) {
      const p = byKey.get(k)
      if (p && !p.locked && !isOwn(p) && !row.keys.includes(k)) members.push({ side: k, mode: 'off', label: p.name })
    }
    const data = { accountId, enabled: true, members: JSON.stringify(members), ...(current?.enabled ? {} : { enabledAt: new Date(now), lastPassAt: null, lastError: null, missed: null }) }
    await prisma.watchSyncSetting.upsert({ where: { userId: row.holderId }, create: { userId: row.holderId, ...data }, update: data })
  }
  const off = settings.filter((s) => s.enabled && !plan.some((r) => r.holderId === s.userId)).map((s) => s.userId)
  if (off.length) await prisma.watchSyncSetting.updateMany({ where: { accountId, userId: { in: off } }, data: { enabled: false, missed: null } })
  if (plan.length) kis.passNow()
  return state(prisma, deps, accountId)
}

// "Only receives" set on a person's own page stays; anything else takes part fully.
const chosen = (mode) => (mode === 'receive' ? 'receive' : 'both')

module.exports = { state, saveRows, matchRows, placesFor, forget, forgetForTests: () => cache.clear() }
