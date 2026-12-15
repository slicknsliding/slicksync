// "Also remove it from AIOMetadata" on Remove from Activity
// (server/utils/removeViewingApps.js, removeViewing.js): when the switch is
// offered, what is sent to AIOMetadata, and what the Trash puts back.
const test = require('node:test')
const assert = require('node:assert/strict')
const apps = require('../server/utils/removeViewingApps')
const { removeViewing, restoreViewing } = require('../server/utils/removeViewing')
const { userIdFor } = require('../server/utils/aiometadataHousehold')

const UUID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
const ORIGIN = 'https://aiom.test'
const MAIN_ID = UUID.replace(/-/g, '')

function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k])
      if ('not' in v) return row[k] !== v.not && row[k] != null
      const x = new Date(row[k]).getTime()
      return (!v.gte || x >= new Date(v.gte).getTime()) && (!v.lt || x < new Date(v.lt).getTime())
    }
    return row[k] === v
  })
}

// One person on AIOMetadata (with its password kept), a household user Kid
// merged into them, and Gran separated into a person of her own.
function world({ version = 'v4.3.1', pages = true, password = 'pw', locked = [], viewings, origin = ORIGIN } = {}) {
  // Each AIOMetadata version is kept 10 minutes per address, so one of
  // another version gets an address of its own.
  const SERVER = `${origin}/jellyfin/${UUID}`
  const t = {
    users: [
      { id: 'u1', accountId: 'a', username: 'Alex', providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinServerUrl: SERVER, jellyfinUserId: MAIN_ID, jellyfinToken: 'tok-alex', aioConfigId: UUID, aioConfigPassword: password },
      { id: 'u2', accountId: 'a', username: 'Gran', providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinServerUrl: SERVER, jellyfinUserId: userIdFor(UUID, 'gran'), jellyfinToken: 'tok-gran' },
      { id: 'u3', accountId: 'a', username: 'Sam', providerType: 'stremio', stremioAuthKey: 'k' },
    ],
    jellyfinProfile: [
      { id: 'p1', accountId: 'a', ownerUserId: 'u1', jellyfinUserId: userIdFor(UUID, 'kid'), name: 'Kid', token: 'tok-kid', skip: false, ownUserId: null, createdAt: new Date('2026-01-01') },
      { id: 'p2', accountId: 'a', ownerUserId: 'u1', jellyfinUserId: userIdFor(UUID, 'gran'), name: 'Gran', token: null, skip: false, ownUserId: 'u2', createdAt: new Date('2026-01-01') },
    ],
    movieWatchHistory: [
      { id: 'm1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z') },
    ],
    episodeWatchHistory: [],
    watchActivity: [{ id: 'w1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', date: new Date('2026-12-13T00:00:00Z'), watchTimeSeconds: 8160 }],
    watchSession: [],
    trash: [],
  }
  const model = (rows) => ({
    findFirst: async ({ where }) => t[rows].find((r) => matches(r, where)) || null,
    findMany: async ({ where }) => t[rows].filter((r) => matches(r, where)),
    deleteMany: async ({ where }) => { const before = t[rows].length; t[rows] = t[rows].filter((r) => !matches(r, where)); return { count: before - t[rows].length } },
    create: async ({ data }) => { if (t[rows].some((r) => r.id === data.id)) throw new Error('exists'); t[rows].push(data); return data },
  })
  const prisma = {
    user: model('users'),
    jellyfinProfile: model('jellyfinProfile'),
    movieWatchHistory: model('movieWatchHistory'),
    episodeWatchHistory: model('episodeWatchHistory'),
    watchActivity: model('watchActivity'),
    watchSession: model('watchSession'),
    trashItem: {
      create: async ({ data }) => { const r = { id: `tr${t.trash.length + 1}`, ...data }; t.trash.push(r); return r },
      update: async ({ where, data }) => { const r = t.trash.find((x) => x.id === where.id); Object.assign(r, data); return r },
    },
    $transaction: async (ops) => Promise.all(ops),
  }

  // AIOMetadata: its history per profile key, as viewing times.
  const history = viewings || { '': [Date.parse('2026-12-13T21:31:00Z')], kid: [] }
  const sent = []
  let tokens = 0
  let validToken = null
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    const body = init.body ? JSON.parse(init.body) : null
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) })
    if (u.pathname.endsWith('/System/Info/Public')) return reply(200, { Version: '12.4.0', aiostreams: { version: { tag: version } } })
    if (u.pathname === '/api/own-page/status') return reply(200, { enabled: pages, hours: 24 })
    if (u.pathname === `/api/own-page/${UUID}/session`) {
      sent.push({ session: body })
      if (!pages) return reply(404, { error: 'Personal Jellyfin pages are off on this server' })
      if (body?.password !== 'pw') return reply(401, { error: 'That password did not open this configuration' })
      validToken = `token${++tokens}`
      return reply(200, { token: validToken, profiles: [
        ...[['', 'Alex'], ['kid', 'Kid'], ['gran', 'Gran']].map(([key, name]) => ({ key, name, locked: locked.includes(key), open: !locked.includes(key) })),
      ] })
    }
    if (u.pathname === `/api/dashboard/jellyfin/${UUID}/history/remove`) {
      const token = init.headers?.['x-own-page']
      sent.push({ remove: body, token })
      if (token !== validToken) return reply(401, { error: 'Sign in again' })
      const list = history[body.profile] || []
      const i = list.findIndex((at) => Math.abs(at - body.at) <= 2 * 60 * 60 * 1000)
      if (i < 0) return reply(409, { error: 'That viewing is no longer in the history' })
      const outcome = list.length > 1 ? 'removed' : 'unwatched'
      list.splice(i, 1)
      return reply(200, { outcome })
    }
    return reply(404, { error: `no route ${u.pathname}` })
  }

  const marked = []
  const provider = {
    findItem: async (id, type) => `item:${type}:${id}`,
    setPlayedAt: async (itemId, at, profile) => { marked.push({ itemId, at, profile }) },
  }
  const deps = { decrypt: (text) => text, createProvider: () => provider }
  return { t, prisma, deps, sent, history, marked, expire: () => { validToken = 'gone' } }
}

const DAY = { day: '2026-12-13', from: '2026-12-13T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z' }

test('offered for someone on AIOMetadata 4.3 whose password SlickSync keeps', async () => {
  apps.forgetForTests()
  const { prisma, deps } = world()
  assert.deepEqual(await apps.appsFor(prisma, 'a', 'u1', deps), [{ key: 'aiometadata', name: 'AIOMetadata' }])
  assert.deepEqual(await apps.appsFor(prisma, 'a', 'u2', deps), [{ key: 'aiometadata', name: 'AIOMetadata' }], 'a separated household user goes with their owner’s password')
  assert.deepEqual(await apps.appsFor(prisma, 'a', 'u3', deps), [], 'not for Stremio')
})

test('not offered before 4.3, with personal pages off, without the password, or behind a PIN', async () => {
  for (const [why, opts] of [['4.2', { version: 'v4.2.0', origin: 'https://older.test' }], ['pages off', { pages: false, origin: 'https://nopages.test' }]]) {
    apps.forgetForTests()
    const { prisma, deps } = world(opts)
    assert.deepEqual(await apps.appsFor(prisma, 'a', 'u1', deps), [], why)
  }
  apps.forgetForTests()
  let w = world({ locked: ['gran'] })
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u2', w.deps), [], 'Gran’s profile has a PIN')
  apps.forgetForTests()
  w = world({ locked: [''] })
  assert.equal((await apps.appsFor(w.prisma, 'a', 'u1', w.deps)).length, 1, 'Alex’s own profile is locked, but Kid (merged into Alex) is open')
  apps.forgetForTests()
  w = world({ locked: ['', 'kid'] })
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u1', w.deps), [], 'every profile of theirs is locked')
  apps.forgetForTests()
  w = world()
  w.t.users[0].aioConfigPassword = null
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u1', w.deps), [], 'no password kept')
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u2', w.deps), [], 'nor for whoever goes with it')
})

test('a wrong password is not tried again for a while', async () => {
  apps.forgetForTests()
  const { prisma, deps, sent } = world({ password: 'old' })
  assert.deepEqual(await apps.appsFor(prisma, 'a', 'u1', deps), [])
  assert.deepEqual(await apps.appsFor(prisma, 'a', 'u1', deps), [])
  assert.equal(sent.filter((s) => s.session).length, 1)
})

test('Remove with the switch on takes that viewing out of AIOMetadata, and the Trash marks it watched again', async () => {
  apps.forgetForTests()
  const { t, prisma, deps, sent, history, marked } = world()
  const r = await removeViewing(prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, deps)
  assert.deepEqual(r.apps, [{ key: 'aiometadata', name: 'AIOMetadata', outcome: 'unwatched' }])
  const call = sent.find((s) => s.remove)
  assert.deepEqual(call.remove, { itemId: 'item:movie:tt0133093', at: Date.parse('2026-12-13T21:30:00Z'), profile: '' })
  assert.deepEqual(history[''], [], 'its only viewing is gone there')
  assert.equal(t.movieWatchHistory.length, 0, 'and from SlickSync')

  const payload = JSON.parse(t.trash[0].payload)
  assert.deepEqual(payload.apps, [{ key: 'aiometadata', userId: 'u1', itemId: 'item:movie:tt0133093', done: [{ at: Date.parse('2026-12-13T21:30:00Z'), outcome: 'unwatched', profile: null }] }])
  const back = await restoreViewing(prisma, payload, 'a', deps)
  assert.equal(back.inApps, 1)
  assert.deepEqual(marked, [{ itemId: 'item:movie:tt0133093', at: Date.parse('2026-12-13T21:30:00Z'), profile: null }], 'marked watched on its own date')
})

test('a rewatch loses only that viewing there, and the Trash has nothing to put back in AIOMetadata', async () => {
  apps.forgetForTests()
  const earlier = Date.parse('2026-11-02T20:00:00Z')
  const { t, prisma, deps, history, marked } = world({ viewings: { '': [earlier, Date.parse('2026-12-13T21:29:00Z')], kid: [] } })
  const r = await removeViewing(prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, deps)
  assert.equal(r.apps[0].outcome, 'removed')
  assert.deepEqual(history[''], [earlier], 'the earlier viewing stays')
  const back = await restoreViewing(prisma, JSON.parse(t.trash[0].payload), 'a', deps)
  assert.equal(back.inApps, 0)
  assert.deepEqual(marked, [])
})

test('a viewing of a merged household user is found on their profile', async () => {
  apps.forgetForTests()
  const at = Date.parse('2026-12-13T21:35:00Z')
  const { t, prisma, deps, sent, history, marked } = world({ viewings: { '': [], kid: [at] } })
  t.movieWatchHistory[0].profileLabel = 'Kid'
  const r = await removeViewing(prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, deps)
  assert.equal(r.apps[0].outcome, 'unwatched')
  assert.equal(sent.filter((s) => s.remove)[0].remove.profile, 'kid', 'the profile it was recorded under is tried first')
  assert.deepEqual(history.kid, [])
  await restoreViewing(prisma, JSON.parse(t.trash[0].payload), 'a', deps)
  assert.equal(marked[0].profile, 'Kid', 'marked watched again on Kid, not on Alex')
})

test('nothing there then, a session that ran out, and AIOMetadata down', async () => {
  apps.forgetForTests()
  let w = world({ viewings: { '': [Date.parse('2026-10-01T20:00:00Z')], kid: [] } })
  let r = await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'none')
  assert.equal(JSON.parse(w.t.trash[0].payload).apps, undefined, 'nothing to put back')

  apps.forgetForTests()
  w = world()
  assert.equal((await apps.appsFor(w.prisma, 'a', 'u1', w.deps)).length, 1) // opens a session
  w.expire()
  r = await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'unwatched', 'a new session is opened and it is sent again')
  assert.equal(w.sent.filter((s) => s.session).length, 2)

  apps.forgetForTests()
  w = world()
  const real = global.fetch
  global.fetch = async (url, init) => (String(url).includes('/history/remove') ? Promise.reject(new Error('ECONNRESET')) : real(url, init))
  r = await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'failed')
  assert.match(r.apps[0].message, /Could not reach AIOMetadata/)
  assert.equal(w.t.movieWatchHistory.length, 0, 'SlickSync’s own removal stands')
})

test('with the switch off nothing is sent to AIOMetadata', async () => {
  apps.forgetForTests()
  const { prisma, deps, sent } = world()
  const r = await removeViewing(prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY }, deps)
  assert.deepEqual(r.apps, [])
  assert.equal(sent.length, 0)
})
