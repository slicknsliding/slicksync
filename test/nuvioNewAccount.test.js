// A Nuvio account nobody has saved a profile on yet has no profile records, so
// the backend lists none. Nuvio's own apps show "Profile 1" then. Everything
// here that goes through an account's profiles has to see that one too, or the
// account is passed over: no collections backup, no Continue Watching row.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createNuvioProvider } = require('../server/providers/nuvio')
const guard = require('../server/utils/collectionsGuard')
const { ensureTraxHomePlacement } = require('../server/utils/nuvioHomePlacement')

const realFetch = global.fetch
const jwt = () => ['h', Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64'), 's'].join('.')
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// Stands in for Nuvio's sign-in and its profile list; `answer` is that list's response.
function provider(t, id, answer) {
  global.fetch = async (url) => {
    const { pathname } = new URL(String(url))
    if (pathname === '/auth/v1/token') return json({ access_token: jwt(), refresh_token: 'next' })
    if (pathname === '/rest/v1/rpc/sync_pull_profiles') return answer()
    throw new Error(`unexpected request to ${pathname}`)
  }
  t.after(() => { global.fetch = realFetch })
  return createNuvioProvider({ refreshToken: 'refresh', userId: id })
}

test('an account with no saved profile has its first one', async (t) => {
  const profiles = await provider(t, 'new-1', () => json([])).getProfiles()
  assert.deepEqual(profiles, [{ profile_index: 1, name: 'Profile 1' }])
})

test('saved profiles come back as Nuvio lists them', async (t) => {
  const saved = [{ profile_index: 2, name: 'Kids', uses_primary_addons: true }]
  assert.deepEqual(await provider(t, 'new-2', () => json(saved)).getProfiles(), saved)
})

test('a list that could not be read is still an error, not a new account', async (t) => {
  await assert.rejects(provider(t, 'new-3', () => json({ message: 'down' }, 400)).getProfiles())
})

test('the collections of a new account are backed up', async (t) => {
  const nuvio = provider(t, 'new-4', () => json([]))
  const read = []
  nuvio.getCollections = async (id) => { read.push(id); return [{ id: 'c1', title: 'Mine', folders: [] }] }
  nuvio.getHomeCatalogSettings = async () => []
  const kept = []
  const prisma = {
    user: { findMany: async () => [{ id: 'u1', username: 'new', accountId: 'acct', providerType: 'nuvio' }] },
    appAccount: { findUnique: async () => ({ sync: {} }) },
    nuvioCollectionsSnapshot: {
      create: async ({ data }) => { kept.push(data) },
      findMany: async () => [], findFirst: async () => null, deleteMany: async () => {},
    },
    nuvioHomeLayoutSnapshot: { findMany: async () => [], create: async () => {}, deleteMany: async () => {} },
  }
  await guard.runGuardPass(prisma, { createProvider: () => nuvio, decrypt: (x) => x })
  assert.deepEqual(read, [1])
  assert.equal(kept.length, 1)
  assert.equal(kept[0].profileId, 1)
})

test('the Continue Watching row is placed on a new account', async (t) => {
  const nuvio = provider(t, 'new-5', () => json([]))
  const pushed = []
  nuvio.getHomeCatalogSettings = async () => []
  nuvio.pushHomeCatalogSettings = async (profileId, platform, settings) => { pushed.push({ profileId, platform, row: settings.items[0].custom_title }) }
  await ensureTraxHomePlacement(nuvio, { id: 'new-account-person' }, 'trax:series:continue')
  assert.deepEqual(pushed, [{ profileId: 1, platform: 'home_catalog_shared', row: 'Continue Watching' }])
})
