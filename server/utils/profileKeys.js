// A household profile on AIOStreams or AIOMetadata (utils/jellyfinProfiles.js)
// named by the id its server has for that user, not by its name. A name
// changes when the profile is renamed there, and two profiles can trade
// names; the id stays the same through both.
//
//   "id:<user id>"            the profile, wherever a profile is named
//   "jellyfin:id:<user id>"   the same as a side (watchCopy/index.js), and
//                             what a history row keeps in profileKey
//
// A side made from a name is "jellyfin:<encodeURIComponent(name)>", and an
// encoded name has no colon of its own, so the two can't be taken for each
// other. Names are still read everywhere. Nothing that is stored is rewritten
// here except the key beside the name on a history row (keyHistory).
//
// Whatever looks a viewing's profile up goes by the key when the row has one
// (profileOf): Remove from Activity, a household user's daily limit, and
// Separate. A row without a key goes by the name it carries, as it always did.

const { SOURCE_MARKERS } = require('./profileLabels')

/** A server user id as it is compared and kept: no dashes, lower case. */
const plainId = (id) => String(id || '').replace(/-/g, '').toLowerCase()
const REF = /^id:([0-9a-z-]+)$/i
const HISTORY = ['movieWatchHistory', 'episodeWatchHistory', 'watchActivity']

/** "id:<user id>" for a server user. */
const refOf = (jellyfinUserId) => `id:${plainId(jellyfinUserId)}`

/** "jellyfin:id:<user id>": that user as a side. */
const sideOf = (jellyfinUserId) => `jellyfin:${refOf(jellyfinUserId)}`

/** The server user a reference names, or null when it is a name. */
function userIdOf(ref) {
  const m = REF.exec(String(ref || ''))
  return (m && plainId(m[1])) || null
}

/** The profile a history row's key names, as "id:<user id>"; null without one. */
function refFromKey(profileKey) {
  const key = String(profileKey || '')
  const id = key.startsWith('jellyfin:') ? userIdOf(key.slice('jellyfin:'.length)) : null
  return id ? `id:${id}` : null
}

/**
 * The profile a history row was recorded under, as it is handed on: a
 * household profile by its id when the row has a key, else the name the row
 * carries (a Nuvio or Stremio profile, a source, a household profile from
 * before keys), else null - the person's own.
 */
const profileOf = (row) => refFromKey(row?.profileKey) || row?.profileLabel || null

/**
 * What to call a profile of theirs in a message: a name as it is, an id as
 * the name that profile has now. Null when no profile of theirs has that id.
 */
async function nameOf(prisma, ownerUserId, ref) {
  const id = userIdOf(ref)
  if (!id) return ref || null
  const rows = await prisma.jellyfinProfile.findMany({ where: { ownerUserId }, select: { jellyfinUserId: true, name: true } }).catch(() => [])
  return rows.find((r) => plainId(r.jellyfinUserId) === id)?.name || (rows.some((r) => r.name === ref) ? ref : null)
}

// A record (the Trash, a merge's undo file) is read back by whichever version
// is running then, and one from before the key refuses a row that has one. So
// a record keeps its rows without it, and the keys beside them by row id.

/** Rows as a record keeps them; `keys` is filled with { <row id>: key }. */
function forRecord(rows, keys) {
  return (rows || []).map(({ profileKey, ...row }) => {
    if (profileKey) keys[row.id] = profileKey
    return row
  })
}

/** A record's row as it goes back in, with the key it had. */
const fromRecord = (row, keys) => (keys && keys[row.id] ? { ...row, profileKey: keys[row.id] } : row)

/**
 * Which profile each name stands for, person by person:
 * { people: Map personId -> { accountId, names: Map name -> key }, unsure }.
 * A person's viewing carries the name of a household profile of theirs, or of
 * the profile they were before they became a person of their own. A name can
 * fit more than one server user (a household can still hold the row of an
 * earlier configuration): the profile being read wins, then one that is
 * listed but not read, then the person's own - the order a name is looked up
 * in. A name that still fits more than one is left out (`unsure` counts them).
 * A name that is also how a viewing's source is written is never a profile's.
 */
function keysByName(rows) {
  const found = new Map() // person -> { accountId, names: Map name -> [Set, Set, Set] }
  const add = (personId, accountId, name, tier, key) => {
    if (!found.has(personId)) found.set(personId, { accountId, names: new Map() })
    const names = found.get(personId).names
    if (!names.has(name)) names.set(name, [new Set(), new Set(), new Set()])
    names.get(name)[tier].add(key)
  }
  for (const r of rows) {
    if (!r.name || !r.jellyfinUserId || !r.ownerUserId || SOURCE_MARKERS.includes(r.name)) continue
    const key = sideOf(r.jellyfinUserId)
    add(r.ownerUserId, r.accountId, r.name, r.token && !r.skip && !r.ownUserId ? 0 : 1, key)
    if (r.ownUserId) add(r.ownUserId, r.accountId, r.name, 2, key)
  }
  const people = new Map()
  let unsure = 0
  for (const [personId, { accountId, names }] of found) {
    const sure = new Map()
    for (const [name, tiers] of names) {
      const first = tiers.find((t) => t.size)
      if (first.size === 1) sure.set(name, [...first][0]); else unsure++
    }
    if (sure.size) people.set(personId, { accountId, names: sure })
  }
  return { people, unsure }
}

/**
 * Where a name alone doesn't say a row is a household profile's, because a
 * profile in another app can have that name too:
 *   - someone with a Nuvio sign-in, their own or one a merge gave them. Nuvio
 *     names every viewing after the Nuvio profile it was watched on
 *     (providers/nuvio.js), and those names aren't kept here to compare with.
 *   - a name a Stremio profile of the account has: a profile read beside its
 *     person names its viewing after itself (utils/stremioProfiles.js).
 * Returns { onNuvio: Set of person ids, stremioNames: Set of "<account>\n<name>" }.
 */
async function namedElsewhere(prisma, userIds, accountIds) {
  const [own, merged, stremio] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: userIds }, providerType: 'nuvio' }, select: { id: true } }),
    prisma.userProviderCredential.findMany({ where: { userId: { in: userIds }, providerType: 'nuvio' }, select: { userId: true } }),
    prisma.stremioProfile.findMany({ where: { accountId: { in: accountIds } }, select: { accountId: true, name: true, slot: true } }),
  ])
  return {
    onNuvio: new Set([...own.map((u) => u.id), ...merged.map((c) => c.userId)]),
    stremioNames: new Set(stremio.map((p) => `${p.accountId}\n${p.name || `Profile ${p.slot}`}`)),
  }
}

/**
 * Gives every viewing that carries a household profile's name that profile's
 * key, where it has none yet. Viewings recorded from now on get theirs as
 * they are written (providers/jellyfin.js); this is for the ones from before,
 * and for rows put back from a record older than the key. A name no profile
 * has any more is left as it is, and so is handled the way it always was.
 *
 * So is a row whose name could be a Nuvio or Stremio profile's
 * (namedElsewhere): a key on one of those would have it looked up, counted
 * and moved as the household profile's.
 *
 * Safe to run at every start, and again at any time: a row that has a key is
 * never touched. `userIds` limits it to those people. Returns { keyed,
 * unsure }: rows given a key, and names left because they could be more than
 * one profile's.
 */
async function keyHistory(prisma, { userIds = null } = {}) {
  if (!prisma.jellyfinProfile) return { keyed: 0, unsure: 0 }
  const rows = await prisma.jellyfinProfile.findMany({
    where: userIds ? { OR: [{ ownerUserId: { in: userIds } }, { ownUserId: { in: userIds } }] } : {},
    select: { accountId: true, ownerUserId: true, ownUserId: true, jellyfinUserId: true, name: true, token: true, skip: true },
  })
  const found = keysByName(rows)
  const ids = [...found.people.keys()].filter((id) => !userIds || userIds.includes(id))
  if (!ids.length) return { keyed: 0, unsure: found.unsure }
  const { onNuvio, stremioNames } = await namedElsewhere(prisma, ids, [...new Set(ids.map((id) => found.people.get(id).accountId))])
  let keyed = 0
  let unsure = found.unsure
  for (const userId of ids) {
    const { accountId, names } = found.people.get(userId)
    for (const [name, key] of names) {
      if (onNuvio.has(userId) || stremioNames.has(`${accountId}\n${name}`)) { unsure++; continue }
      for (const model of HISTORY) {
        const { count } = await prisma[model].updateMany({ where: { accountId, userId, profileLabel: name, profileKey: null }, data: { profileKey: key } })
        keyed += count
      }
    }
  }
  return { keyed, unsure }
}

module.exports = { plainId, refOf, sideOf, userIdOf, refFromKey, profileOf, nameOf, forRecord, fromRecord, keysByName, keyHistory }
