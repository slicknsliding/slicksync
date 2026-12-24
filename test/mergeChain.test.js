// A person who already holds a merged-in sign-in, merged into another person,
// brings it along. Before Dec 16 2026 only the donor's own login moved: a
// Stremio+Nuvio person merged into their Jellyfin/AIOMetadata person lost the
// Stremio sign-in, and Keep in step showed only Nuvio and AIOMetadata.
// (A real-SQLite run of the same flow is how this was found and checked; the
// small in-memory database here keeps it in CI.)
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const userMerge = require('../server/utils/userMerge')
const keepInStep = require('../server/utils/watchCopy/keepInStep')

let seq = 0
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return v.some((w) => matches(row, w))
  if (k === 'AND') return v.every((w) => matches(row, w))
  if (k === 'NOT') return !matches(row, v)
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('in' in v) return v.in.includes(row[k])
    if ('not' in v) return (row[k] ?? null) !== v.not
    if ('gte' in v) return new Date(row[k]) >= new Date(v.gte)
    if ('contains' in v) return String(row[k] || '').includes(v.contains)
  }
  return (row[k] ?? null) === (v ?? null)
})
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row })
function table(rows = []) {
  // By id, by a compound key ({ a_b: { a, b } }) or by one unique column ({ userId }).
  const uniq = (where) => { const v = Object.values(where)[0]; return where.id ? { id: where.id } : v && typeof v === 'object' ? v : where }
  return {
    rows,
    findMany: async ({ where, select, orderBy } = {}) => {
      const out = rows.filter((r) => matches(r, where))
      if (orderBy?.createdAt) out.sort((a, b) => (orderBy.createdAt === 'desc' ? -1 : 1) * (a.createdAt - b.createdAt))
      return out.map((r) => pick(r, select))
    },
    findFirst: async (q = {}) => (await table(rows).findMany(q))[0] || null,
    findUnique: async ({ where, select }) => { const r = rows.find((x) => matches(x, uniq(where))); return r ? pick(r, select) : null },
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }) => { const r = { id: `r${++seq}`, createdAt: new Date(Date.now() + seq), ...data }; rows.push(r); return r },
    update: async ({ where, data }) => { const r = rows.find((x) => matches(x, uniq(where))); if (!r) throw new Error('not found'); Object.assign(r, data); return r },
    upsert: async ({ where, create, update }) => { const r = rows.find((x) => matches(x, uniq(where))); if (r) return Object.assign(r, update); rows.push({ id: `r${++seq}`, ...create }); return rows.at(-1) },
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length } },
    delete: async ({ where }) => { const i = rows.findIndex((x) => matches(x, uniq(where))); if (i < 0) throw new Error('not found'); return rows.splice(i, 1)[0] },
    deleteMany: async ({ where }) => { const keep = rows.filter((r) => !matches(r, where)); const n = rows.length - keep.length; rows.splice(0, rows.length, ...keep); return { count: n } },
  }
}

function household() {
  const prisma = {}
  for (const t of ['user', 'userProviderCredential', 'jellyfinProfile', 'watchActivity', 'movieWatchHistory', 'episodeWatchHistory', 'watchSnapshot', 'watchSession', 'watchedMark', 'dismissedContinueWatching', 'group', 'watchSyncSetting', 'watchSyncMove']) prisma[t] = table()
  prisma.$transaction = async (fn) => fn(prisma)
  const person = (id, data) => prisma.user.rows.push({ id, username: id, accountId: 'default', createdAt: new Date(), ...data })
  person('u-stremio', { providerType: 'stremio', stremioAuthKey: 'enc:s' })
  person('u-nuvio', { providerType: 'nuvio', nuvioRefreshToken: 'enc:n', nuvioUserId: 'nuv-1' })
  person('u-aiom', { providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinUserId: 'jf-main', jellyfinUserName: 'M7s', jellyfinToken: 'enc:j' })
  prisma.jellyfinProfile.rows.push({ id: 'p-test', accountId: 'default', ownerUserId: 'u-aiom', jellyfinUserId: 'jf-test', name: 'Test', token: 'enc:t', skip: false, ownUserId: null })
  for (const id of ['u-stremio', 'u-nuvio', 'u-aiom']) prisma.movieWatchHistory.rows.push({ id: `m-${id}`, accountId: 'default', userId: id, itemId: `tt-${id}`, watchedAt: new Date() })
  prisma.group.rows.push({ id: 'g1', accountId: 'default', name: 'Family', userIds: JSON.stringify(['u-stremio', 'u-nuvio', 'u-aiom']) })
  return { prisma, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'slick-mergechain-')) }
}

const deps = {
  decrypt: (t) => t,
  createProvider: (row) => (row.providerType === 'nuvio' ? { getProfiles: async () => [{ profile_index: 1, name: 'M7s' }, { profile_index: 2, name: 'Kids' }] } : {}),
}
const signIns = (prisma, userId) => prisma.userProviderCredential.rows.filter((c) => c.userId === userId).map((c) => c.providerType).sort()
const places = async (prisma, userId) => (await keepInStep.describe(prisma, deps, 'default', userId)).places.map((p) => `${p.name}${p.profile && p.profile !== p.name ? ` · ${p.profile}` : ''}`)
const ALL_THREE = ['Stremio', 'Nuvio · M7s', 'Nuvio · Kids', 'AIOMetadata · M7s', 'AIOMetadata · Test']

test('a merged Stremio+Nuvio person merged into their AIOMetadata person keeps all three sign-ins', async () => {
  const { prisma, dataDir } = household()
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio', 'default', { dataDir })
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  assert.deepEqual(signIns(prisma, 'u-aiom'), ['nuvio', 'stremio'])
  assert.deepEqual(await places(prisma, 'u-aiom'), ALL_THREE)

  // Undo takes the newest merge apart, and the Stremio sign-in goes back with its person.
  assert.equal((await userMerge.getUndoInfo(prisma, 'u-aiom', 'default', { dataDir })).providerType, 'nuvio')
  await userMerge.undoMerge(prisma, 'u-aiom', 'default', { dataDir })
  assert.deepEqual(signIns(prisma, 'u-aiom'), [])
  assert.deepEqual(signIns(prisma, 'u-nuvio'), ['stremio'])
  assert.deepEqual(await places(prisma, 'u-aiom'), ['AIOMetadata · M7s', 'AIOMetadata · Test'])
})

test('merged the other way round, the AIOMetadata household comes along and goes back on Undo', async () => {
  const { prisma, dataDir } = household()
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio', 'default', { dataDir })
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-aiom', 'default', { dataDir })
  assert.deepEqual(await places(prisma, 'u-nuvio'), ALL_THREE)
  await userMerge.undoMerge(prisma, 'u-nuvio', 'default', { dataDir })
  assert.deepEqual(signIns(prisma, 'u-nuvio'), ['stremio'])
  assert.equal(prisma.jellyfinProfile.rows[0].ownerUserId, 'u-aiom')
})

test('a second sign-in for the same app is refused instead of lost', async () => {
  const { prisma, dataDir } = household()
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio', 'default', { dataDir })
  prisma.user.rows.push({ id: 'u-stremio2', username: 'two', accountId: 'default', providerType: 'jellyfin', jellyfinServerKind: 'aiostreams' })
  prisma.userProviderCredential.rows.push({ id: 'c-other', userId: 'u-stremio2', providerType: 'stremio', origin: null, createdAt: new Date() })
  await assert.rejects(userMerge.getMergePreview(prisma, 'u-nuvio', 'u-stremio2', 'default'), /Both people already have a Stremio sign-in/)
  await assert.rejects(userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio2', 'default', { dataDir }), /Both people already have a Stremio sign-in/)
})

test('a sign-in an older merge left behind goes back on the person, and Undo still returns it', async () => {
  const { prisma, dataDir } = household()
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio', 'default', { dataDir })
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  // What the old code left: the Stremio sign-in on the deleted Nuvio person,
  // and an archive that doesn't list it.
  prisma.userProviderCredential.rows.find((c) => c.providerType === 'stremio').userId = 'u-nuvio'
  const file = path.join(dataDir, 'backup', 'merges', prisma.userProviderCredential.rows.find((c) => c.providerType === 'nuvio').mergeArchivePath)
  const archive = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete archive.movedCredentialIds
  fs.writeFileSync(file, JSON.stringify(archive))
  assert.deepEqual(await places(prisma, 'u-aiom'), ALL_THREE.slice(1))

  assert.equal(await userMerge.rehomeLeftSignIns(prisma), 1)
  assert.deepEqual(await places(prisma, 'u-aiom'), ALL_THREE)
  assert.equal(await userMerge.rehomeLeftSignIns(prisma), 0)
  await userMerge.undoMerge(prisma, 'u-aiom', 'default', { dataDir })
  assert.deepEqual(signIns(prisma, 'u-nuvio'), ['stremio'])
})

test('the repair leaves alone a sign-in of someone deleted rather than merged', async () => {
  const { prisma } = household()
  prisma.userProviderCredential.rows.push({ id: 'c-gone', userId: 'u-deleted', providerType: 'stremio', origin: null, donorId: 'x', createdAt: new Date() })
  assert.equal(await userMerge.rehomeLeftSignIns(prisma), 0)
  assert.equal(prisma.userProviderCredential.rows[0].userId, 'u-deleted')
})

// Keep in step comes along with whoever is merged in (keepInStep.rehome). The
// one who stays had nothing on, so their own sign-in was on nobody's row: it
// is left out of the row that arrives, instead of joining it unasked.
const keptOn = (userId, members) => ({ id: `kis-${userId}`, accountId: 'default', userId, enabled: true, members: JSON.stringify(members), enabledAt: new Date(), lastPassAt: null })
const saved = (prisma, userId) => JSON.parse(prisma.watchSyncSetting.rows.find((s) => s.userId === userId).members).map((m) => `${m.side} ${m.mode}`)
const shown = async (prisma, userId) => (await keepInStep.describe(prisma, deps, 'default', userId)).places.map((p) => `${p.name}${p.profile && p.profile !== p.name ? ` · ${p.profile}` : ''}: ${p.mode}`)

test('a row that comes with a merged person leaves the survivor’s own sign-in out', async () => {
  const { prisma, dataDir } = household()
  // The Nuvio person is kept in step with the Stremio person.
  prisma.watchSyncSetting.rows.push(keptOn('u-nuvio', [{ side: 'nuvio:1', mode: 'both' }, { side: 'u-stremio|stremio', mode: 'both', label: 'u-stremio' }]))
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  assert.deepEqual(saved(prisma, 'u-aiom'), ['nuvio:1 both', 'u-stremio|stremio both', 'jellyfin off'])
  assert.deepEqual(await shown(prisma, 'u-aiom'), ['Nuvio · M7s: both', 'Nuvio · Kids: off', 'AIOMetadata · M7s: off', 'AIOMetadata · Test: off', 'Stremio · u-stremio: both'])
})

test('a row switched on with nothing chosen keeps the sign-ins that came with it, and only those', async () => {
  const { prisma, dataDir } = household()
  await userMerge.mergeUsers(prisma, 'u-nuvio', 'u-stremio', 'default', { dataDir })
  // Switched on from their card: Stremio and Nuvio, each as it comes.
  prisma.watchSyncSetting.rows.push(keptOn('u-nuvio', []))
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  assert.deepEqual(saved(prisma, 'u-aiom'), ['jellyfin off'])
  assert.deepEqual(await shown(prisma, 'u-aiom'), ['Stremio: both', 'Nuvio · M7s: both', 'Nuvio · Kids: off', 'AIOMetadata · M7s: off', 'AIOMetadata · Test: off'])
})

test('a Nuvio profile’s person merged into the main profile’s person: the main profile stays out of their row', async () => {
  const { prisma, dataDir } = household()
  for (const t of ['nuvioProfileRoute', 'profileMerge', 'watchStateCursor', 'watchStateEvent']) prisma[t] = table()
  prisma.user.rows.push({ id: 'u-kids', username: 'Kids', accountId: 'default', createdAt: new Date(), providerType: 'nuvio', nuvioRefreshToken: 'enc:n', nuvioUserId: 'nuv-1', nuvioProfileId: 2 })
  prisma.watchSyncSetting.rows.push(keptOn('u-kids', [{ side: 'nuvio:2', mode: 'both' }, { side: 'u-aiom|jellyfin:Test', mode: 'both', label: 'Test' }]))
  await require('../server/utils/nuvioProfiles').mergeProfilePerson(prisma, { accountId: 'default', survivorId: 'u-nuvio', donorId: 'u-kids', profileName: 'Kids', dataDir })
  assert.equal(prisma.user.rows.some((u) => u.id === 'u-kids'), false)
  assert.deepEqual(saved(prisma, 'u-nuvio'), ['nuvio:2 both', 'u-aiom|jellyfin:Test both', 'nuvio:1 off'])
  assert.deepEqual(await shown(prisma, 'u-nuvio'), ['Nuvio · M7s: off', 'Nuvio · Kids: both', 'AIOMetadata · Test: both'])
})

test('a Stremio profile’s person merged into the main profile’s person: the profile stays on their row, by its name', async () => {
  const { prisma, dataDir } = household()
  for (const t of ['nuvioProfileRoute', 'profileMerge', 'watchStateCursor', 'watchStateEvent', 'stremioProfile']) prisma[t] = table()
  Object.assign(prisma.user.rows.find((u) => u.id === 'u-stremio'), { stremioAccountId: 'sa' })
  prisma.stremioProfile.rows.push({ id: 'sp2', accountId: 'default', stremioAccountId: 'sa', profileId: 'sb', slot: 2, name: 'Kids', authKey: 'enc:k' })
  prisma.user.rows.push({ id: 'u-kids', username: 'Kids', accountId: 'default', createdAt: new Date(), providerType: 'stremio', stremioAuthKey: 'enc:k', stremioAccountId: 'sa', stremioProfileId: 'sb', nuvioProfileId: 2 })
  prisma.watchSyncSetting.rows.push(keptOn('u-kids', [{ side: 'stremio', mode: 'both' }, { side: 'u-aiom|jellyfin:Test', mode: 'both', label: 'Test' }]))
  // Someone else's row names the profile's person too.
  prisma.watchSyncSetting.rows.push(keptOn('u-nuvio', [{ side: 'nuvio:1', mode: 'both' }, { side: 'u-kids|stremio', mode: 'receive', label: 'Kids' }]))
  await require('../server/utils/nuvioProfiles').mergeProfilePerson(prisma, { accountId: 'default', survivorId: 'u-stremio', donorId: 'u-kids', profileName: 'Kids', dataDir })
  assert.equal(prisma.user.rows.some((u) => u.id === 'u-kids'), false)
  // Named in full: a second Stremio profile is listed no other way.
  assert.deepEqual(saved(prisma, 'u-stremio'), ['u-stremio|stremio:2 both', 'u-aiom|jellyfin:Test both', 'stremio off'])
  assert.deepEqual(await shown(prisma, 'u-stremio'), ['Stremio: off', 'Stremio · Kids: both', 'AIOMetadata · Test: both'])
  assert.deepEqual(saved(prisma, 'u-nuvio'), ['nuvio:1 both', 'u-stremio|stremio:2 receive'])
  assert.deepEqual(await shown(prisma, 'u-nuvio'), ['Nuvio · M7s: both', 'Nuvio · Kids: off', 'Stremio · Kids: receive'])
})

// A household profile that was separated, and whose person then became part of
// a merge of two people: Merge back would delete that whole person, so it is
// refused until the merge is undone.
const jellyfinProfiles = require('../server/utils/jellyfinProfiles')

function separatedKid({ personName = 'Kid', links = false } = {}) {
  const { prisma, dataDir } = household()
  prisma.user.rows.push({ id: 'u-kid', username: personName, accountId: 'default', createdAt: new Date(1e12), providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinUserId: 'jf-kid', jellyfinUserName: 'Kid', jellyfinToken: 'enc:kid' })
  prisma.jellyfinProfile.rows.push({ id: 'p-kid', accountId: 'default', ownerUserId: 'u-aiom', jellyfinUserId: 'jf-kid', name: 'Kid', token: 'enc:kid', needsPin: false, skip: false, ownUserId: 'u-kid' })
  prisma.movieWatchHistory.rows.length = 0
  const at = (day) => new Date(Date.UTC(2026, 11, day))
  for (const [userId, day] of [['u-kid', 5], ['u-aiom', 3], ['u-stremio', 7]]) {
    // One title they all watched, and one only this person did.
    for (const title of ['shared', userId]) {
      const row = { accountId: 'default', userId, profileLabel: null, profileKey: null }
      prisma.movieWatchHistory.rows.push({ id: `mv-${title}-${userId}`, ...row, itemId: `tt-${title}`, watchedAt: at(day) })
      prisma.episodeWatchHistory.rows.push({ id: `ep-${title}-${userId}`, ...row, videoId: `tt-${title}:1:1`, watchedAt: at(day) })
      prisma.watchActivity.rows.push({ id: `wa-${title}-${userId}`, ...row, itemId: `tt-${title}` })
      prisma.watchedMark.rows.push({ id: `wm-${title}-${userId}`, accountId: 'default', userId, videoId: `tt-${title}:1:1`, at: at(day) })
    }
    prisma.watchSnapshot.rows.push({ id: `ws-${userId}`, accountId: 'default', userId, itemId: 'tt-shared', date: at(day) })
  }
  const family = prisma.group.rows[0]
  family.userIds = JSON.stringify([...JSON.parse(family.userIds), 'u-kid'])
  if (links) prisma.watchSyncSetting.rows.push(keptOn('u-kid', [{ side: 'jellyfin', mode: 'both' }, { side: 'u-nuvio|nuvio:1', mode: 'both', label: 'u-nuvio' }]))
  const mergeBack = () => jellyfinProfiles.mergeProfileBack(prisma, {
    profile: { ...prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid') },
    owner: { ...prisma.user.rows.find((u) => u.id === 'u-aiom') },
  })
  return { prisma, dataDir, mergeBack }
}
// Every table, whatever order its rows are in.
const everything = (prisma) => Object.fromEntries(Object.entries(prisma).filter(([, t]) => t.rows)
  .map(([name, t]) => [name, structuredClone(t.rows).sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))]))
// The same without when each row was made, which differs from one household to the next.
const comparable = (prisma) => JSON.parse(JSON.stringify(everything(prisma), (k, v) => (k === 'createdAt' ? undefined : v)))
async function refuses(prisma, mergeBack, message) {
  const before = everything(prisma)
  await assert.rejects(mergeBack(), (e) => { assert.equal(e.message, message); assert.equal(e.status, 400); return true })
  assert.deepEqual(everything(prisma), before)
}

test('a profile whose person was merged into someone else is not merged back, and nothing changes', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid({ links: true })
  await userMerge.mergeUsers(prisma, 'u-stremio', 'u-kid', 'default', { dataDir })
  assert.equal(prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').ownUserId, 'u-stremio')
  await refuses(prisma, mergeBack, 'Kid is merged with u-stremio. Undo that merge first.')
})

test('a profile whose person has another sign-in merged in is not merged back, and nothing changes', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid({ personName: 'Kiddo', links: true })
  await userMerge.mergeUsers(prisma, 'u-kid', 'u-stremio', 'default', { dataDir })
  await refuses(prisma, mergeBack, 'Kiddo has another sign-in merged in. Undo that merge first.')
})

test('a profile merged into someone of the same name is not said to be merged with itself', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid({ personName: 'Kid1' })
  prisma.user.rows.find((u) => u.id === 'u-stremio').username = 'KID'
  await userMerge.mergeUsers(prisma, 'u-stremio', 'u-kid', 'default', { dataDir })
  await refuses(prisma, mergeBack, 'KID has another sign-in merged in. Undo that merge first.')
})

test('a sign-in made for a server on the Addons page does not stop a merge back', async () => {
  const { prisma, mergeBack } = separatedKid()
  prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'u-kid', providerType: 'stremio', origin: 'jellyfin-server:1', createdAt: new Date() })
  assert.deepEqual(await mergeBack(), { mergedInto: 'u-aiom', removed: { id: 'u-kid', username: 'Kid' } })
  assert.equal(prisma.user.rows.some((u) => u.id === 'u-kid'), false)
})

test('a person of just the profile merges back: history labeled and moved, sign-in back on the profile', async () => {
  const { prisma, mergeBack } = separatedKid({ links: true })
  assert.deepEqual(await mergeBack(), { mergedInto: 'u-aiom', removed: { id: 'u-kid', username: 'Kid' } })
  assert.deepEqual(prisma.user.rows.map((u) => u.id), ['u-stremio', 'u-nuvio', 'u-aiom'])
  const profile = prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid')
  assert.deepEqual([profile.ownUserId, profile.token, profile.skip], [null, 'enc:kid', false])
  // The title both watched is the profile's now: it watched it last.
  const moved = prisma.movieWatchHistory.rows.filter((r) => r.userId === 'u-aiom' && r.profileLabel)
  assert.deepEqual(moved.map((r) => [r.itemId, r.profileLabel, r.profileKey]), [['tt-shared', 'Kid', 'jellyfin:id:jfkid'], ['tt-u-kid', 'Kid', 'jellyfin:id:jfkid']])
  assert.equal(prisma.movieWatchHistory.rows.filter((r) => r.userId === 'u-aiom' && r.itemId === 'tt-shared').length, 1)
  assert.deepEqual(JSON.parse(prisma.group.rows[0].userIds), ['u-stremio', 'u-nuvio', 'u-aiom'])
  assert.deepEqual(saved(prisma, 'u-aiom'), ['jellyfin:Kid both', 'u-nuvio|nuvio:1 both', 'jellyfin off'])
})

for (const [how, survivor, donor] of [['into someone else', 'u-stremio', 'u-kid'], ['with someone merged into them', 'u-kid', 'u-stremio']]) {
  test(`after Undo merge (${how}), the profile merges back as if there had been no merge`, async () => {
    const never = separatedKid()
    const undone = separatedKid()
    await userMerge.mergeUsers(undone.prisma, survivor, donor, 'default', { dataDir: undone.dataDir })
    await assert.rejects(undone.mergeBack(), /Undo that merge first\.$/)
    await userMerge.undoMerge(undone.prisma, survivor, 'default', { dataDir: undone.dataDir })
    assert.deepEqual(await undone.mergeBack(), await never.mergeBack())
    const sorted = (prisma) => { const all = comparable(prisma); for (const g of all.group) g.userIds = JSON.stringify(JSON.parse(g.userIds).sort()); return all }
    assert.deepEqual(sorted(undone.prisma), sorted(never.prisma))
  })
}

test('someone else in the household being merged does not stop a merge back', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid()
  await userMerge.mergeUsers(prisma, 'u-stremio', 'u-nuvio', 'default', { dataDir })
  assert.equal((await mergeBack()).removed.id, 'u-kid')
})

// Which of the two sentences: whether the person is still the profile's own
// sign-in, by the app they use and their id on the server, however it is written.
for (const [who, now, message] of [
  ['the same id written another way', { jellyfinUserId: 'JFKID' }, 'Kiddo has another sign-in merged in. Undo that merge first.'],
  ['another user of the server', { jellyfinUserId: 'jf-other' }, 'Kid is merged with Kiddo. Undo that merge first.'],
  // Connecting Nuvio leaves the old server id on the person.
  ['reconnected to Nuvio', { providerType: 'nuvio' }, 'Kid is merged with Kiddo. Undo that merge first.'],
]) {
  test(`a refused merge back names the merge the right way: ${who}`, async () => {
    const { prisma, dataDir, mergeBack } = separatedKid({ personName: 'Kiddo' })
    await userMerge.mergeUsers(prisma, 'u-kid', 'u-stremio', 'default', { dataDir })
    Object.assign(prisma.user.rows.find((u) => u.id === 'u-kid'), now)
    await refuses(prisma, mergeBack, message)
  })
}

test('a profile with no person of its own is still refused with its own sentence', async () => {
  const { prisma, mergeBack } = separatedKid()
  prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').ownUserId = null
  await refuses(prisma, mergeBack, 'That profile has no person of its own')
})

// Merge back asked for while another change holds the household's turn: it
// has to go by what that change left, not by what it saw when asked.
async function askedDuring(prisma, mergeBack, change) {
  const real = prisma.$transaction
  let back
  prisma.$transaction = async (fn) => {
    prisma.$transaction = real
    back = mergeBack().catch((e) => e)
    // Let it get as far as it can before the change goes on.
    await new Promise((resolve) => setImmediate(resolve))
    return real(fn)
  }
  await change()
  return back
}

test('Merge back asked for while the two people are being merged is refused', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid()
  const back = await askedDuring(prisma, mergeBack, () => userMerge.mergeUsers(prisma, 'u-stremio', 'u-kid', 'default', { dataDir }))
  assert.equal(back.message, 'Kid is merged with u-stremio. Undo that merge first.')
  assert.ok(prisma.user.rows.some((u) => u.id === 'u-stremio'))
})

test('Merge back asked for while Undo merge is running takes only the profile’s own person', async () => {
  const { prisma, dataDir, mergeBack } = separatedKid()
  await userMerge.mergeUsers(prisma, 'u-stremio', 'u-kid', 'default', { dataDir })
  const back = await askedDuring(prisma, mergeBack, () => userMerge.undoMerge(prisma, 'u-stremio', 'default', { dataDir }))
  assert.ok(prisma.user.rows.some((u) => u.id === 'u-stremio'), 'the other person was deleted')
  assert.equal(back.removed?.id, 'u-kid', String(back))
})

// A household profile's key on a viewing (utils/profileKeys.js) goes wherever
// the row goes. These keys are ones no listed profile has, so nothing can
// give one back by name after it was dropped.
const viewed = (id, userId, data) => ({ id, accountId: 'default', userId, profileLabel: 'Sam', ...data })
const onDay = (day) => new Date(`2026-01-0${day}T12:00:00Z`)

// Both people hold the same two titles: the newer row wins each time, so one
// row of each person is deleted by the merge and made again by the undo.
function clash(prisma, survivor, donor) {
  const rows = [
    viewed('s-a', survivor, { itemId: 'tt-a', watchedAt: onDay(1), profileKey: 'jellyfin:id:a1' }),
    viewed('d-a', donor, { itemId: 'tt-a', watchedAt: onDay(2), profileKey: 'jellyfin:id:a2' }),
    viewed('s-b', survivor, { itemId: 'tt-b', watchedAt: onDay(2), profileKey: 'jellyfin:id:b1' }),
    viewed('d-b', donor, { itemId: 'tt-b', watchedAt: onDay(1), profileKey: 'jellyfin:id:b2' }),
  ]
  prisma.movieWatchHistory.rows.push(...rows.map((r) => ({ ...r })))
  return rows.map((r) => [r.id, r.userId, r.profileKey]).sort()
}
const keyed = (prisma) => prisma.movieWatchHistory.rows.filter((r) => /^[sd]-/.test(r.id)).map((r) => [r.id, r.userId, r.profileKey]).sort()

test('a merge of two people and its undo leave every viewing with its profile key', async () => {
  const { prisma, dataDir } = household()
  const before = clash(prisma, 'u-aiom', 'u-nuvio')
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  assert.deepEqual(keyed(prisma).map(([id, , key]) => [id, key]), [['d-a', 'jellyfin:id:a2'], ['s-b', 'jellyfin:id:b1']])
  await userMerge.undoMerge(prisma, 'u-aiom', 'default', { dataDir })
  assert.deepEqual(keyed(prisma), before)
})

test('undoing a merge keys a viewing from before keys to the profile with its name', async () => {
  const { prisma, dataDir } = household()
  prisma.stremioProfile = table()
  prisma.movieWatchHistory.rows.push(viewed('old', 'u-aiom', { itemId: 'tt-old', watchedAt: onDay(1), profileLabel: 'Test' }))
  await userMerge.mergeUsers(prisma, 'u-aiom', 'u-nuvio', 'default', { dataDir })
  await userMerge.undoMerge(prisma, 'u-aiom', 'default', { dataDir })
  assert.equal(prisma.movieWatchHistory.rows.find((r) => r.id === 'old').profileKey, 'jellyfin:id:jftest')
})

test('a Nuvio profile’s person merged and separated again leaves every viewing with its profile key', async () => {
  const { prisma, dataDir } = household()
  for (const t of ['nuvioProfileRoute', 'profileMerge', 'watchStateCursor', 'watchStateEvent']) prisma[t] = table()
  prisma.user.rows.push({ id: 'u-kids', username: 'Kids', accountId: 'default', createdAt: new Date(), providerType: 'nuvio', nuvioRefreshToken: 'enc:n', nuvioUserId: 'nuv-1', nuvioProfileId: 2 })
  const before = clash(prisma, 'u-nuvio', 'u-kids')
  const nuvio = require('../server/utils/nuvioProfiles')
  await nuvio.mergeProfilePerson(prisma, { accountId: 'default', survivorId: 'u-nuvio', donorId: 'u-kids', profileName: 'Kids', dataDir })
  await nuvio.unmergeProfilePerson(prisma, { accountId: 'default', mergeId: prisma.profileMerge.rows[0].id, dataDir })
  assert.deepEqual(keyed(prisma), before)
})

test('a household profile made its own person and merged back keeps its key on every viewing', async () => {
  const { prisma } = household()
  const profiles = require('../server/utils/jellyfinProfiles')
  const owner = prisma.user.rows.find((u) => u.id === 'u-aiom')
  owner.jellyfinServerUrl = 'http://server.test'
  const profile = prisma.jellyfinProfile.rows[0]
  const key = 'jellyfin:id:jftest'
  // Recorded under the name the profile had before, and another profile's
  // viewing under the name it has now.
  prisma.movieWatchHistory.rows.push(
    viewed('renamed', 'u-aiom', { itemId: 'tt-1', watchedAt: onDay(1), profileLabel: 'Kim', profileKey: key }),
    viewed('other', 'u-aiom', { itemId: 'tt-2', watchedAt: onDay(1), profileLabel: 'Test', profileKey: 'jellyfin:id:cc' }),
    viewed('named', 'u-aiom', { itemId: 'tt-3', watchedAt: onDay(1), profileLabel: 'Test' }),
  )
  // Watch time from before it carried a name: it moves with its title.
  prisma.watchActivity.rows.push({ id: 'w-old', accountId: 'default', userId: 'u-aiom', itemType: 'movie', itemId: 'tt-3', profileLabel: null })

  const { person } = await profiles.separateProfile(prisma, { profile, owner })
  const movie = (id) => prisma.movieWatchHistory.rows.find((r) => r.id === id)
  assert.equal(movie('renamed').userId, person.id)
  assert.equal(movie('other').userId, 'u-aiom')
  const old = prisma.watchActivity.rows.find((r) => r.id === 'w-old')
  assert.deepEqual([old.userId, old.profileLabel, old.profileKey], [person.id, 'Test', key])

  // What the person watches on their own carries no profile until merged back.
  prisma.movieWatchHistory.rows.push({ id: 'own-m', accountId: 'default', userId: person.id, itemId: 'tt-4', watchedAt: onDay(2), profileLabel: null })
  prisma.episodeWatchHistory.rows.push({ id: 'own-e', accountId: 'default', userId: person.id, videoId: 'tt-5:1:1', watchedAt: onDay(2), profileLabel: null })
  prisma.watchActivity.rows.push({ id: 'own-w', accountId: 'default', userId: person.id, itemId: 'tt-4', profileLabel: null })
  await profiles.mergeProfileBack(prisma, { profile, owner })
  for (const [name, id] of [['movieWatchHistory', 'own-m'], ['episodeWatchHistory', 'own-e'], ['watchActivity', 'own-w']]) {
    const r = prisma[name].rows.find((x) => x.id === id)
    assert.deepEqual([r.userId, r.profileLabel, r.profileKey], ['u-aiom', 'Test', key], name)
  }
})
