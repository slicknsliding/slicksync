// "Also remove it from AIOMetadata" on Remove from Activity
// (server/utils/removeViewingApps.js, removeViewing.js): when the switch is
// offered, what is sent to AIOMetadata, and what the Trash puts back.
const test = require('node:test')
const assert = require('node:assert/strict')
const apps = require('../server/utils/removeViewingApps')
const { removeViewing, restoreViewing } = require('../server/utils/removeViewing')
const { userIdFor } = require('../server/utils/aiometadataHousehold')
const { refOf, sideOf } = require('../server/utils/profileKeys')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const UUID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
const ORIGIN = 'https://aiom.test'
const MAIN_ID = UUID.replace(/-/g, '')
const KID = userIdFor(UUID, 'kid')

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
function world({ version = 'v4.3.1', pages = true, password = 'pw', locked = [], more = [], viewings, origin = ORIGIN } = {}) {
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
    credentials: [],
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
    userProviderCredential: model('credentials'),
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
        ...[['', 'Alex'], ['kid', 'Kid'], ['gran', 'Gran'], ...more.map((key) => [key, key])].map(([key, name]) => ({ key, name, locked: locked.includes(key), open: !locked.includes(key) })),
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
  const made = [] // the sign-in rows a provider was made from
  const deps = { decrypt: (text) => text, createProvider: (row) => { made.push(row); return provider } }
  return { t, prisma, deps, sent, history, marked, made, expire: () => { validToken = 'gone' } }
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
  assert.equal(marked[0].profile, refOf(KID), 'marked watched again on Kid (by the id of that user on the server), not on Alex')
})

// From here on the viewing has its profile's key, as every viewing recorded
// on a household profile does (server/utils/profileKeys.js).
test('a viewing that has its profile’s key is taken out of that profile’s history, whatever the profile is called now', async () => {
  const at = Date.parse('2026-12-13T21:35:00Z')
  const keyed = (w, key = sideOf(KID)) => Object.assign(w.t.movieWatchHistory[0], { profileLabel: 'Kid', profileKey: key })
  const remove = async (w) => {
    const app = (await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)).apps[0]
    return app.message ? `${app.outcome}: ${app.message}` : app.outcome
  }
  const asked = (w) => w.sent.filter((s) => s.remove).map((s) => s.remove.profile)
  const baby = { id: 'p3', accountId: 'a', ownerUserId: 'u1', jellyfinUserId: userIdFor(UUID, 'baby'), name: 'Baby', token: 'tok-baby', skip: false, ownUserId: null, createdAt: new Date('2026-01-01') }

  // Renamed since it was watched: the row still says Kid.
  apps.forgetForTests()
  const renamed = world({ viewings: { '': [at], kid: [at] } })
  keyed(renamed)
  renamed.t.jellyfinProfile[0].name = 'Kiddo'
  assert.equal(await remove(renamed), 'unwatched')
  assert.deepEqual([asked(renamed), renamed.history[''], renamed.history.kid], [['kid'], [at], []])
  const payload = JSON.parse(renamed.t.trash[0].payload)
  assert.equal(payload.apps[0].done[0].profile, refOf(KID), 'the Trash keeps the user, not a name')
  // Renamed again before the restore: it is still put back on that user.
  renamed.t.jellyfinProfile[0].name = 'Kit'
  await restoreViewing(renamed.prisma, payload, 'a', renamed.deps)
  assert.equal(renamed.marked[0].profile, refOf(KID))

  // Two household users traded names: the one this was watched on is called
  // Baby now, and the other one is called Kid.
  for (const withKey of [true, false]) {
    apps.forgetForTests()
    const traded = world({ more: ['baby'], viewings: { '': [at], kid: [at], baby: [at] } })
    traded.t.jellyfinProfile.push({ ...baby, name: 'Kid' })
    traded.t.jellyfinProfile[0].name = 'Baby'
    if (withKey) keyed(traded); else traded.t.movieWatchHistory[0].profileLabel = 'Kid'
    assert.equal(await remove(traded), 'unwatched')
    // With the key it is the user it was watched on. A row from before keys
    // has only the name, which is whoever holds it now - as it always was.
    assert.deepEqual([asked(traded), traded.history.kid, traded.history.baby], withKey ? [['kid'], [], [at]] : [['baby'], [at], []], `key ${withKey}`)
    assert.deepEqual(traded.history[''], [at], 'never the main profile’s')
  }

  // The user it was watched on is no longer one of theirs: nothing is taken
  // out of anyone's history instead.
  apps.forgetForTests()
  const gone = world({ viewings: { '': [at], kid: [at] } })
  keyed(gone, sideOf('feedfeedfeedfeedfeedfeedfeedfeed'))
  assert.equal(await remove(gone), 'failed: that sign-in needs reconnecting')
  assert.deepEqual([asked(gone), gone.history[''], gone.history.kid], [[], [at], [at]])

  // No longer signed in here: refused, as with a name.
  apps.forgetForTests()
  const out = world({ viewings: { '': [at], kid: [at] } })
  keyed(out)
  out.t.jellyfinProfile[0].token = null
  assert.equal(await remove(out), 'failed: that sign-in needs reconnecting')
  assert.deepEqual([asked(out), out.history[''], out.history.kid], [[], [at], [at]])
})

test('keys: the main profile’s own row beside a household profile’s, a person of their own, and a record from before', async () => {
  const at = Date.parse('2026-12-13T21:35:00Z')
  const asked = (w) => w.sent.filter((s) => s.remove).map((s) => s.remove.profile)
  // Finished on the main profile, behind a PIN, and Kid has watch time that
  // day under its key: Kid's history is asked, the main one's is not.
  apps.forgetForTests()
  const beside = world({ viewings: { '': [at], kid: [at] }, locked: [''] })
  beside.t.movieWatchHistory.length = 0
  beside.t.watchActivity.push({ ...beside.t.watchActivity[0], id: 'w2', profileLabel: 'Kid', profileKey: sideOf(KID) })
  beside.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(at - 3600000), endTime: new Date(at), isActive: false })
  beside.t.jellyfinProfile[0].name = 'Kiddo'
  const b = await removeViewing(beside.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, beside.deps)
  assert.equal(b.apps[0].outcome, 'unwatched')
  assert.deepEqual([asked(beside), beside.history[''], beside.history.kid], [['kid'], [at], []])

  // Gran is a person of her own. What she recorded as that profile carries
  // its key, which is her own sign-in: her own history, as her own rows.
  apps.forgetForTests()
  const gran = world({ viewings: { '': [at], gran: [at] } })
  const GRAN = userIdFor(UUID, 'gran')
  const g = await apps.takeBack(gran.prisma, 'a', 'u2', { itemId: 'tt0133093', ats: [at], profileLabel: refOf(GRAN), profileLabels: [refOf(GRAN)] }, gran.deps)
  assert.equal(g.outcome, 'unwatched')
  assert.deepEqual([asked(gran), gran.history[''], g.record.done[0].profile], [['gran'], [at], null])
  // Behind a PIN it is locked, never someone else's.
  apps.forgetForTests()
  const pinned = world({ viewings: { '': [at], gran: [at] }, locked: ['gran'] })
  assert.equal((await apps.takeBack(pinned.prisma, 'a', 'u2', { itemId: 'tt0133093', ats: [at], profileLabels: [refOf(GRAN)] }, pinned.deps)).outcome, 'locked')
  assert.deepEqual(asked(pinned), [])

  // A Trash record made before keys names the profile: it is still put back.
  apps.forgetForTests()
  const old = world()
  const n = await apps.putBack(old.prisma, 'a', { key: 'aiometadata', userId: 'u1', itemId: 'item:movie:tt0133093', done: [{ at, outcome: 'unwatched', profile: 'Kid' }] }, old.deps)
  assert.deepEqual([n, old.marked], [1, [{ itemId: 'item:movie:tt0133093', at, profile: 'Kid' }]])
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

test('a viewing recorded under a household profile is only ever taken out of that profile’s history', async () => {
  const at = Date.parse('2026-12-13T21:35:00Z')
  const remove = async (w, label) => {
    w.t.movieWatchHistory[0].profileLabel = label
    const app = (await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)).apps[0]
    return app.message ? `${app.outcome}: ${app.message}` : app.outcome
  }
  const asked = (w) => w.sent.filter((s) => s.remove).map((s) => s.remove.profile)
  // Both watched it then: only Kid's goes.
  apps.forgetForTests()
  const both = world({ viewings: { '': [at], kid: [at] } })
  assert.equal(await remove(both, 'Kid'), 'unwatched')
  assert.deepEqual([asked(both), both.history[''], both.history.kid], [['kid'], [at], []])
  assert.equal(both.sent.filter((s) => s.session).length, 1, 'the session it has lists Kid: no other is opened')
  // Kid no longer signed in here, set to skip, or a person of their own: the
  // Trash could not put it back, so nothing is taken out, of either history.
  for (const gone of [{ token: null }, { skip: true }, { ownUserId: 'u3' }]) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [at], kid: [at] } })
    Object.assign(w.t.jellyfinProfile[0], gone)
    assert.equal(await remove(w, 'Kid'), 'failed: that sign-in needs reconnecting', JSON.stringify(gone))
    assert.deepEqual([asked(w), w.history[''], w.history.kid], [[], [at], [at]])
    assert.equal(JSON.parse(w.t.trash[0].payload).apps, undefined, 'nothing to put back')
    assert.equal(w.sent.filter((x) => x.session).length, 1, 'and nothing more is asked of AIOMetadata')
  }
  // Kid behind a PIN on AIOMetadata: nothing is taken, least of all from the main profile.
  apps.forgetForTests()
  const pin = world({ viewings: { '': [at], kid: [at] }, locked: ['kid'] })
  assert.equal(await remove(pin, 'Kid'), 'locked')
  assert.deepEqual([asked(pin), pin.history[''], pin.history.kid], [[], [at], [at]])
  // Kid is kept twice here (an earlier configuration's row too): found on the one in use, wherever the old row sits.
  for (const add of ['unshift', 'push']) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [at], kid: [at] } })
    w.t.jellyfinProfile[add]({ ...w.t.jellyfinProfile[0], id: 'old', jellyfinUserId: userIdFor('11111111-2222-3333-4444-555555555555', 'kid') })
    assert.equal(await remove(w, 'Kid'), 'unwatched', add)
    assert.deepEqual([asked(w), w.history[''], w.history.kid], [['kid'], [at], []], add)
  }
  // Only that earlier row is signed in and the one in use is not, PIN or no PIN: it needs reconnecting, and nothing is taken.
  for (const locked of [[], ['kid']]) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [at], kid: [at] }, locked })
    w.t.jellyfinProfile.push({ ...w.t.jellyfinProfile[0], id: 'old', jellyfinUserId: userIdFor('11111111-2222-3333-4444-555555555555', 'kid') })
    w.t.jellyfinProfile[0].token = null
    assert.equal(await remove(w, 'Kid'), 'failed: that sign-in needs reconnecting', String(locked))
    assert.deepEqual([asked(w), w.history[''], w.history.kid], [[], [at], [at]])
  }
  // Kid was added on AIOMetadata after the session SlickSync holds was opened: a new session lists it.
  // Kid is gone from AIOMetadata: no viewing of it there, and no word of a PIN.
  for (const [hidden, outcome, left] of [[1, 'unwatched', []], [9, 'none', [at]]]) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [at], kid: [at] } })
    const real = global.fetch
    let opened = 0
    global.fetch = async (url, init) => {
      const r = await real(url, init)
      if (!String(url).endsWith('/session') || ++opened > hidden) return r
      const data = await r.json()
      return { ...r, json: async () => ({ ...data, profiles: data.profiles.filter((p) => p.key !== 'kid') }) }
    }
    assert.equal(await remove(w, 'Kid'), outcome)
    assert.deepEqual([opened, w.history[''], w.history.kid], [2, [at], left], outcome)
  }
  // No profile named, and their own sign-in is not on AIOMetadata's list: answered as it always was.
  apps.forgetForTests()
  const off = world({ viewings: { '': [at], gran: [at] } })
  const listing = global.fetch
  global.fetch = async (url, init) => {
    const r = await listing(url, init)
    if (!String(url).endsWith('/session')) return r
    const data = await r.json()
    return { ...r, json: async () => ({ ...data, profiles: data.profiles.filter((p) => p.key !== 'gran') }) }
  }
  assert.equal((await apps.takeBack(off.prisma, 'a', 'u2', { itemId: 'tt0133093', ats: [at] }, off.deps)).outcome, 'locked')
  assert.deepEqual([asked(off), off.history[''], off.history.gran], [[], [at], [at]])
  // Kid has no viewing then: nothing is removed, least of all the main profile's.
  apps.forgetForTests()
  const none = world({ viewings: { '': [at], kid: [] } })
  assert.equal(await remove(none, 'Kid'), 'none')
  assert.deepEqual(none.history[''], [at])
  // A label that is no profile of theirs is looked for everywhere, as before.
  apps.forgetForTests()
  const other = world({ viewings: { '': [at], kid: [] } })
  other.t.jellyfinProfile.push({ id: 'p9', accountId: 'a', ownerUserId: 'u3', jellyfinUserId: 'x', name: 'Imported', token: null, skip: false, ownUserId: null })
  assert.equal(await remove(other, 'Imported'), 'unwatched')
  assert.deepEqual(other.history[''], [])
})

test('the main profile’s own viewing goes when a household profile only has watch time that day', async () => {
  const at = Date.parse('2026-12-13T21:35:00Z')
  apps.forgetForTests()
  // Finished on the main profile; Kid watched some of it six hours earlier.
  const w = world({ viewings: { '': [at], kid: [at - 6 * 3600000] } })
  w.t.watchActivity.push({ ...w.t.watchActivity[0], id: 'w2', profileLabel: 'Kid' })
  const r = await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'unwatched')
  assert.deepEqual([w.history[''], w.history.kid], [[], [at - 6 * 3600000]])
  // Nothing was finished, only watched for a while by Kid: Kid's history is the one looked in.
  apps.forgetForTests()
  const part = world({ viewings: { '': [at], kid: [at] } })
  part.t.movieWatchHistory.length = 0
  part.t.watchActivity[0].profileLabel = 'Kid'
  part.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(at - 3600000), endTime: new Date(at), isActive: false })
  const p = await removeViewing(part.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, part.deps)
  assert.equal(p.apps[0].outcome, 'unwatched')
  assert.deepEqual([part.history[''], part.history.kid], [[at], []])
  // Watch time on both that day and nothing finished (a film that ran past
  // midnight): the rows disagree, so it is looked for on each, the main profile first,
  // whichever row comes first.
  for (const add of ['push', 'unshift']) {
    apps.forgetForTests()
    const late = world({ viewings: { '': [at], kid: [at - 10 * 3600000] } })
    late.t.movieWatchHistory.length = 0
    late.t.watchActivity[add]({ ...late.t.watchActivity[0], id: 'w2', profileLabel: 'Kid' })
    late.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(at - 3600000), endTime: new Date(at), isActive: false })
    const l = await removeViewing(late.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, late.deps)
    assert.equal(l.apps[0].outcome, 'unwatched', add)
    assert.deepEqual([late.history[''], late.history.kid], [[], [at - 10 * 3600000]], add)
    assert.deepEqual(late.sent.filter((s) => s.remove).map((s) => s.remove.profile), [''], add)
  }
  // Watch time by Kid and by another household profile, nothing finished: one of theirs, never the main profile's.
  apps.forgetForTests()
  const two = world({ viewings: { '': [at], kid: [at] } })
  two.t.movieWatchHistory.length = 0
  two.t.watchActivity[0].profileLabel = 'Kid'
  two.t.watchActivity.push({ ...two.t.watchActivity[0], id: 'w2', profileLabel: 'Baby' })
  two.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(at - 3600000), endTime: new Date(at), isActive: false })
  await removeViewing(two.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, two.deps)
  assert.deepEqual([two.sent.filter((s) => s.remove).map((s) => s.remove.profile), two.history[''], two.history.kid], [['kid'], [at], []])
  // Both are household profiles of theirs and the viewing is the second one's: looked for in each of the two,
  // the first row's first, and never in the main profile's.
  for (const add of ['push', 'unshift']) {
    apps.forgetForTests()
    const b = world({ viewings: { '': [at], kid: [], gran: [at] } })
    Object.assign(b.t.jellyfinProfile[1], { name: 'Baby', token: 'tok-baby', ownUserId: null })
    b.t.movieWatchHistory.length = 0
    b.t.watchActivity[0].profileLabel = 'Kid'
    b.t.watchActivity[add]({ ...b.t.watchActivity[0], id: 'w2', profileLabel: 'Baby' })
    b.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(at - 3600000), endTime: new Date(at), isActive: false })
    const r = await removeViewing(b.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, b.deps)
    assert.equal(r.apps[0].outcome, 'unwatched', add)
    assert.deepEqual(b.sent.filter((s) => s.remove).map((s) => s.remove.profile), add === 'push' ? ['kid', 'gran'] : ['gran'], add)
    assert.deepEqual([b.history[''], b.history.kid, b.history.gran], [[at], [], []], add)
    // Asked by one label alone, or by the names alone: that profile's history, never the main one's.
    for (const who of [{ profileLabel: 'Kid' }, { profileLabels: ['Kid'] }]) {
      const direct = await apps.takeBack(b.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [at], ...who }, b.deps)
      assert.equal(direct.outcome, 'none', add)
      assert.deepEqual(b.history[''], [at], add)
    }
  }
  // An episode finished on the main profile, with watch time by Kid: the main profile's again.
  apps.forgetForTests()
  const ep = world({ viewings: { '': [at], kid: [at] } })
  ep.t.movieWatchHistory = []
  ep.t.episodeWatchHistory = [{ id: 'e1', accountId: 'a', userId: 'u1', showName: 'Show', videoId: 'tt5:1:1', season: 1, episode: 1, watchedAt: new Date(at), profileLabel: null }]
  ep.t.watchActivity = [{ ...ep.t.watchActivity[0], itemId: 'tt5', videoId: 'tt5:1:1', profileLabel: 'Kid' }]
  await removeViewing(ep.prisma, 'a', 'u1', { itemId: 'tt5', videoId: 'tt5:1:1', ...DAY, apps: ['aiometadata'] }, ep.deps)
  assert.deepEqual([ep.history[''], ep.history.kid], [[], [at]])
})

// Kid and Baby are both household profiles of Alex, signed in here, and that
// day's rows (watch time, nothing finished) name the two of them.
function kidAndBaby({ viewings, locked, more, baby = {} } = {}) {
  apps.forgetForTests()
  const w = world({ viewings, locked, more })
  Object.assign(w.t.jellyfinProfile[1], { name: 'Baby', token: 'tok-baby', ownUserId: null }, baby)
  w.t.movieWatchHistory.length = 0
  w.t.watchActivity[0].profileLabel = 'Kid'
  w.t.watchActivity.push({ ...w.t.watchActivity[0], id: 'w2', profileLabel: 'Baby' })
  w.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(AT - 3600000), endTime: new Date(AT), isActive: false })
  w.remove = async () => {
    const app = (await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)).apps[0]
    return app.message ? `${app.outcome}: ${app.message}` : app.outcome
  }
  w.asked = () => w.sent.filter((s) => s.remove).map((s) => s.remove.profile)
  w.opened = () => w.sent.filter((s) => s.session).length
  return w
}
const AT = Date.parse('2026-12-13T21:35:00Z')
const EARLIER = '11111111-2222-3333-4444-555555555555' // a configuration they had before

// AIOMetadata's first answers leave a profile off its list, as a session opened before the profile was added does.
function addedSince(key, sessions = 1) {
  const real = global.fetch
  let opened = 0
  global.fetch = async (url, init) => {
    const r = await real(url, init)
    if (!String(url).endsWith('/session') || ++opened > sessions) return r
    const data = await r.json()
    return { ...r, json: async () => ({ ...data, profiles: data.profiles.filter((p) => p.key !== key) }) }
  }
}

test('a profile added on AIOMetadata since the session was opened is looked in, beside one the session lists', async (t) => {
  const clock = Date.now
  let later = 0
  Date.now = () => clock() + later
  t.after(() => { Date.now = clock })
  // The viewing is Baby's, and the session SlickSync holds lists Kid only.
  const w = kidAndBaby({ viewings: { '': [AT], kid: [], gran: [AT] } })
  addedSince('gran')
  assert.equal(await w.remove(), 'unwatched')
  assert.deepEqual([w.asked(), w.opened(), w.history[''], w.history.gran], [['kid', 'gran'], 2, [AT], []])

  // A row AIOMetadata will never list (signed in, from a configuration they had before) asks for a new
  // session once, then not again for a few minutes however many removals follow.
  apps.forgetForTests()
  const old = world({ viewings: { '': [AT], kid: [] } })
  old.t.jellyfinProfile.push({ ...old.t.jellyfinProfile[0], id: 'old', jellyfinUserId: userIdFor(EARLIER, 'kid') })
  const opened = () => old.sent.filter((s) => s.session).length
  const again = async () => (await apps.takeBack(old.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Kid'] }, old.deps)).outcome
  assert.deepEqual([await again(), opened()], ['none', 2])
  assert.deepEqual([await again(), await again(), opened()], ['none', 'none', 2])
  later = 6 * 60 * 1000
  assert.deepEqual([await again(), opened()], ['none', 3], 'looked for again once those minutes are over')
  assert.deepEqual([await again(), opened()], ['none', 3])
  assert.deepEqual(old.history[''], [AT], 'and the main profile’s is never touched')
})

// AIOMetadata opens the first session and refuses every one after it.
function refusedSince(status) {
  const real = global.fetch
  const w = { opened: 0, refusing: true }
  global.fetch = async (url, init) => {
    if (!String(url).endsWith('/session') || ++w.opened === 1 || !w.refusing) return real(url, init)
    return { ok: false, status, json: async () => ({ error: `refused ${status}` }), text: async () => JSON.stringify({ error: `refused ${status}` }) }
  }
  return w
}

test('a new session AIOMetadata refuses does not stop a removal the one in hand can do', async (t) => {
  const clock = Date.now
  let later = 0
  Date.now = () => clock() + later
  t.after(() => { Date.now = clock })
  const HOUR = 60 * 60 * 1000
  for (const status of [401, 429, 503]) {
    // Kid is listed and has the viewing. Baby, or a second row called Kid, is from a configuration they had before.
    for (const [who, add] of [['Baby', 'push'], ['Baby', 'unshift'], ['Kid', 'push'], ['Kid', 'unshift']]) {
      later = 0
      const why = `${status} ${who} ${add}`
      const w = kidAndBaby({ viewings: { '': [AT], kid: [AT], gran: [AT] } })
      const [kid] = w.t.jellyfinProfile
      w.t.jellyfinProfile = [kid]
      w.t.jellyfinProfile[add]({ ...kid, id: 'old', name: who, jellyfinUserId: userIdFor(EARLIER, who) })
      if (who === 'Kid') w.t.watchActivity.pop()
      const session = refusedSince(status)
      // The session in hand has been open for an hour.
      await apps.appsFor(w.prisma, 'a', 'u1', w.deps)
      later = HOUR
      assert.equal(await w.remove(), 'unwatched', why)
      assert.deepEqual([w.asked(), session.opened, w.history[''], w.history.kid, w.history.gran], [['kid'], 2, [AT], [], [AT]], why)
      assert.equal(JSON.parse(w.t.trash[0].payload).apps[0].done[0].profile, refOf(KID), 'the Trash can put it back')
      // The switch is still offered, and no session is asked for again for a few minutes.
      assert.equal((await apps.appsFor(w.prisma, 'a', 'u1', w.deps)).length, 1, why)
      const again = () => apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Kid', who] }, w.deps)
      w.history.kid.push(AT)
      later = HOUR + 4 * 60 * 1000
      assert.deepEqual([(await again()).outcome, session.opened], ['unwatched', 2], why)
      // Nothing taken out: the other one couldn't be looked for, and that is what is said.
      const none = await again()
      assert.deepEqual([none.outcome, none.message, session.opened], ['failed', `refused ${status}`, 2], why)
      later = HOUR + 6 * 60 * 1000
      w.history.kid.push(AT)
      assert.deepEqual([(await again()).outcome, session.opened], ['unwatched', 3], `${why}: asked for again once those minutes are over`)
      session.refusing = false
      later = HOUR + 12 * 60 * 1000
      assert.deepEqual([(await again()).outcome, session.opened], ['none', 4], `${why}: accepted again, and nothing is left of the refusal`)
      assert.deepEqual(w.history[''], [AT], why)
    }
  }
})

test('a refused new session is what is said when the one in hand lists no profile the viewing was recorded under', async () => {
  for (const status of [401, 404, 429, 503]) {
    const w = kidAndBaby({ viewings: { '': [AT], kid: [AT], gran: [AT] } })
    w.t.watchActivity.shift() // only Baby's is left
    addedSince('gran')
    const session = refusedSince(status)
    assert.equal(await w.remove(), `failed: refused ${status}`)
    assert.deepEqual([w.asked(), session.opened, w.history[''], w.history.kid, w.history.gran], [[], 2, [AT], [AT], [AT]], String(status))
    // The session in hand still works for the others: the switch stays, and Kid's viewing can be taken out.
    assert.equal((await apps.appsFor(w.prisma, 'a', 'u1', w.deps)).length, 1, String(status))
    const kid = await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Kid'] }, w.deps)
    assert.deepEqual([kid.outcome, session.opened], ['unwatched', 2], String(status))
    // A refused password waits. Anything else is tried again next time, and then finds it.
    session.refusing = false
    const baby = await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Baby'] }, w.deps)
    assert.deepEqual([baby.outcome, session.opened], status < 429 ? ['failed', 2] : ['unwatched', 3], String(status))
  }
})

test('a refused new session does not stop a later removal that needs one', async () => {
  // Kid is listed, Baby was added on AIOMetadata since, and a third row is from a configuration they had before.
  const start = () => {
    const w = kidAndBaby({ viewings: { '': [AT], kid: [AT, AT], gran: [AT] } })
    w.t.jellyfinProfile.push({ ...w.t.jellyfinProfile[0], id: 'old', name: 'Old', jellyfinUserId: userIdFor(EARLIER, 'old') })
    addedSince('gran')
    w.take = async (...profileLabels) => (await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels }, w.deps)).outcome
    return w
  }
  for (const status of [429, 503]) {
    const w = start()
    const session = refusedSince(status)
    assert.deepEqual([await w.take('Kid', 'Old'), session.opened], ['removed', 2], String(status))
    // Still refused: nothing of Baby's could be looked in. Accepted again: it is found right away.
    assert.deepEqual([await w.take('Baby'), session.opened], ['failed', 3], String(status))
    session.refusing = false
    assert.deepEqual([await w.take('Baby'), session.opened], ['unwatched', 4], String(status))
    assert.deepEqual([w.history[''], w.history.kid, w.history.gran], [[AT], [AT], []], String(status))

    // Refused while Baby was the only one asked for: the next one asks again, Kid beside Baby or not.
    const both = start()
    const next = refusedSince(status)
    both.history.kid.length = 0
    assert.deepEqual([await both.take('Baby'), next.opened], ['failed', 2], String(status))
    next.refusing = false
    assert.deepEqual([await both.take('Kid', 'Baby'), next.opened, both.history.gran], ['unwatched', 3, []], String(status))
  }

  // Two removals at once, and the slower one is refused after the other got a new session: that one is kept.
  const w = start()
  await apps.appsFor(w.prisma, 'a', 'u1', w.deps)
  const real = global.fetch
  let asked = 0
  let accepted
  const first = new Promise((resolve) => { accepted = resolve })
  global.fetch = async (url, init) => {
    if (!String(url).endsWith('/session')) return real(url, init)
    if (++asked === 1) return real(url, init)
    await first
    return { ok: false, status: 429, json: async () => ({ error: 'refused' }), text: async () => '{"error":"refused"}' }
  }
  const quick = w.take('Kid', 'Baby').then((outcome) => { accepted(); return outcome })
  const slow = w.take('Kid', 'Baby')
  assert.deepEqual([await quick, await slow, asked], ['removed', 'unwatched', 2])
  assert.deepEqual([await w.take('Kid', 'Baby'), asked, w.history.gran], ['unwatched', 2, []], 'Baby is in the new session')
})

test('three removals at once: a new session that works is kept, also when another was refused beside it', async () => {
  const w = kidAndBaby({ viewings: { '': [AT], kid: [AT, AT, AT] }, baby: { jellyfinUserId: userIdFor(EARLIER, 'baby') } })
  const take = async (...profileLabels) => (await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels }, w.deps)).outcome
  await apps.appsFor(w.prisma, 'a', 'u1', w.deps)
  w.expire()
  const real = global.fetch
  let asked = 0
  let slowAsked
  let answerSlow
  const waiting = new Promise((resolve) => { slowAsked = resolve })
  const answer = new Promise((resolve) => { answerSlow = resolve })
  global.fetch = async (url, init) => {
    if (!String(url).endsWith('/session')) return real(url, init)
    // The first is the slow one, the second is accepted, every other one is refused.
    const n = ++asked
    if (n === 1) { slowAsked(); await answer }
    if (n === 2) return real(url, init)
    return { ok: false, status: 429, json: async () => ({ error: 'refused' }), text: async () => '{"error":"refused"}' }
  }
  const slow = take('Kid', 'Baby')
  await waiting
  assert.deepEqual([await take(), asked], ['unwatched', 2], 'the one in hand ran out, and a new one is opened')
  assert.deepEqual([await take('Kid', 'Baby'), asked], ['removed', 3])
  answerSlow()
  assert.deepEqual([await slow, await take('Kid'), asked, w.history.kid], ['removed', 'unwatched', 3, []])
})

test('after a refused new session: what is said for the others, and the one in hand still ends when it would have', async (t) => {
  const clock = Date.now
  let later = 0
  Date.now = () => clock() + later
  t.after(() => { Date.now = clock })
  const old = { jellyfinUserId: userIdFor(EARLIER, 'baby') }
  const w = kidAndBaby({ viewings: { '': [AT], kid: [AT] }, baby: old })
  const session = refusedSince(429)
  assert.equal(await w.remove(), 'unwatched')
  // Kid alone needs no new session, so the refusal is not what is said.
  const kid = await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Kid'] }, w.deps)
  assert.deepEqual([kid.outcome, session.opened], ['none', 2])
  // Nor for a viewing of the main profile that isn't there.
  w.history[''].length = 0
  assert.equal((await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT] }, w.deps)).outcome, 'none')

  // Kid is behind a PIN and the other one couldn't be looked for: the refusal is what is said.
  const pin = kidAndBaby({ viewings: { '': [AT], kid: [AT] }, locked: ['kid'], baby: old })
  refusedSince(429)
  assert.equal(await pin.remove(), 'failed: refused 429')
  assert.deepEqual([pin.asked(), pin.history.kid], [[], [AT]])

  // Refused eleven hours in: it is still done with after twelve.
  const long = kidAndBaby({ viewings: { '': [AT], kid: [AT] }, baby: old })
  const held = refusedSince(429)
  await apps.appsFor(long.prisma, 'a', 'u1', long.deps)
  later = 11 * 60 * 60 * 1000
  assert.deepEqual([await long.remove(), held.opened], ['unwatched', 2])
  held.refusing = false
  later = 13 * 60 * 60 * 1000
  assert.equal((await apps.appsFor(long.prisma, 'a', 'u1', long.deps)).length, 1)
  assert.equal(held.opened, 3)
})

test('nothing found on the profile it could look in, and another the viewing was recorded under isn’t signed in: that is what is said', async () => {
  // Baby is still listed on the person but not signed in here, set to skip, or a person of its own. Only Kid's
  // history is asked, and Baby's viewing is still there.
  for (const baby of [{ token: null }, { skip: true }, { ownUserId: 'u3' }]) {
    const w = kidAndBaby({ viewings: { '': [AT], kid: [], gran: [AT] }, baby })
    assert.equal(await w.remove(), 'failed: that sign-in needs reconnecting', JSON.stringify(baby))
    assert.deepEqual([w.asked(), w.opened(), w.history[''], w.history.gran], [['kid'], 1, [AT], [AT]], JSON.stringify(baby))
    assert.equal(JSON.parse(w.t.trash[0].payload).apps, undefined, 'nothing to put back')
  }
  // Kid's own viewing was there and went: it was taken out, and that is all that is said.
  const found = kidAndBaby({ viewings: { '': [AT], kid: [AT], gran: [AT] }, baby: { token: null } })
  assert.equal(await found.remove(), 'unwatched')
  assert.deepEqual([found.asked(), found.history[''], found.history.kid, found.history.gran], [['kid'], [AT], [], [AT]])
  // Baby is not on AIOMetadata at all (a row from a configuration they had before), signed in here or not:
  // there is no viewing of it there.
  for (const token of [null, 'tok-baby']) {
    const w = kidAndBaby({ viewings: { '': [AT], kid: [], gran: [AT] }, baby: { token, jellyfinUserId: userIdFor(EARLIER, 'gran') } })
    assert.equal(await w.remove(), 'none', String(token))
    assert.deepEqual([w.asked(), w.history[''], w.history.gran], [['kid'], [AT], [AT]], String(token))
  }
  // Kid is kept twice (an earlier configuration's row too, signed in or not): that row is the same profile,
  // which was looked in, so nothing needs reconnecting.
  for (const token of [null, 'tok-kid']) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [AT], kid: [] } })
    w.t.jellyfinProfile.push({ ...w.t.jellyfinProfile[0], id: 'old', token, jellyfinUserId: userIdFor(EARLIER, 'kid') })
    const r = await apps.takeBack(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ats: [AT], profileLabels: ['Kid'] }, w.deps)
    assert.deepEqual([r.outcome, r.message, w.history['']], ['none', undefined, [AT]], String(token))
  }
})

test('nothing found on the profile it could look in, and another the viewing was recorded under is behind a PIN: that is what is said', async () => {
  // Kid and Baby are both signed in here; AIOMetadata keeps Baby behind a PIN, so only Kid's history is asked.
  const w = kidAndBaby({ viewings: { '': [AT], kid: [], gran: [AT] }, locked: ['gran'] })
  assert.equal(await w.remove(), 'locked')
  assert.deepEqual([w.asked(), w.opened(), w.history[''], w.history.gran], [['kid'], 1, [AT], [AT]])
  assert.equal(JSON.parse(w.t.trash[0].payload).apps, undefined, 'nothing to put back')
  // Kid's own viewing was there and went: it was taken out, and that is all that is said.
  const found = kidAndBaby({ viewings: { '': [AT], kid: [AT], gran: [AT] }, locked: ['gran'] })
  assert.equal(await found.remove(), 'unwatched')
  assert.deepEqual([found.asked(), found.history[''], found.history.kid, found.history.gran], [['kid'], [AT], [], [AT]])
  // One behind a PIN and one not signed in here: the PIN is what is said, as when no profile can be looked in.
  for (const open of [true, false]) {
    const both = kidAndBaby({ viewings: { '': [AT], kid: [], gran: [AT], tot: [AT] }, locked: open ? ['gran'] : ['gran', 'kid'], more: ['tot'] })
    both.t.jellyfinProfile.push({ ...both.t.jellyfinProfile[0], id: 'p3', jellyfinUserId: userIdFor(UUID, 'tot'), name: 'Tot', token: null })
    both.t.watchActivity.push({ ...both.t.watchActivity[0], id: 'w3', profileLabel: 'Tot' })
    assert.equal(await both.remove(), 'locked', String(open))
    assert.deepEqual([both.asked(), both.history[''], both.history.gran, both.history.tot], [open ? ['kid'] : [], [AT], [AT], [AT]], String(open))
  }
  // The viewing is the main profile's own and is not there; a household profile behind a PIN had no part in it.
  apps.forgetForTests()
  const main = world({ viewings: { '': [], kid: [AT] }, locked: ['kid'] })
  assert.equal((await removeViewing(main.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, main.deps)).apps[0].outcome, 'none')
  assert.deepEqual(main.history.kid, [AT])
})

test('the main profile’s own viewing, with the main profile behind a PIN: no other profile stands in for it', async () => {
  const remove = async (w) => (await removeViewing(w.prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)).apps[0].outcome
  const asked = (w) => w.sent.filter((s) => s.remove).map((s) => s.remove.profile)
  // Finished on the main profile. Kid, merged into them, is open, so the switch is still offered.
  for (const kid of [[], [AT]]) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [AT], kid: [...kid] }, locked: [''] })
    assert.equal((await apps.appsFor(w.prisma, 'a', 'u1', w.deps)).length, 1)
    assert.equal(await remove(w), 'locked', `Kid has ${kid.length}`)
    // Kid's history is not asked, also when Kid watched it then too: that viewing is Kid's own.
    assert.deepEqual([asked(w), w.history[''], w.history.kid], [[], [AT], kid], `Kid has ${kid.length}`)
    assert.equal(JSON.parse(w.t.trash[0].payload).apps, undefined, 'nothing to put back')
  }
  // Finished on the main profile, and Kid only has watch time that day: Kid's row does not decide, so still nothing is asked.
  apps.forgetForTests()
  const time = world({ viewings: { '': [AT], kid: [AT] }, locked: [''] })
  time.t.watchActivity.push({ ...time.t.watchActivity[0], id: 'w2', profileLabel: 'Kid' })
  assert.equal(await remove(time), 'locked')
  assert.deepEqual([asked(time), time.history.kid], [[], [AT]])
  // Nothing finished, watch time on the main profile and on Kid: Kid's row names Kid, so Kid's history is asked.
  // What is there goes; when it is not there, the PIN is what is said.
  for (const [kid, outcome, left] of [[[AT], 'unwatched', []], [[AT - 10 * 3600000], 'locked', [AT - 10 * 3600000]]]) {
    apps.forgetForTests()
    const w = world({ viewings: { '': [AT], kid: [...kid] }, locked: [''] })
    w.t.movieWatchHistory.length = 0
    w.t.watchActivity.push({ ...w.t.watchActivity[0], id: 'w2', profileLabel: 'Kid' })
    w.t.watchSession.push({ id: 's1', accountId: 'a', userId: 'u1', itemId: 'tt0133093', startTime: new Date(AT - 3600000), endTime: new Date(AT), isActive: false })
    assert.equal(await remove(w), outcome)
    assert.deepEqual([asked(w), w.history[''], w.history.kid], [['kid'], [AT], left], outcome)
  }
  // Recorded only under a name no profile of theirs has: looked for wherever it can be, as before.
  apps.forgetForTests()
  const other = world({ viewings: { '': [AT], kid: [AT] }, locked: [''] })
  other.t.movieWatchHistory[0].profileLabel = 'Imported'
  assert.equal(await remove(other), 'unwatched')
  assert.deepEqual([asked(other), other.history[''], other.history.kid], [['kid'], [AT], []])
  // Someone separated into a person of their own, behind a PIN: as it always was.
  apps.forgetForTests()
  const gran = world({ viewings: { '': [AT], gran: [AT] }, locked: ['gran'] })
  assert.equal((await apps.takeBack(gran.prisma, 'a', 'u2', { itemId: 'tt0133093', ats: [AT] }, gran.deps)).outcome, 'locked')
  assert.deepEqual([asked(gran), gran.history.gran], [[], [AT]])
})

test('with the switch off nothing is sent to AIOMetadata', async () => {
  apps.forgetForTests()
  const { prisma, deps, sent } = world()
  const r = await removeViewing(prisma, 'a', 'u1', { itemId: 'tt0133093', ...DAY }, deps)
  assert.deepEqual(r.apps, [])
  assert.equal(sent.length, 0)
})

// Alex merged into Jo, who is on Nuvio, as a merge leaves it
// (server/utils/userMerge.js): Alex's row is gone and their sign-in is one of
// Jo's, the household and the history are Jo's, and the merge's record holds
// Alex's row - the only place the configuration password still is.
function mergedIntoJo(w, t, { record = (donor) => ({ donorId: 'u1', survivorId: 'u4', donor }), file = 'u1-1766500000000.json' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-merged-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const alex = w.t.users.find((u) => u.id === 'u1')
  const held = record(alex)
  if (held) {
    fs.mkdirSync(path.join(dataDir, 'backup', 'merges'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'backup', 'merges', 'u1-1766500000000.json'), JSON.stringify(held))
  }
  w.t.users = w.t.users.filter((u) => u.id !== 'u1')
  w.t.users.push({ id: 'u4', accountId: 'a', username: 'Jo', providerType: 'nuvio', nuvioRefreshToken: 'r-jo', nuvioUserId: 'n-jo' })
  w.t.credentials.push({
    id: 'c1', userId: 'u4', providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinServerUrl: alex.jellyfinServerUrl, jellyfinServerId: null,
    jellyfinUserId: alex.jellyfinUserId, jellyfinUserName: 'Alex', jellyfinToken: alex.jellyfinToken, donorId: 'u1', mergeArchivePath: file, origin: null,
  })
  for (const p of w.t.jellyfinProfile) if (p.ownerUserId === 'u1') p.ownerUserId = 'u4'
  for (const rows of ['movieWatchHistory', 'episodeWatchHistory', 'watchActivity', 'watchSession']) for (const r of w.t[rows]) if (r.userId === 'u1') r.userId = 'u4'
  return { ...w, deps: { ...w.deps, dataDir } }
}
const OFFERED = [{ key: 'aiometadata', name: 'AIOMetadata' }]

test('an AIOMetadata sign-in that came from a merge: offered, taken out and put back as their own would be', async (t) => {
  apps.forgetForTests()
  const w = mergedIntoJo(world(), t)
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u4', w.deps), OFFERED)
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u2', w.deps), OFFERED, 'a separated household user still goes with that password')
  assert.deepEqual(w.sent.filter((s) => s.session).map((s) => s.session), [{ password: 'pw' }], 'opened with the password the sign-in was added with')

  const r = await removeViewing(w.prisma, 'a', 'u4', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.deepEqual(r.apps, [{ key: 'aiometadata', name: 'AIOMetadata', outcome: 'unwatched' }])
  assert.deepEqual(w.sent.find((s) => s.remove).remove, { itemId: 'item:movie:tt0133093', at: Date.parse('2026-12-13T21:30:00Z'), profile: '' })
  assert.deepEqual(w.history[''], [], 'its only viewing is gone there')

  const back = await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.equal(back.inApps, 1)
  assert.deepEqual(w.marked, [{ itemId: 'item:movie:tt0133093', at: Date.parse('2026-12-13T21:30:00Z'), profile: null }], 'marked watched on its own date')
  assert.equal(w.made.length, 2, 'once to take it out, once to put it back')
  for (const row of w.made) {
    assert.deepEqual([row.id, row.providerType, row.jellyfinServerKind, row.jellyfinToken, row.jellyfinUserId], ['u4', 'jellyfin', 'aiometadata', 'tok-alex', MAIN_ID], 'reached with the sign-in the merge gave them, never their Nuvio one')
  }
  const jo = w.t.users.find((u) => u.id === 'u4')
  assert.deepEqual([jo.providerType, jo.aioConfigId, jo.aioConfigPassword], ['nuvio', undefined, undefined], 'nothing is written on their own row')
})

test('a sign-in that came from a merge: a viewing of a household user of theirs is found on that profile', async (t) => {
  apps.forgetForTests()
  const at = Date.parse('2026-12-13T21:35:00Z')
  const w = mergedIntoJo(world({ viewings: { '': [at], kid: [at] } }), t)
  Object.assign(w.t.movieWatchHistory[0], { profileLabel: 'Kid', profileKey: sideOf(KID) })
  const r = await removeViewing(w.prisma, 'a', 'u4', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'unwatched')
  assert.deepEqual(w.sent.filter((s) => s.remove).map((s) => s.remove.profile), ['kid'], 'Kid alone is asked')
  assert.deepEqual([w.history.kid, w.history['']], [[], [at]], 'the main profile keeps its own')
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.equal(w.marked[0].profile, refOf(KID), 'marked watched again on Kid')
})

test('a sign-in that came from a merge is not offered when SlickSync cannot tell its password', async (t) => {
  const offered = async (w, id = 'u4') => { apps.forgetForTests(); return (await apps.appsFor(w.prisma, 'a', id, w.deps)).length === 1 }
  const sessions = (w) => w.sent.filter((s) => s.session).length
  const GONE = { key: 'aiometadata', userId: 'u4', itemId: 'item:movie:tt0133093', done: [{ at: 1, outcome: 'unwatched', profile: null }] }

  let w = mergedIntoJo(world(), t, { record: () => null })
  assert.equal(await offered(w), false, 'the merge’s record is gone')
  const r = await removeViewing(w.prisma, 'a', 'u4', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.equal(r.apps[0].outcome, 'unavailable', 'and asking anyway says so')
  assert.equal(await offered(w, 'u2'), false, 'nor for whoever goes with that password')
  assert.equal(sessions(w), 0, 'AIOMetadata is not asked with a password SlickSync does not have')

  w = mergedIntoJo(world(), t, { record: (donor) => ({ donorId: 'u9', survivorId: 'u4', donor }) })
  assert.equal(await offered(w), false, 'the record is of another merge')

  w = mergedIntoJo(world(), t, { record: (donor) => ({ donorId: 'u1', survivorId: 'u4', donor: { ...donor, accountId: 'b' } }) })
  assert.equal(await offered(w), false, 'the record is of another account')

  w = mergedIntoJo(world(), t, { record: (donor) => ({ donorId: 'u1', survivorId: 'u4', donor: { ...donor, jellyfinUserId: userIdFor(UUID, 'gran') } }) })
  assert.equal(await offered(w), false, 'the record is of another user of that server')

  w = mergedIntoJo(world(), t, { record: (donor) => ({ donorId: 'u1', survivorId: 'u4', donor: { ...donor, jellyfinServerUrl: 'https://other.test/jellyfin/' + UUID } }) })
  assert.equal(await offered(w), false, 'the record is of another server')

  w = mergedIntoJo(world(), t, { record: (donor) => ({ donorId: 'u1', survivorId: 'u4', donor: { ...donor, aioConfigPassword: null } }) })
  assert.equal(await offered(w), false, 'they were added without the password')

  w = mergedIntoJo(world(), t, { file: '../merges/u1-1766500000000.json' })
  assert.equal(await offered(w), false, 'a record named with a folder is not read')

  w = mergedIntoJo(world(), t)
  w.t.credentials[0].jellyfinToken = null
  assert.equal(await offered(w), false, 'the sign-in needs reconnecting')

  w = mergedIntoJo(world(), t)
  w.t.credentials[0].jellyfinServerKind = 'aiostreams'
  assert.equal(await offered(w), false, 'it is not an AIOMetadata sign-in')
  assert.equal(await apps.putBack(w.prisma, 'a', GONE, w.deps), 0)
  assert.equal(w.made.length, 0, 'and the Trash puts nothing back through a sign-in of another kind')

  w = mergedIntoJo(world(), t)
  assert.equal(await offered(w), true, 'and with all of it there, it is')
  w.t.credentials.length = 0
  assert.equal(await offered(w), false, 'the merge undone: the sign-in is no longer theirs')
  assert.equal(await apps.putBack(w.prisma, 'a', GONE, w.deps), 0, 'and the Trash puts nothing back through their Nuvio sign-in')
  assert.equal(w.made.length, 0)
})

// Gran, a household user separated into a person of her own, merged into
// Sam, who is on Stremio, as a merge leaves it: her row is gone, her sign-in
// is one of Sam's, and her profile is his.
function granIntoSam(w) {
  const gran = w.t.users.find((u) => u.id === 'u2')
  w.t.users = w.t.users.filter((u) => u.id !== 'u2')
  w.t.credentials.push({
    id: 'c2', userId: 'u3', providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinServerUrl: gran.jellyfinServerUrl, jellyfinServerId: null,
    jellyfinUserId: gran.jellyfinUserId, jellyfinUserName: 'Gran', jellyfinToken: gran.jellyfinToken, donorId: 'u2', mergeArchivePath: 'u2-1766500000001.json', origin: null,
  })
  for (const p of w.t.jellyfinProfile) if (p.ownUserId === 'u2') p.ownUserId = 'u3'
  return w
}

test('a separated household user’s sign-in that came from a merge: offered, with the main profile’s password', async () => {
  apps.forgetForTests()
  const w = granIntoSam(world())
  assert.deepEqual(await apps.appsFor(w.prisma, 'a', 'u3', w.deps), OFFERED)
})

test('a separated household user’s sign-in that came from a merge: a viewing of theirs is taken out of their own history', async () => {
  apps.forgetForTests()
  const at = Date.parse('2026-12-13T21:35:00Z')
  const w = granIntoSam(world({ viewings: { '': [at], gran: [at] } }))
  w.t.movieWatchHistory.push({ id: 'm2', accountId: 'a', userId: 'u3', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z') })
  w.t.watchActivity.push({ id: 'w2', accountId: 'a', userId: 'u3', itemId: 'tt0133093', date: new Date('2026-12-13T00:00:00Z'), watchTimeSeconds: 8160 })
  const r = await removeViewing(w.prisma, 'a', 'u3', { itemId: 'tt0133093', ...DAY, apps: ['aiometadata'] }, w.deps)
  assert.deepEqual(r.apps.map((a) => a.outcome), ['unwatched'])
  assert.deepEqual(w.sent.filter((s) => s.remove).map((s) => s.remove.profile), ['gran'], 'Gran alone is asked')
  assert.deepEqual([w.history.gran, w.history['']], [[], [at]], 'the main profile keeps its own')
})
