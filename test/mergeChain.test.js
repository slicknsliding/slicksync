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
    if ('contains' in v) return String(row[k] || '').includes(v.contains)
  }
  return (row[k] ?? null) === (v ?? null)
})
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row })
function table(rows = []) {
  const uniq = (where) => (where.id ? { id: where.id } : Object.values(where)[0])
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
