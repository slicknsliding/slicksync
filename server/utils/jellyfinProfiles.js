// AIOStreams and AIOMetadata household users, as profiles.
//
// An AIOStreams or AIOMetadata configuration is a Jellyfin-compatible server
// with a user for everyone in the household, all behind the one
// configuration password - much like a Nuvio account and its profiles. So a
// person added with their sign-in brings the rest of the household along as
// profiles: SlickSync signs each of them in while it has the password (it is
// never stored), keeps each one's token, and reads their viewing as this
// person's, labelled with the profile's name. A profile can then be
// separated into its own person, merged back, or left untracked - the same
// choices Nuvio profiles have.
//
// A real Jellyfin server has no such thing: its users are separate accounts
// with their own passwords, each added as their own person.

const fs = require('fs')
const path = require('path')
const jfAuth = require('../providers/jellyfinAuth')
const { migrateTable, runLongTransaction, runMembershipTransaction } = require('./userMerge')
const { moveProfileHistory } = require('./nuvioProfiles')
const profileKeys = require('./profileKeys')

const HOUSEHOLD_KINDS = new Set(['aiostreams', 'aiometadata'])

function hasHousehold(kind) {
  return HOUSEHOLD_KINDS.has(kind)
}

function isPlainAddress(serverUrl) {
  try { return /\/jellyfin$/i.test(new URL(serverUrl).pathname.replace(/\/+$/, '')) } catch { return false }
}

/**
 * The names a household user might sign in as, most likely first. On
 * AIOStreams' plain address the configuration is named in the user name:
 * its main user signs in as the configuration UUID (or alias) alone, everyone
 * else as "<uuid>/Sam". Which one is the main user is not marked anywhere, so
 * both are tried and the one that signs in as that very user is kept. On a
 * sign-in picker address, and on AIOMetadata, the plain name is enough. So is
 * it at a personal address (/jellyfin/p/<code>), which is not a plain address
 * and lists only that one person.
 */
function loginNamesFor(kind, serverUrl, account, user) {
  if (kind !== 'aiostreams' || !isPlainAddress(serverUrl)) return [user.name]
  if (!account) return []
  return [`${account}/${user.name}`, account]
}

/**
 * Saved sign-in names, as the owner's address takes them now. A name is saved
 * for the address it was found at (loginNamesFor), and an owner can since have
 * moved to another address of the same configuration - an alias gives way to
 * the plain address when they sign in there - so on the plain address a bare
 * "Sam" gains its configuration, and elsewhere "<uuid>/Sam" loses it.
 */
function namesAt(owner, saved) {
  if (owner?.jellyfinServerKind !== 'aiostreams') return saved
  if (!isPlainAddress(owner.jellyfinServerUrl)) {
    return [...new Set(saved.map((n) => (n.includes('/') ? n.slice(n.lastIndexOf('/') + 1) : n)))]
  }
  const account = owner.aioConfigId || saved.map((n) => (n.includes('/') ? accountOf(n) : null)).find(Boolean)
  if (!account) return saved
  return [...new Set(saved.map((n) => (n.includes('/') || n === account ? n : `${account}/${n}`)))]
}

/** The configuration part of what someone typed to sign in: "<uuid>" from "<uuid>/Sam". */
function accountOf(typedLogin) {
  const typed = String(typedLogin || '').trim()
  if (!typed) return null
  return typed.includes('/') ? typed.slice(0, typed.lastIndexOf('/')) : typed
}

/**
 * What to do with each sign-in made on the way: hand it to everyone holding
 * that server user (jellyfinConnect.rememberSignIn). Signing a household user
 * in retires the token they held for this device, and the name tried second
 * on AIOStreams is the main user's own, so every sign-in counts, not only
 * the one that is kept.
 */
function handToHolders(prisma, encrypt, serverUrl) {
  return (signed) => require('./jellyfinConnect').rememberSignIn(prisma, encrypt, { serverUrl }, signed)
}

/**
 * Sign one household user in, trying each possible name; the first that is
 * really them wins. `onSignIn(signed)` hears of every successful sign-in.
 */
async function signInAs(serverUrl, names, userId, secret, onSignIn) {
  let pinNeeded = false
  for (const name of names) {
    try {
      const signed = await jfAuth.authenticateByName(serverUrl, name, secret)
      if (typeof onSignIn === 'function') await Promise.resolve(onSignIn(signed)).catch(() => {})
      if (signed.userId === userId) return { token: signed.token, loginName: name }
    } catch (e) {
      if (e?.pinNeeded) pinNeeded = true
    }
  }
  return { token: null, loginName: null, pinNeeded }
}

/**
 * Sign in everyone else in the household, with the password just used when
 * there is one. Users that need a PIN, or that would not sign in, come back
 * without a token so the household card can offer to finish them.
 */
async function signInHousehold({ probe, login, password, typedLogin, onSignIn, skip = null }) {
  if (!hasHousehold(probe.kind)) return []
  let users = []
  try {
    users = await jfAuth.listServerUsers(probe.serverUrl, login.token)
  } catch (e) {
    console.warn('[JellyfinProfiles] Could not list the household:', e?.message)
    return []
  }
  const account = accountOf(typedLogin)
  const out = []
  for (const user of users.filter((u) => u.id !== login.userId && !(skip && skip.has(u.id)))) {
    const names = loginNamesFor(probe.kind, probe.serverUrl, account, user)
    // On AIOStreams, a user that can't sign in automatically is one with a PIN,
    // and isn't tried: wrong guesses count towards its lockout, and the
    // household card asks for the PIN instead. AIOMetadata marks every user
    // that way, PIN or not, so there the sign-in itself is the test.
    const pinHint = probe.kind === 'aiostreams' && user.needsPin === true
    const entry = { jellyfinUserId: user.id, name: user.name, loginName: names[0] || null, token: null, needsPin: pinHint }
    if (names.length && password != null && !entry.needsPin) {
      const signed = await signInAs(probe.serverUrl, names, user.id, password, onSignIn)
      if (signed.token) { entry.token = signed.token; entry.loginName = signed.loginName }
      else if (signed.pinNeeded) entry.needsPin = true
    }
    // Which name a PIN user answers to is only known once they sign in; the
    // household card tries the same names in the same order.
    if (!entry.token && names.length > 1) entry.loginName = names.join('\n')
    out.push(entry)
  }
  return out
}

/**
 * Rows that are not a real household profile. A person separated out of a
 * household signs in at the same configuration, so their own household check
 * listed everyone there again - the person they were separated from included -
 * and built a second household that mirrors the first, with the original owner
 * "Separated" in it. A row is such an echo when its owner was already someone
 * else's profile (separated) before the row existed. Older data has them; they
 * are ignored when reading, and tidied away by repairEchoedHouseholds.
 */
function echoRows(rows, memberRows) {
  const since = new Map()
  for (const m of memberRows) {
    const at = new Date(m.createdAt).getTime()
    if (!since.has(m.ownUserId) || at < since.get(m.ownUserId).at) since.set(m.ownUserId, { at, ownerUserId: m.ownerUserId })
  }
  return rows.filter((r) => {
    const s = since.get(r.ownerUserId)
    return s && s.at < new Date(r.createdAt).getTime()
  }).map((r) => ({ row: r, trueOwnerId: since.get(r.ownerUserId).ownerUserId }))
}

/** Whether a profile is that server user, however the two ids are written; someone without one on file may be. */
const isServerUser = (profile, jellyfinUserId) => !jellyfinUserId || profileKeys.plainId(jellyfinUserId) === profileKeys.plainId(profile.jellyfinUserId)

// What each merge's record says about household profiles. It never changes,
// and it holds a whole history, so it is read once.
const mergeRecords = new Map()
function mergeRecord(file) {
  if (file && !mergeRecords.has(file)) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'backup', 'merges', file), 'utf8'))
      mergeRecords.set(file, { listed: 'survivorServerUser' in r, survivorId: r.survivorId, separated: r.separatedProfileIds, left: r.leftProfileIds, signIns: r.movedCredentialIds, survivorWas: r.survivorServerUser })
    } catch { return null }
  }
  return mergeRecords.get(file) || null
}

/**
 * Of these separated profiles, the ones that make their person part of the
 * household they are from. That is every one of them, except those a merge
 * brought to someone who is another server user: their sign-in and their
 * household are their own, and the household's own person is no part of that
 * one for being listed there. `ownOnly` asks which of them their person is
 * by a sign-in instead: one of their own household counts, and none a merge
 * with a record brought alone does, whoever they are, as an undo takes it
 * away again; one an older merge brought alone is theirs only as that server
 * user by their own sign-in.
 */
async function membersOf(prisma, all, ownOnly) {
  const profiles = await withoutLeftLists(prisma, all)
  const separated = ownOnly ? profiles : await withoutTheirOwn(prisma, profiles)
  if (!separated.length) return separated
  const held = await prisma.jellyfinProfile.findMany({ where: { ownUserId: { in: separated.map((p) => p.ownerUserId) }, ownerUserId: { in: separated.map((p) => p.ownUserId) } } })
  const ids = [...new Set([...separated, ...held].map((p) => p.ownUserId))]
  const people = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, jellyfinUserId: true, jellyfinServerUrl: true, aioConfigId: true } })).map((u) => [u.id, u]))
  const mergedIn = await prisma.userProviderCredential?.findMany({ where: { userId: { in: ids }, origin: null } }) || []
  const apart = []
  for (const p of [...separated, ...held]) if (await onlyHeld(prisma, p, people.get(p.ownUserId), mergedIn.filter((c) => c.userId === p.ownUserId), ownOnly)) apart.push(p)
  // Someone whose household waits for the undo, merged into them, has that one: a list of that household made after it doesn't make them part of it.
  // It is of that household where the merge brought the profile on it, or where anyone on it, or whoever has it, is on the one that waits. Someone
  // who was on it as this server user before the merge is still part of it.
  const donors = ownOnly ? [] : mergedIn.map((c) => c.donorId).filter(Boolean)
  const back = donors.length ? (await prisma.user.findMany({ where: { id: { in: donors } }, select: { id: true } })).map((u) => u.id) : []
  const waiting = donors.length ? await prisma.jellyfinProfile.findMany({ where: { ownerUserId: { in: donors.filter((id) => !back.includes(id)) } }, select: { ownerUserId: true, jellyfinUserId: true, createdAt: true } }) : []
  const owners = waiting.length ? separated.map((p) => p.ownerUserId) : []
  const on = owners.length ? [...await prisma.jellyfinProfile.findMany({ where: { ownerUserId: { in: owners } }, select: { ownerUserId: true, jellyfinUserId: true } }),
    ...(await prisma.user.findMany({ where: { id: { in: owners } }, select: { id: true, jellyfinUserId: true } })).map((u) => ({ ...u, ownerUserId: u.id }))].filter((x) => x.jellyfinUserId) : []
  const byOwner = (rows) => { const m = new Map(); for (const r of rows) m.set(r.ownerUserId, m.get(r.ownerUserId) || []).get(r.ownerUserId).push(r); return m }
  const left = byOwner(waiting)
  const theirs = byOwner(on)
  const holds = (p) => left.size > 0 && mergedIn.some((c) => {
    const older = c.userId === p.ownUserId && c.donorId !== p.ownerUserId ? (left.get(c.donorId) || []).filter((q) => new Date(q.createdAt) < new Date(p.createdAt)) : []
    if (!older.length) return false
    const record = mergeRecord(c.mergeArchivePath)
    if (record?.separated?.includes(p.id)) return true
    if (record?.survivorWas && isServerUser({ jellyfinUserId: record.survivorWas }, people.get(p.ownUserId)?.jellyfinUserId)) return false
    return (theirs.get(p.ownerUserId) || []).some((x) => older.some((q) => isServerUser(q, x.jellyfinUserId)))
  })
  return separated.filter((p) => !apart.includes(p) && !holds(p) && (ownOnly || !apart.some((h) => h.ownUserId === p.ownerUserId && h.ownerUserId === p.ownUserId && new Date(h.createdAt) < new Date(p.createdAt))))
}

/**
 * These profiles without the ones on a household list that waits for an undo
 * (userMerge.rehomeLeftSignIns) and lists someone whose own household was
 * there first: nobody has that list, so it makes them part of nothing. A
 * household that doesn't have whoever left the list on it is another one, and
 * they stay part of the one they are listed in. Any sign-in that names them
 * says who they were; where none does, anyone on the list they left may be,
 * and a list with nobody but the main user on it is that household's of two.
 */
async function withoutLeftLists(prisma, profiles) {
  if (!profiles.length) return profiles
  const owners = [...new Set(profiles.map((p) => p.ownerUserId))]
  const here = new Set((await prisma.user.findMany({ where: { id: { in: owners } }, select: { id: true } })).map((u) => u.id))
  const left = profiles.filter((p) => !here.has(p.ownerUserId))
  if (!left.length) return profiles
  const own = await prisma.jellyfinProfile.findMany({ where: { ownerUserId: { in: left.map((p) => p.ownUserId) } }, select: { ownerUserId: true, jellyfinUserId: true, createdAt: true } })
  const gone = left.map((p) => p.ownerUserId)
  const were = (await prisma.userProviderCredential?.findMany({ where: { donorId: { in: gone } }, select: { donorId: true, jellyfinUserId: true } }) || []).filter((c) => c.jellyfinUserId)
  const unnamed = gone.filter((id) => !were.some((c) => c.donorId === id))
  const lists = unnamed.length ? await prisma.jellyfinProfile.findMany({ where: { ownerUserId: { in: unnamed } }, select: { ownerUserId: true, jellyfinUserId: true } }) : []
  const has = (q, id) => [...were.filter((c) => c.donorId === id), ...lists.filter((l) => l.ownerUserId === id)].some((c) => isServerUser(q, c.jellyfinUserId))
  const alone = left.filter((p) => lists.filter((l) => l.ownerUserId === p.ownerUserId).length === 1)
  const mains = (alone.length ? await prisma.user.findMany({ where: { id: { in: alone.map((p) => p.ownUserId) } }, select: { id: true, jellyfinUserId: true, jellyfinServerUrl: true, aioConfigId: true } }) : []).filter(isMainUser)
  const ofTwo = alone.filter((p) => mains.some((u) => u.id === p.ownUserId && isServerUser(p, u.jellyfinUserId)))
  return profiles.filter((p) => here.has(p.ownerUserId) || !own.some((q) => q.ownerUserId === p.ownUserId && (has(q, p.ownerUserId) || ofTwo.includes(p)) && new Date(q.createdAt) < new Date(p.createdAt)))
}

/**
 * These profiles without the ones that are part of their person's own
 * household: a merge brought the profile to the person the household is with,
 * and they are not that server user. Someone who holds the household their
 * own profile is from any other way had its main person merged into them, and
 * is part of it like anyone separated from it.
 */
async function withoutTheirOwn(prisma, profiles) {
  const theirs = profiles.filter((p) => p.ownUserId === p.ownerUserId)
  if (!theirs.length) return profiles
  const ids = [...new Set(theirs.map((p) => p.ownUserId))]
  const people = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, jellyfinUserId: true } })).map((u) => [u.id, u.jellyfinUserId]))
  const mergedIn = await prisma.userProviderCredential?.findMany({ where: { userId: { in: ids }, origin: null } }) || []
  const own = theirs.filter((p) => {
    const id = people.get(p.ownUserId)
    const merged = mergedIn.filter((c) => c.userId === p.ownUserId)
    // Without a server user of their own on file, a merge that brought the sign-in along makes them that server user.
    return id ? !isServerUser(p, id) && broughtBy(p, mergesOf(merged)) : broughtAlone(p, merged)
  })
  return profiles.filter((p) => !own.includes(p))
}

/** Each merged-in sign-in with its merge's record. An older record lists only the profiles that came with a server sign-in, so it counts as none; what it does list is in `any`, and the sign-ins it lists did come along. */
const mergesOf = (mergedIn) => mergedIn.map((c) => { const r = mergeRecord(c.mergeArchivePath); return { c, record: r?.listed ? r : null, any: r, signIns: r?.signIns || [] } })
/**
 * The merge that brought this profile to its person, if one did: its record
 * says which profiles it brought. Where two list it, the profile left them in
 * between: it is the one with the server sign-in, else the newer one. An
 * older record lists a profile too when a server sign-in came along; without
 * any list, it is the profile that whoever was merged in was, and of two such
 * merges the one that brought their own sign-in back. Where a record lists
 * the profile and an older merge could have brought it too, it was the older
 * one when that merge brought the server sign-in itself, or when its sign-in
 * came along in the listed merge: whoever was merged then had the profile
 * from the older one. `byList` asks for the merge whose record lists the
 * profile instead, whichever brought it, and of two for the one that brought
 * it without a server sign-in since the profile's row was last made. The
 * answer is the same whichever sign-in is read first.
 */
function broughtBy(p, merges, byList) {
  const was = ({ c }) => c.jellyfinUserId && isServerUser(p, c.jellyfinUserId)
  const lists = (r) => r?.survivorId === p.ownUserId && r.separated?.includes(p.id)
  const listing = merges.filter((m) => lists(m.record)).sort((x, y) => new Date(y.c.createdAt) - new Date(x.c.createdAt))
  const listed = listing.find((m) => m.c.providerType === 'jellyfin') || listing[0] || merges.find((m) => lists(m.any))
  // One from before the row was made again (an import) says nothing about who has it since.
  if (byList && listed) return listing.find((m) => m.c.providerType !== 'jellyfin' && new Date(m.c.createdAt) > new Date(p.createdAt)) || listed
  const older = merges.filter((m) => !m.record && was(m) && (!listed || m.c.providerType === 'jellyfin' || listed.signIns.includes(m.c.id)))
  // Of two older ones, the one that is their own sign-in back with them, as after an import that put them back.
  return older.find((m) => m.c.donorId === p.ownUserId) || older[0] || listed
}

/**
 * The merge that brought this profile to its person without a server sign-in
 * for it, if one did. A merge that brought a server sign-in along makes them
 * the server user whoever was merged in was, so that one brought nothing
 * alone. Merged on from someone who had the profile with a merge themselves,
 * it is the first of those merges that says: a server sign-in the one in
 * between has is their own. `byList` starts from the merge whose record
 * lists the profile.
 */
function broughtAlone(p, mergedIn, byList) {
  const merges = mergesOf(mergedIn)
  const merge = broughtBy(p, merges, byList)
  if (!merge) return null
  const chain = [merge]
  // Never more steps than there are merges: records that point round in a circle end too.
  for (let i = 1; i < merges.length; i++) {
    const earlier = merges.find((m) => m.record?.survivorId === chain.at(-1).c.donorId && m.record.separated.includes(p.id))
    if (!earlier) break
    chain.push(earlier)
  }
  // Back with someone it was merged away from, as an import can put a person back: it is theirs.
  if (chain.some((m) => m.c.donorId === p.ownUserId)) return null
  const first = chain.at(-1)
  // The merge's own list says what came along. An older merge's list can miss one: a server sign-in that may be this profile's came too.
  const came = (c) => c === first.c || first.signIns.includes(c.id) || (!first.record && isServerUser(p, c.jellyfinUserId))
  return mergedIn.some((c) => c.providerType === 'jellyfin' && came(c)) ? null : merge
}

/**
 * Whether a merge brought this profile to someone who is another server user.
 * Someone who signed in since the merge keeps a household of their own as the
 * main user of a configuration; as one of its other users, or as anyone that
 * household lists, they are part of the household like anyone separated from
 * it. Where the sign-in doesn't say, it is whether they had one before.
 */
async function onlyHeld(prisma, p, person, mergedIn, ownOnly) {
  const id = person?.jellyfinUserId
  const merge = broughtAlone(p, mergedIn)
  if (!merge) return false
  // The record that lists the profile, also where an older merge brought it first: who they were at the merge is in it.
  const listed = broughtBy(p, mergesOf(mergedIn), true).record
  // Where none does, someone who is that server user by their own sign-in has the profile by that.
  if (ownOnly) return !!listed || !id || !isServerUser(p, id)
  const signIns = mergedIn.filter((c) => c.providerType === 'jellyfin')
  // `id` is their own sign-in, or the one they had before another app. A
  // household can also be from a server sign-in merged in, so that counts too.
  if (isServerUser(p, id) && signIns.every((c) => isServerUser(p, c.jellyfinUserId))) return false
  const was = listed?.survivorWas
  // Nobody signed in since: the sign-in they have was there first.
  if (isServerUser({ jellyfinUserId: was }, id)) return true
  return (isMainUser(person) ?? !(merge.record && !was)) && !await lists(prisma, p.ownerUserId, id)
}

/**
 * Whether someone is the main user of the configuration they signed in to:
 * their id there is the configuration's own. Null when the sign-in doesn't
 * say which configuration it is (an alias, or Quick Connect).
 */
function isMainUser({ jellyfinUserId, jellyfinServerUrl, aioConfigId }) {
  const config = profileKeys.plainId(require('./aiometadataHousehold').configOf(jellyfinServerUrl)?.uuid || require('./aiostreamsConfig').configAccountFrom(jellyfinServerUrl, aioConfigId))
  return /^[0-9a-f]{32}$/.test(config) ? profileKeys.plainId(jellyfinUserId) === config : null
}

/** Whether that server user is one of this person's household, or this person. */
async function lists(prisma, ownerId, jellyfinUserId) {
  const users = [...await prisma.jellyfinProfile.findMany({ where: { ownerUserId: ownerId }, select: { jellyfinUserId: true } }), ...await prisma.user.findMany({ where: { id: ownerId }, select: { jellyfinUserId: true } })]
  return users.some((u) => isServerUser(u, jellyfinUserId))
}

/** The household profile this person is, by a sign-in of theirs: not one a merge brought alone. */
async function profileOfPerson(prisma, person) {
  const where = { ownUserId: person.id }
  const first = await prisma.jellyfinProfile.findFirst({ where })
  const merged = await prisma.userProviderCredential?.findFirst({ where: { userId: person.id, origin: null } })
  if (!first || (!merged && isServerUser(first, person.jellyfinUserId))) return first
  return (await membersOf(prisma, await prisma.jellyfinProfile.findMany({ where }), true))[0] || null
}

/**
 * Of these profiles, the ids of those a merge with a record brought alone to
 * someone who isn't that server user. An export leaves their person out, as
 * it has no record of the merge that an undo or Merge back could go by, and
 * the household's fresh sign-in isn't theirs. A record that lists the profile
 * is enough where an older merge brought it first, or brought that server
 * user's sign-in: the profile is still someone else's.
 */
async function broughtByMerge(prisma, profiles) {
  const ids = [...new Set(profiles.map((p) => p.ownUserId).filter(Boolean))]
  if (!ids.length) return new Set()
  const people = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, jellyfinUserId: true } })).map((u) => [u.id, u]))
  const mergedIn = await prisma.userProviderCredential?.findMany({ where: { userId: { in: ids }, origin: null } }) || []
  return new Set(profiles.filter((p) => {
    const id = people.get(p.ownUserId)?.jellyfinUserId
    const theirs = mergedIn.filter((c) => c.userId === p.ownUserId)
    return !(id && isServerUser(p, id)) && broughtBy(p, mergesOf(theirs), true)?.record && (broughtAlone(p, theirs) || broughtAlone(p, theirs, true))
  }).map((p) => p.id))
}

async function memberRowsOf(prisma, ownerIds) {
  if (!ownerIds.length) return []
  return membersOf(prisma, await prisma.jellyfinProfile.findMany({ where: { ownUserId: { in: ownerIds } }, select: { id: true, ownUserId: true, ownerUserId: true, jellyfinUserId: true, createdAt: true } }))
}

/** The rows that really belong to these owners' households. */
async function withoutEchoes(prisma, rows) {
  const owners = [...new Set(rows.map((r) => r.ownerUserId))]
  const echoes = new Set(echoRows(rows, await memberRowsOf(prisma, owners)).map((e) => e.row.id))
  return echoes.size ? rows.filter((r) => !echoes.has(r.id)) : rows
}

/** True when this person is a separated profile of someone else's household. */
async function isSeparatedMember(prisma, userId) {
  const mine = await membersOf(prisma, await prisma.jellyfinProfile.findMany({ where: { ownUserId: userId } }))
  if (!mine.length) return false
  return (await withoutEchoes(prisma, mine)).length > 0
}

/**
 * Tidy the echoes of separated people's households. Only a row that repeats
 * what the real household already has is removed: the person it names, or a
 * server user the real owner's household lists too. Idempotent; returns how
 * many went.
 */
async function repairEchoedHouseholds(prisma, accountId) {
  const members = await membersOf(prisma, await prisma.jellyfinProfile.findMany({ where: { accountId, ownUserId: { not: null } } }))
  if (!members.length) return 0
  const echoes = echoRows(await prisma.jellyfinProfile.findMany({ where: { accountId, ownerUserId: { in: [...new Set(members.map((m) => m.ownUserId))] } } }), members)
  if (!echoes.length) return 0
  const trueRows = await prisma.jellyfinProfile.findMany({ where: { accountId, ownerUserId: { in: [...new Set(echoes.map((e) => e.trueOwnerId))] } }, select: { ownerUserId: true, jellyfinUserId: true } })
  const have = new Set(trueRows.map((t) => `${t.ownerUserId}:${t.jellyfinUserId}`))
  const repeats = (e) => have.has(`${e.trueOwnerId}:${e.row.jellyfinUserId}`)
  // What a merge handed on is a household by itself: a list its holder got by signing in says nothing about it.
  const mergedIn = await prisma.userProviderCredential?.findMany({ where: { userId: { in: echoes.map((e) => e.row.ownerUserId) }, origin: null } }) || []
  const list = ({ row }) => [row.ownerUserId, ...mergedIn.filter((c) => mergeRecord(c.mergeArchivePath)?.left?.includes(row.id)).map((c) => c.id)].join()
  const again = new Set(echoes.filter(repeats).map(list))
  // A profile a merge brought alone names whoever it was merged into, and isn't them. On a list that repeats nobody of theirs it waits for the undo.
  const brought = await broughtByMerge(prisma, echoes.map((e) => e.row))
  const redundant = echoes.filter((e) => repeats(e) || (e.row.ownUserId === e.trueOwnerId && (!brought.has(e.row.id) || again.has(list(e))))).map((e) => e.row.id)
  if (!redundant.length) return 0
  const { count } = await prisma.jellyfinProfile.deleteMany({ where: { id: { in: redundant } } })
  return count
}

// Where someone kept in a merge signed in since, on that merge's record: the
// undo leaves them the household they set up there, wherever they are by then.
async function noteSignIn(prisma, owner) {
  if (!owner.jellyfinUserId) return
  const mergedIn = await prisma.userProviderCredential?.findMany({ where: { userId: owner.id, origin: null, NOT: { mergeArchivePath: null } }, select: { mergeArchivePath: true } }) || []
  for (const { mergeArchivePath } of mergedIn) {
    const file = path.join(process.cwd(), 'data', 'backup', 'merges', mergeArchivePath)
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'))
      const same = (s) => profileKeys.plainId(s.jellyfinUserId) === profileKeys.plainId(owner.jellyfinUserId)
      if (record.survivorId !== owner.id || (record.survivorSignIns || []).some(same) || same({ jellyfinUserId: record.survivorServerUser })) continue
      record.survivorSignIns = [...record.survivorSignIns || [], { jellyfinUserId: owner.jellyfinUserId, jellyfinServerUrl: owner.jellyfinServerUrl, aioConfigId: owner.aioConfigId }]
      // Never half a record: the undo needs all of it.
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2))
      fs.renameSync(`${file}.tmp`, file)
    } catch { /* the undo goes by where they are then */ }
  }
}

/**
 * Keep the household on the person. A profile someone already separated into
 * their own person stays theirs, and an untracked one stays untracked; only
 * the sign-in is refreshed.
 */
async function saveHousehold(prisma, encrypt, owner, household) {
  const accountId = owner.accountId || 'default'
  await noteSignIn(prisma, owner)
  await takeNames(prisma, accountId, owner, household)
  for (const p of household) {
    const token = p.token ? encrypt(p.token, { appAccountId: accountId }) : null
    const existing = await prisma.jellyfinProfile.findUnique({
      where: { ownerUserId_jellyfinUserId: { ownerUserId: owner.id, jellyfinUserId: p.jellyfinUserId } },
    })
    if (existing) {
      await prisma.jellyfinProfile.update({
        where: { id: existing.id },
        data: { loginName: p.loginName || existing.loginName, needsPin: p.token ? false : p.needsPin, ...(token ? { token } : {}) },
      })
      // A separated profile's person reads with its own sign-in; keep it fresh
      // too. Someone signed in as another server user keeps theirs.
      if (existing.ownUserId && token) {
        const person = await prisma.user.findUnique({ where: { id: existing.ownUserId }, select: { jellyfinUserId: true } })
        if (isServerUser(existing, person?.jellyfinUserId) && !(await broughtByMerge(prisma, [existing])).size) await prisma.user.updateMany({ where: { id: existing.ownUserId, providerType: 'jellyfin' }, data: { jellyfinToken: token, providerConnectionError: null, providerConnectionErrorAt: null } })
      }
    } else {
      // Someone already here as their own person (added on their own before)
      // is that person, not a profile.
      const own = await prisma.user.findFirst({
        where: { accountId, providerType: 'jellyfin', jellyfinUserId: p.jellyfinUserId, ...require('./jellyfinConnect').serverMatch({ serverUrl: owner.jellyfinServerUrl }) },
        select: { id: true },
      })
      await prisma.jellyfinProfile.create({
        data: { accountId, ownerUserId: owner.id, jellyfinUserId: p.jellyfinUserId, name: p.name, loginName: p.loginName || null, token, needsPin: p.token ? false : p.needsPin, ownUserId: own?.id || null },
      })
    }
  }
}

// The names the server has now, for the profiles already kept. Keep in step's
// places go by a profile's name, so two profiles of one person never share
// one: a rename onto a name another profile still holds here (one this save
// doesn't list, or a user gone from the server) waits until that name is
// free. The names and the places that go by them change together (two that
// traded names each keep their own place), or not at all.
async function takeNames(prisma, accountId, owner, household) {
  const rows = await prisma.jellyfinProfile.findMany({ where: { ownerUserId: owner.id }, select: { id: true, jellyfinUserId: true, name: true } })
  const names = new Map(household.map((p) => [p.jellyfinUserId, p.name]))
  const after = (r) => names.get(r.jellyfinUserId) || r.name
  for (let held; (held = rows.find((r) => after(r) !== r.name && rows.some((o) => o !== r && after(o) === after(r))));) names.set(held.jellyfinUserId, held.name)
  const renamed = rows.filter((r) => after(r) !== r.name).map((r) => ({ id: r.id, from: r.name, to: after(r) }))
  if (!renamed.length) return
  try {
    await runLongTransaction(prisma, async (tx) => {
      for (const r of renamed) await tx.jellyfinProfile.update({ where: { id: r.id }, data: { name: r.to } })
      await require('./watchCopy/keepInStep').renameProfiles(tx, accountId, owner.id, new Map(renamed.map((r) => [r.from, r.to])))
    })
  } catch (e) {
    console.warn('[JellyfinProfiles] Profile names kept as they were:', e?.message)
  }
  require('./watchCopy/inStep').forget(accountId)
}

/**
 * Household users added since: someone added on AIOStreams' or AIOMetadata's
 * own page (a protected AIOStreams only takes them there) shows up here by
 * itself. Only users not known yet are signed in, so nobody's sign-in is
 * disturbed. Returns how many were found.
 */
/**
 * The configuration's main user, as the first profile on the household card:
 * the name the server has for them (cached a while), and their limits are
 * the person's own.
 */
const mainNames = new Map()
async function describeMain(decrypt, owner) {
  if (!owner || owner.providerType !== 'jellyfin' || !hasHousehold(owner.jellyfinServerKind)) return null
  const hit = mainNames.get(owner.id)
  let name = hit && Date.now() - hit.at < 20 * 1000 ? hit.name : null
  if (!name && owner.jellyfinToken) {
    try {
      const me = await jfAuth.currentUser(owner.jellyfinServerUrl, decrypt(owner.jellyfinToken, { appAccountId: owner.accountId || 'default' }), { timeoutMs: 8000 })
      name = me.userName || null
    } catch { /* the stored name will do */ }
    if (name) mainNames.set(owner.id, { at: Date.now(), name })
  }
  // An AIOStreams main user signs in with the configuration UUID; never show that.
  const stored = owner.jellyfinUserName && !/^[0-9a-f-]{32,36}$/i.test(owner.jellyfinUserName) ? owner.jellyfinUserName : null
  return { name: name || stored || owner.username, avatarUrl: owner.avatarUrl || null, limitId: owner.id }
}

const lastLook = new Map()
async function refreshHousehold(prisma, decrypt, encrypt, owner, { minIntervalMs = 0 } = {}) {
  if (!owner || owner.providerType !== 'jellyfin' || !hasHousehold(owner.jellyfinServerKind) || !owner.jellyfinToken) return 0
  // A separated person belongs to the household they came from; they do not start another.
  if (await isSeparatedMember(prisma, owner.id)) return 0
  const at = lastLook.get(owner.id) || 0
  if (minIntervalMs && Date.now() - at < minIntervalMs) return 0
  lastLook.set(owner.id, Date.now())
  const seal = { appAccountId: owner.accountId || 'default' }
  const known = await prisma.jellyfinProfile.findMany({ where: { ownerUserId: owner.id }, select: { jellyfinUserId: true } })
  const found = await signInHousehold({
    probe: { serverUrl: owner.jellyfinServerUrl, kind: owner.jellyfinServerKind },
    login: { token: decrypt(owner.jellyfinToken, seal), userId: owner.jellyfinUserId },
    password: owner.aioConfigPassword ? decrypt(owner.aioConfigPassword, seal) : null,
    typedLogin: owner.aioConfigId || null,
    onSignIn: handToHolders(prisma, encrypt, owner.jellyfinServerUrl),
    skip: new Set(known.map((k) => k.jellyfinUserId)),
  })
  if (found.length) await saveHousehold(prisma, encrypt, owner, found)
  return found.length
}

let refreshTimer = null
let refreshing = false
function scheduleHouseholdRefresh(prisma, decrypt, encrypt) {
  if (refreshTimer) clearInterval(refreshTimer)
  const run = async () => {
    if (refreshing) return
    refreshing = true
    try {
      const owners = await prisma.user.findMany({
        where: { providerType: 'jellyfin', isActive: true, jellyfinToken: { not: null }, jellyfinServerKind: { in: [...HOUSEHOLD_KINDS] } },
      })
      for (const accountId of new Set(owners.map((o) => o.accountId || 'default'))) {
        try {
          const n = await repairEchoedHouseholds(prisma, accountId)
          if (n) console.log(`[JellyfinProfiles] tidied ${n} repeated household row(s)`)
        } catch (e) { console.warn('[JellyfinProfiles] household tidy failed:', e?.message) }
      }
      for (const o of owners) {
        try {
          mainNames.delete(o.id)
          const n = await refreshHousehold(prisma, decrypt, encrypt, o)
          if (n) console.log(`[JellyfinProfiles] ${n} new profile(s) for ${o.username}`)
        } catch (e) { console.warn(`[JellyfinProfiles] household check for ${o.username} failed:`, e?.message) }
      }
    } catch (e) { console.warn('[JellyfinProfiles] household check failed:', e?.message) } finally { refreshing = false }
  }
  // Every minute: someone added on the server's own page, or a renamed main
  // user, shows up here. One small read of the server's user list per person -
  // nobody is signed in again unless they're new.
  setTimeout(run, 20 * 1000)
  refreshTimer = setInterval(run, 60 * 1000)
}

/**
 * Someone is being deleted: the household they brought (and the sign-ins it
 * holds) goes with them, and a profile that had been separated into them stops
 * being tracked rather than quietly counting for its old owner again.
 */
async function forgetPersonHousehold(prisma, userId) {
  try {
    await prisma.jellyfinProfile.deleteMany({ where: { ownerUserId: userId } })
    await prisma.jellyfinProfile.updateMany({ where: { ownUserId: userId }, data: { ownUserId: null, skip: true } })
  } catch (e) {
    console.warn('[JellyfinProfiles] Could not clear the household of a deleted person:', e?.message)
  }
}

/** A profile whose sign-in stopped working waits for a fresh one on the household card. */
async function forgetProfileSignIn(prisma, profileId) {
  await prisma.jellyfinProfile.update({ where: { id: profileId }, data: { token: null } }).catch(() => {})
}

/** The profiles this person reads, with decrypted sign-ins, for the provider. */
async function trackedProfiles(prisma, decrypt, userId) {
  const rows = await withoutEchoes(prisma, await prisma.jellyfinProfile.findMany({
    where: { ownerUserId: userId, skip: false, ownUserId: null, token: { not: null } },
  }))
  const out = []
  for (const r of rows) {
    try {
      out.push({ id: r.id, jellyfinUserId: r.jellyfinUserId, name: r.name, token: decrypt(r.token, { appAccountId: r.accountId }) })
    } catch { /* a token from a rotated key; the person page offers a fresh sign-in */ }
  }
  return out
}

/**
 * The household as the person page shows it. With `decrypt`, each household
 * user of an AIOStreams also carries `ownRows` when "Their own rows" can apply
 * to them (utils/aioProfileVariants.js).
 */
async function describeHousehold(prisma, userId, { decrypt } = {}) {
  const rows = await withoutEchoes(prisma, await prisma.jellyfinProfile.findMany({ where: { ownerUserId: userId }, orderBy: { name: 'asc' } }))
  const people = await prisma.user.findMany({
    where: { id: { in: rows.map((r) => r.ownUserId).filter(Boolean) } },
    select: { id: true, username: true },
  })
  const byId = new Map(people.map((p) => [p.id, p]))
  let ownRows = {}
  if (decrypt && rows.length) {
    const owner = await prisma.user.findFirst({
      where: { id: userId },
      select: { id: true, username: true, accountId: true, providerType: true, jellyfinServerKind: true, jellyfinServerUrl: true, aioConfigId: true, aioConfigPassword: true },
    })
    // Never holds the card up: what isn't known within 2.5 s shows next time
    // (the checks carry on and are remembered).
    ownRows = await Promise.race([
      require('./aioProfileVariants').describeOwnRows(prisma, decrypt, owner, rows),
      new Promise((resolve) => setTimeout(() => resolve({}), 2500).unref?.()),
    ])
  }
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.ownUserId && byId.has(r.ownUserId) ? 'own' : r.skip ? 'untracked' : !r.token ? (r.needsPin ? 'needs-pin' : 'needs-sign-in') : 'tracked',
    person: r.ownUserId && byId.has(r.ownUserId) ? { id: r.ownUserId, username: byId.get(r.ownUserId).username } : null,
    avatarUrl: r.avatarUrl || null,
    // Whose limits its Limits pill opens: its own person's, or its own as a
    // household user merged into this one (screenSubjects.js).
    limitId: r.ownUserId && byId.has(r.ownUserId) ? r.ownUserId : require('./screenSubjects').householdSubject(r.id),
    ...(ownRows[r.id] ? { ownRows: ownRows[r.id] } : {}),
  }))
}

/** Track a profile again, or stop. */
async function setTracked(prisma, profile, tracked) {
  await prisma.jellyfinProfile.update({ where: { id: profile.id }, data: { skip: !tracked } })
}

/** Finish a profile that needs a PIN, or a password after a Quick Connect add. */
async function signInProfile(prisma, encrypt, { profile, owner, password, pin }) {
  const names = namesAt(owner, String(profile.loginName || profile.name).split('\n').filter(Boolean))
  const secret = pin ? `${password || ''}/${pin}` : (password || '')
  const signed = await signInAs(owner.jellyfinServerUrl, names, profile.jellyfinUserId, secret, handToHolders(prisma, encrypt, owner.jellyfinServerUrl))
  if (!signed.token) {
    throw Object.assign(new Error(signed.pinNeeded ? 'That PIN did not work' : 'Wrong password'), { status: 400 })
  }
  await prisma.jellyfinProfile.update({
    where: { id: profile.id },
    data: { token: encrypt(signed.token, { appAccountId: owner.accountId || 'default' }), loginName: signed.loginName, needsPin: false },
  })
}

/**
 * Someone signed in on their own with a household user's account: on each of
 * `ownerIds` that lists that user, the profile is this person from now on.
 */
async function claimForPerson(prisma, person, ownerIds, jellyfinUserId) {
  const where = { ownerUserId: { in: ownerIds }, jellyfinUserId, ownUserId: null }
  const claimed = await prisma.jellyfinProfile.findMany({ where, select: { ownerUserId: true, name: true } })
  await prisma.jellyfinProfile.updateMany({ where, data: { ownUserId: person.id } })
  // Whoever was kept in step with the profile is kept in step with the person.
  if (claimed.length) {
    await require('./watchCopy/keepInStep').profileBecamePerson(prisma, person.accountId || 'default', claimed.map((r) => ({ ownerId: r.ownerUserId, name: r.name })), person.id)
      .catch((e) => console.warn('[JellyfinProfiles] Keep in step did not follow the profile:', e?.message))
    require('./watchCopy/inStep').forget(person.accountId || 'default')
  }
}

/**
 * Separate a profile into its own person: they get the profile's sign-in, the
 * owner's groups, and everything watched on that profile so far.
 */
async function separateProfile(prisma, { profile, owner }) {
  if (profile.ownUserId) throw Object.assign(new Error('That profile is already its own person'), { status: 400 })
  if (!profile.token) throw Object.assign(new Error('Sign this profile in first'), { status: 400 })
  const accountId = owner.accountId || 'default'
  let username = profile.name
  for (let attempt = 1; await prisma.user.findFirst({ where: { accountId, username } }); attempt++) {
    if (attempt > 100) throw Object.assign(new Error('Pick a different name first'), { status: 409 })
    username = `${profile.name}${attempt}`
  }
  let created
  let moved = { movies: 0, episodes: 0, activity: 0 }
  await runMembershipTransaction(prisma, accountId, async (tx) => {
    created = await tx.user.create({
      data: {
        accountId,
        username,
        email: jfAuth.identityEmail(owner.jellyfinServerUrl, profile.jellyfinUserId),
        providerType: 'jellyfin',
        jellyfinServerUrl: owner.jellyfinServerUrl,
        jellyfinServerId: owner.jellyfinServerId,
        jellyfinServerKind: owner.jellyfinServerKind,
        jellyfinUserId: profile.jellyfinUserId,
        jellyfinUserName: profile.name,
        jellyfinToken: profile.token,
        isActive: true,
        colorIndex: ((owner.colorIndex || 0) + 1) % 10,
      },
    })
    moved = await moveProfileHistory(tx, { accountId, fromUserId: owner.id, toUserId: created.id, profileLabel: profile.name, profileKey: profileKeys.sideOf(profile.jellyfinUserId) })
    // The new person joins the owner's group.
    const ownerGroup = await tx.group.findFirst({ where: { accountId, userIds: { contains: owner.id } }, select: { id: true } })
    if (ownerGroup) await require('./helpers/database').moveIntoGroup(tx, accountId, created.id, ownerGroup.id)
    await tx.jellyfinProfile.update({ where: { id: profile.id }, data: { ownUserId: created.id, skip: false } })
    // Whoever was kept in step with the profile is kept in step with the person.
    await require('./watchCopy/keepInStep').profileBecamePerson(tx, accountId, [{ ownerId: owner.id, name: profile.name }], created.id)
  })
  return { person: { id: created.id, username }, moved }
}

/**
 * Merge a separated profile's person back into the person whose household it
 * is: everything they recorded moves across, labelled with the profile so a
 * later Separate takes it with them again, and the person leaves the Users
 * list. Their sign-in goes back to the profile. Refused while a merge of two
 * people is part of that person: that merge is undone first.
 */
async function mergeProfileBack(prisma, { profile, owner }) {
  const accountId = owner.accountId || 'default'
  let person = null
  await runMembershipTransaction(prisma, accountId, async (tx) => {
    // Whose the profile is, read in here: a merge of two people, or its undo,
    // changes that, and neither can run while this does.
    const linked = await tx.jellyfinProfile.findFirst({ where: { id: profile.id }, select: { ownUserId: true } })
    person = linked?.ownUserId ? await tx.user.findFirst({ where: { id: linked.ownUserId, accountId } }) : null
    if (!person) throw Object.assign(new Error('That profile has no person of its own'), { status: 400 })
    // Someone who holds a merged-in sign-in is more than this profile:
    // deleting them would take the other person's sign-in and viewing too.
    if (await tx.userProviderCredential.findFirst({ where: { userId: person.id, origin: null }, select: { id: true } })) {
      const itsOwnSignIn = person.providerType === 'jellyfin' && profileKeys.sideOf(person.jellyfinUserId) === profileKeys.sideOf(profile.jellyfinUserId)
      const sameName = profile.name.toLowerCase() === person.username.toLowerCase()
      throw Object.assign(new Error(itsOwnSignIn || sameName
        ? `${person.username} has another sign-in merged in. Undo that merge first.`
        : `${profile.name} is merged with ${person.username}. Undo that merge first.`), { status: 400 })
    }
    // Label first, so the profile can take its viewing with it again later:
    // its name, and its id on the server beside it (utils/profileKeys.js).
    const label = { profileLabel: profile.name, profileKey: profileKeys.sideOf(profile.jellyfinUserId) }
    await tx.watchActivity.updateMany({ where: { userId: person.id, profileLabel: null }, data: label })
    await tx.movieWatchHistory.updateMany({ where: { userId: person.id, profileLabel: null }, data: label })
    await tx.episodeWatchHistory.updateMany({ where: { userId: person.id, profileLabel: null }, data: label })
    await tx.watchActivity.updateMany({ where: { userId: person.id }, data: { userId: owner.id } })
    // migrateTable records what it moved for an undo; a merge back is undone by separating again.
    const archive = { donorRows: {}, overwrittenSurvivorRows: {} }
    await migrateTable(tx, 'movieWatchHistory', owner.id, person.id, 'watchedAt', (row) => ({ userId: owner.id, accountId: row.accountId, itemId: row.itemId }), { archive })
    await migrateTable(tx, 'episodeWatchHistory', owner.id, person.id, 'watchedAt', (row) => ({ userId: owner.id, accountId: row.accountId, videoId: row.videoId }), { archive })
    // Progress baselines are per sign-in, and the profile keeps its own
    // through the owner's read from now on; the person's are not needed.
    await tx.watchSnapshot.deleteMany({ where: { userId: person.id } })
    await tx.watchSession.deleteMany({ where: { userId: person.id } })
    await tx.dismissedContinueWatching.deleteMany({ where: { userId: person.id } })
    // "Already finished" marks go with the history they sit beside.
    if (tx.watchedMark) await migrateTable(tx, 'watchedMark', owner.id, person.id, 'at', (row) => ({ userId: owner.id, accountId: row.accountId, videoId: row.videoId }), { archive })
    await require('./helpers/database').dropFromAllGroups(tx, accountId, person.id)
    await require('./watchCopy/keepInStep').rehome(tx, accountId, person.id, owner.id, (side) => (side === 'jellyfin' ? `jellyfin:${encodeURIComponent(profile.name)}` : side))
    // Someone signed in as another server user by now has no sign-in for it:
    // the profile's own, kept fresh by its household, stays.
    // Another list may name them for it too: it is a profile there again as well.
    await tx.jellyfinProfile.updateMany({
      where: { ownUserId: person.id, jellyfinUserId: profile.jellyfinUserId },
      data: { ownUserId: null, skip: false, ...(person.jellyfinToken && isServerUser(profile, person.jellyfinUserId) ? { token: person.jellyfinToken, needsPin: false } : {}) },
    })
    await tx.user.delete({ where: { id: person.id } })
  })
  try { require('./jellyfinLive').forgetUser(person.id) } catch {}
  return { mergedInto: owner.id, removed: { id: person.id, username: person.username } }
}

module.exports = { describeMain,
  echoRows,
  isSeparatedMember,
  profileOfPerson,
  broughtByMerge,
  repairEchoedHouseholds, refreshHousehold, scheduleHouseholdRefresh,
  forgetPersonHousehold,
  forgetProfileSignIn,
  hasHousehold,
  loginNamesFor,
  signInAs,
  handToHolders,
  signInHousehold,
  saveHousehold,
  claimForPerson,
  trackedProfiles,
  describeHousehold,
  setTracked,
  signInProfile,
  separateProfile,
  mergeProfileBack,
}
