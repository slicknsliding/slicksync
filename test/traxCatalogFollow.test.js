const test = require('node:test')
const assert = require('node:assert/strict')

const follow = require('../server/utils/traxCatalogFollow')
const { traxPathVersion } = require('../server/routes/traxAddon')

// A small account: settings kept as a string, people with SlickTrax, catalogs.
function world({ sync = {}, users = [], lists = [] } = {}) {
  let cfg = { ...sync }
  const prisma = {
    appAccount: {
      findUnique: async () => ({ sync: JSON.stringify(cfg) }),
      update: async ({ data }) => { cfg = typeof data.sync === 'string' ? JSON.parse(data.sync) : data.sync },
    },
    user: {
      findMany: async ({ where }) => users.filter((u) => u.traxAddonEnabled === where.traxAddonEnabled && u.isActive === where.isActive && where.providerType.in.includes(u.providerType)),
    },
    customList: { findMany: async () => lists.map((l) => ({ ...l, itemsJson: '[]' })) },
  }
  return { prisma, users, lists, get cfg() { return cfg } }
}

const maya = { id: 'maya', accountId: 'acc', traxAddonEnabled: true, isActive: true, providerType: 'stremio', traxRowsJson: null }
const noah = { id: 'noah', accountId: 'acc', traxAddonEnabled: true, isActive: true, providerType: 'nuvio', traxRowsJson: null }

test('the address only carries the catalogs for someone who follows them', async () => {
  const w = world({ users: [maya, noah], lists: [{ id: 'l1', name: 'Kids' }] })
  await follow.setFollowing(w.prisma, 'acc', 'maya', true)
  const plain = traxPathVersion(noah)
  assert.equal(await follow.addressVersion(w.prisma, noah), plain)
  const before = await follow.addressVersion(w.prisma, maya)
  assert.match(before, /c[0-9a-f]{6}$/)
  // Add, rename, remove: each one is a new address for Maya, never for Noah.
  w.lists.push({ id: 'l2', name: 'Christmas movies' })
  const added = await follow.addressVersion(w.prisma, maya)
  assert.notEqual(added, before)
  w.lists[1].name = 'Holiday movies'
  const renamed = await follow.addressVersion(w.prisma, maya)
  assert.notEqual(renamed, added)
  w.lists.pop()
  assert.equal(await follow.addressVersion(w.prisma, maya), before)
  assert.equal(await follow.addressVersion(w.prisma, noah), plain)
  // Off again: back to the plain address.
  await follow.setFollowing(w.prisma, 'acc', 'maya', false)
  assert.equal(await follow.addressVersion(w.prisma, maya), traxPathVersion(maya))
  assert.equal(w.cfg.traxFollowCatalogs.maya, undefined)
})

test('the rows choice and the catalogs both ride in the address, and the path shim still strips it', async () => {
  const v = traxPathVersion({ traxRowsJson: JSON.stringify({ order: ['watchlist'], hidden: [] }) }, { catalogs: 'abc123' })
  assert.match(v, /^[0-9][\w.]*r[0-9a-f]{6}cabc123$/)
  assert.equal(`/tok/v${v}/manifest.json`.replace(/^\/([^/]+)\/v[0-9][\w.]*\//, '/$1/'), '/tok/manifest.json')
})

test('the watcher syncs followers once, after the catalogs stop changing', async () => {
  follow.forgetForTests()
  const w = world({ users: [maya, noah], lists: [{ id: 'l1', name: 'Kids' }] })
  await follow.setFollowing(w.prisma, 'acc', 'maya', true)
  const synced = []
  follow.useSync(async (acc, id) => { synced.push(id) })
  try {
    // First look after a start: only notes the catalogs (the catch-up sync
    // needs one quiet look, and the burst below keeps it waiting).
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    // A burst: two changes in a row only wait.
    w.lists.push({ id: 'l2', name: 'Christmas movies' })
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    w.lists[1].name = 'Christmas'
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    // Quiet for one look: Maya (and only Maya) is synced, once.
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), ['maya'])
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    assert.deepEqual(synced, ['maya'])
    // A change undone before the next look syncs nobody.
    w.lists.push({ id: 'l3', name: 'Oops' })
    await follow.checkCatalogFollow(w.prisma)
    w.lists.pop()
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
  } finally {
    follow.useSync(null)
    follow.forgetForTests()
  }
})

test('a catalog changed before the watcher first looks still reaches the follower', async () => {
  // Seen on a real instance: the person turned follow on and was synced, a
  // catalog was added seconds later, and the watcher's first look took the
  // new catalogs as already synced - the row never arrived.
  follow.forgetForTests()
  const w = world({ users: [maya, noah], lists: [{ id: 'l1', name: 'Kids' }] })
  await follow.setFollowing(w.prisma, 'acc', 'maya', true)
  w.lists.push({ id: 'l2', name: 'Christmas movies' })
  const synced = []
  follow.useSync(async (acc, id) => { synced.push(id) })
  try {
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), ['maya'])
    assert.deepEqual(await follow.checkCatalogFollow(w.prisma), [])
    assert.deepEqual(synced, ['maya'])
  } finally {
    follow.useSync(null)
    follow.forgetForTests()
  }
})

test('nobody following: the catalogs are not even looked at', async () => {
  follow.forgetForTests()
  let looked = 0
  const w = world({ users: [maya], lists: [{ id: 'l1', name: 'Kids' }] })
  const find = w.prisma.customList.findMany
  w.prisma.customList.findMany = async (...a) => { looked++; return find(...a) }
  await follow.checkCatalogFollow(w.prisma)
  await follow.checkCatalogFollow(w.prisma)
  assert.equal(looked, 0)
})
