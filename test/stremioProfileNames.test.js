// Which Stremio profile a play came from, on Now Playing, Continue Watching
// and Activity. The other profiles' plays carry their own names
// (stremioProfiles.labelLibrary); the main profile's are named only when its
// account has more than one profile, and Now Playing takes the profile whose
// library saved the title last.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-profile-names-'))
process.env.LIBRARIES_CACHE_DIR = dir
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-32-chars-long'
// Runtime and poster lookups would go to the network.
require('../server/utils/notify').fetchMetadata = async () => null

const { setCachedLibrary, clearCache } = require('../server/utils/libraryCache')
const { mainProfileNames, labelLibrary } = require('../server/utils/stremioProfiles')
const { buildNowPlaying, buildMetricsForAccount } = require('../server/utils/metricsBuilder')

test.after(() => fs.rmSync(dir, { recursive: true, force: true }))

const ACC = 'default'
const MIN = 60 * 1000
const STREMIO_ACCOUNT = 'stremio-account-1'
const THE_KID = 'tt0012349'
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const sam = { id: 'u-sam', accountId: ACC, username: 'Sam', email: 'sam@example.com', providerType: 'stremio', isActive: true, stremioAuthKey: 'enc-main', stremioAccountId: STREMIO_ACCOUNT, stremioProfileId: null, nuvioProfileId: 1, createdAt: new Date(0) }
const solo = { id: 'u-solo', accountId: ACC, username: 'Robin', email: 'robin@example.com', providerType: 'stremio', isActive: true, stremioAuthKey: 'enc-solo', stremioAccountId: 'stremio-account-2', stremioProfileId: null, nuvioProfileId: 1, createdAt: new Date(0) }
const alex = { id: 'u-alex', accountId: ACC, username: 'Alex', email: 'alex@example.com', providerType: 'nuvio', isActive: true, createdAt: new Date(0) }

const PROFILES = [
  { id: 'r1', accountId: ACC, stremioAccountId: STREMIO_ACCOUNT, profileId: STREMIO_ACCOUNT, slot: 1, name: 'Master Profile', authKey: null },
  { id: 'r2', accountId: ACC, stremioAccountId: STREMIO_ACCOUNT, profileId: 'kids', slot: 2, name: 'Kids', authKey: 'enc-kids' },
  { id: 'r9', accountId: ACC, stremioAccountId: 'stremio-account-2', profileId: 'stremio-account-2', slot: 1, name: 'Robin', authKey: null },
]

/** Enough of prisma for these paths; every other table answers empty. */
function world({ users = [sam, solo, alex], profiles = PROFILES, sessions = [], activity = [], movies = [] } = {}) {
  const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v && !v.in.includes(row[k])) return false
      if ('notIn' in v && v.notIn.includes(row[k])) return false
      if ('not' in v && (row[k] ?? null) === v.not) return false
      if ('gt' in v && !(row[k] > v.gt)) return false
      if ('gte' in v && !(row[k] >= v.gte)) return false
      return true
    }
    return (row[k] ?? null) === (v ?? null)
  })
  const val = (v) => (v instanceof Date ? v.getTime() : v)
  const table = (rows) => ({
    findMany: async ({ where, distinct, orderBy, cursor, skip, take } = {}) => {
      let out = rows.filter((r) => matches(r, where))
      for (const o of [].concat(orderBy || []).reverse()) {
        const [k, dir] = Object.entries(o)[0]
        out = [...out].sort((a, b) => (val(a[k]) < val(b[k]) ? -1 : val(a[k]) > val(b[k]) ? 1 : 0) * (dir === 'desc' ? -1 : 1))
      }
      if (distinct?.includes('userId')) out = out.filter((r, i) => out.findIndex((o) => o.userId === r.userId) === i)
      if (cursor) out = out.slice(out.findIndex((r) => r.id === cursor.id) + (skip || 0))
      if (take != null) out = out.slice(0, take)
      return out
    },
    groupBy: async () => [],
    aggregate: async () => ({ _max: {}, _min: {}, _sum: {}, _count: {} }),
    findFirst: async ({ where } = {}) => rows.find((r) => matches(r, where)) || null,
    findUnique: async ({ where } = {}) => rows.find((r) => matches(r, where)) || null,
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
  })
  const base = {
    user: table(users),
    stremioProfile: table(profiles),
    nuvioProfileRoute: table([]),
    watchSession: table(sessions),
    watchActivity: table(activity),
    movieWatchHistory: table(movies),
  }
  return new Proxy(base, {
    get: (target, name) => (name in target ? target[name] : new Proxy({}, { get: () => async () => [] })),
  })
}

const playingTheKid = (userId = sam.id) => ({
  id: `ws-${userId}`, accountId: ACC, userId, itemId: THE_KID, itemName: 'The Kid', itemType: 'movie', videoId: null,
  season: null, episode: null, poster: null, startTime: new Date(Date.now() - 4 * MIN), updatedAt: new Date(),
  isActive: true, lastPosition: 3 * MIN, totalDuration: 68 * MIN,
})

const kidsLogin = { id: 'sp-r2' }
const at = (minsAgo) => new Date(Date.now() - minsAgo * MIN).toISOString()

test('mainProfileNames: the main profile is named only when its account has other profiles', async () => {
  const names = await mainProfileNames(world(), ACC, [sam.id, solo.id, alex.id])
  assert.equal(names.get(sam.id), 'Master Profile')
  assert.equal(names.has(solo.id), false, 'one profile alone has nothing to tell apart')
  assert.equal(names.has(alex.id), false, 'Nuvio names its own profiles')
})

test('mainProfileNames: a person made for another profile is not the main one, and an unnamed main profile still gets a name', async () => {
  const maya = { ...sam, id: 'u-maya', stremioProfileId: 'kids', nuvioProfileId: 2 }
  const profiles = PROFILES.map((p) => (p.id === 'r1' ? { ...p, name: null } : p))
  const names = await mainProfileNames(world({ users: [sam, maya], profiles }), ACC, [sam.id, maya.id])
  assert.equal(names.get(sam.id), 'Profile 1')
  assert.equal(names.has('u-maya'), false)
  assert.equal((await mainProfileNames(world(), ACC, [])).size, 0)
})

test('Now Playing names the profile whose library saved the title last', async () => {
  setCachedLibrary(ACC, sam, [{ _id: THE_KID, name: 'The Kid', type: 'movie', state: { lastWatched: at(90) } }])
  setCachedLibrary(ACC, kidsLogin, labelLibrary([{ _id: THE_KID, name: 'The Kid', type: 'movie', state: { lastWatched: at(1) } }], 'Kids'))
  await wait(100)
  const rows = await buildNowPlaying(world({ sessions: [playingTheKid()] }), ACC, [sam, solo, alex])
  const card = rows.find((r) => r.user.id === sam.id)
  assert.ok(card, 'the card shows')
  assert.equal(card.profileLabel, 'Kids')
  clearCache(ACC, sam)
  clearCache(ACC, kidsLogin)
})

test('Now Playing names the main profile when its own library saved the title last', async () => {
  setCachedLibrary(ACC, sam, [{ _id: THE_KID, name: 'The Kid', type: 'movie', state: { lastWatched: at(1) } }])
  setCachedLibrary(ACC, kidsLogin, labelLibrary([{ _id: THE_KID, name: 'The Kid', type: 'movie', state: { lastWatched: at(300) } }], 'Kids'))
  await wait(100)
  const rows = await buildNowPlaying(world({ sessions: [playingTheKid()] }), ACC, [sam, solo, alex])
  assert.equal(rows.find((r) => r.user.id === sam.id)?.profileLabel, 'Master Profile')
  clearCache(ACC, sam)
  clearCache(ACC, kidsLogin)
})

test('Now Playing leaves the name out rather than guess from history when no library has the title yet', async () => {
  // History's newest label is another profile's: naming it here would be wrong.
  const activity = [{ id: 'a1', accountId: ACC, userId: sam.id, profileLabel: 'Kids', createdAt: new Date(Date.now() - 5 * MIN) }]
  const rows = await buildNowPlaying(world({ sessions: [playingTheKid()], activity }), ACC, [sam, solo, alex])
  const card = rows.find((r) => r.user.id === sam.id)
  assert.ok(card, 'the card shows')
  assert.equal(card.profileLabel, undefined)
})

test('Now Playing for a Stremio account with one profile is unchanged', async () => {
  setCachedLibrary(ACC, solo, [{ _id: THE_KID, name: 'The Kid', type: 'movie', state: { lastWatched: at(1) } }])
  await wait(100)
  const rows = await buildNowPlaying(world({ sessions: [playingTheKid(solo.id)] }), ACC, [sam, solo, alex])
  const card = rows.find((r) => r.user.id === solo.id)
  assert.ok(card, 'the card shows')
  assert.equal(card.profileLabel, undefined)
  clearCache(ACC, solo)
})

test('Continue Watching names the Stremio profile, and the main one only when there are others', async (t) => {
  const originalFetch = global.fetch
  global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })
  t.after(() => { global.fetch = originalFetch })
  const { getContinueWatching } = require('../server/utils/continueWatching')
  const movie = (id, userId, itemId, minsAgo, profileLabel = null) => ({ id, accountId: 'acc-cw-names', userId, itemId, itemName: itemId, poster: null, profileLabel, watchedAt: new Date(Date.now() - minsAgo * MIN) })
  const halfway = (userId, itemId) => ({ id: `ws-${userId}-${itemId}`, accountId: 'acc-cw-names', userId, itemId, videoId: null, lastPosition: 30 * MIN, totalDuration: 100 * MIN })
  const people = [sam, solo].map((u) => ({ ...u, accountId: 'acc-cw-names' }))
  const profiles = PROFILES.map((p) => ({ ...p, accountId: 'acc-cw-names' }))
  const prisma = world({
    users: people,
    profiles,
    movies: [movie('m1', sam.id, 'tt0000001', 10, 'Kids'), movie('m2', sam.id, 'tt0000002', 20), movie('m3', solo.id, 'tt0000003', 30)],
    sessions: [halfway(sam.id, 'tt0000001'), halfway(sam.id, 'tt0000002'), halfway(solo.id, 'tt0000003')],
  })
  const rows = await getContinueWatching(prisma, 'acc-cw-names', 8)
  const label = (itemId) => rows.find((r) => r.showId === itemId)?.profileLabel
  assert.equal(rows.length, 3)
  assert.equal(label('tt0000001'), 'Kids')
  assert.equal(label('tt0000002'), 'Master Profile')
  assert.equal(label('tt0000003'), undefined, 'one profile alone stays as it was')
})

test("Activity names the main profile's plays when the account has other profiles, and leaves a one-profile account as it was", async () => {
  const day = new Date(Date.now() - 2 * 24 * 60 * MIN)
  const movie = (id, userId, itemId, profileLabel = null) => ({ id, accountId: ACC, userId, itemId, itemName: itemId, poster: null, durationSeconds: 600, completed: true, profileLabel, watchedAt: day })
  const m = await buildMetricsForAccount({
    prisma: world({ movies: [movie('m1', sam.id, 'tt0000001', 'Kids'), movie('m2', sam.id, 'tt0000002'), movie('m3', solo.id, 'tt0000003'), movie('m4', alex.id, 'tt0000004', 'Main Profile')] }),
    accountId: ACC, period: 'all', decrypt: () => null,
  })
  const label = (itemId) => m.recentActivity.find((a) => a.item.id === itemId && !a.dateOnly)?.profileLabel
  assert.equal(label('tt0000001'), 'Kids')
  assert.equal(label('tt0000002'), 'Master Profile')
  assert.equal(label('tt0000003'), null)
  assert.equal(label('tt0000004'), 'Main Profile')
})
