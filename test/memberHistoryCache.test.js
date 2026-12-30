// GET /activity (a person's own Home and Activity): the history half is kept
// for a minute, Now Playing is read every time, and who is asking is checked
// before anything kept is handed over. server/utils/memberHistoryCache.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// A Stremio key is "key-for-<email>" here; the real call goes to Stremio.
const stremio = require('../server/utils/stremio')
let identityChecks = 0
stremio.validateStremioAuthKey = async (key) => {
  identityChecks++
  const m = /^key-for-(.+)$/.exec(String(key))
  if (!m) { const e = new Error('Invalid or expired Stremio auth key'); e.code = 1; throw e }
  return { user: { email: m[1] }, addons: [] }
}

const express = require('express')
const { memberHistory, clearMemberHistory, KEEP_MS, MAX_ENTRIES } = require('../server/utils/memberHistoryCache')
const { invalidateContinueWatching } = require('../server/utils/continueWatching')
const makePublicLibraryRouter = require('../server/routes/publicLibrary')

function match(row, where = {}) {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => match(row, w))
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      if ('in' in want) return want.in.includes(row[key])
      if ('contains' in want) return String(row[key] ?? '').includes(want.contains)
    }
    return row[key] === want
  })
}
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row })
function table(rows) {
  const t = {
    rows,
    reads: [],
    findMany: async (args = {}) => { t.reads.push(args); return rows.filter((r) => match(r, args.where)).map((r) => pick(r, args.select)) },
    findFirst: async (args = {}) => (await t.findMany(args))[0] || null,
    update: async ({ where, data }) => Object.assign(rows.find((r) => match(r, where)), data),
  }
  t.findUnique = t.findFirst
  return t
}

const person = (id) => ({
  id, accountId: 'acc', username: id, email: `${id}@example.com`, isActive: true, providerType: 'stremio', colorIndex: 0,
  stremioAuthKey: `key-for-${id}@example.com`, nuvioRefreshToken: null, nuvioUserId: null, protectedAddons: null, expiresAt: null,
})
const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
let n = 0
const watched = (userId, itemId, seconds) => ({ id: `w${++n}`, accountId: 'acc', userId, itemId, videoId: null, itemType: 'movie', date: today, watchTimeSeconds: seconds, profileLabel: 'secret-column', createdAt: today })
const playing = (userId, itemId) => ({ id: `s${++n}`, accountId: 'acc', userId, itemId, itemName: itemId, itemType: 'movie', videoId: null, isActive: true, startTime: new Date(), lastPosition: 1000, totalDuration: 6000000, updatedAt: new Date(), poster: null, season: null, episode: null })

async function serve(t) {
  clearMemberHistory('acc')
  const db = {
    user: table([person('ann'), person('bob')]),
    group: table([{ id: 'g', accountId: 'acc', isActive: true, userIds: JSON.stringify(['ann', 'bob']) }]),
    movieWatchHistory: table([]),
    episodeWatchHistory: table([]),
    watchActivity: table([watched('ann', 'tt1', 600), watched('ann', 'tt1', 300), watched('bob', 'tt2', 60)]),
    watchSession: table([]),
  }
  const app = express()
  app.use('/p', makePublicLibraryRouter({
    prisma: db, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v,
    getCachedLibrary: () => [{ _id: 'tt1', name: 'One', poster: 'p1' }, { _id: 'tt2', name: 'Two', poster: 'p2' }], setCachedLibrary: () => {}, JWT_SECRET: 'x',
  }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }))
  const ask = async (userId, key = `key-for-${userId}@example.com`, limit = '') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/p/activity?userId=${userId}${limit && `&limit=${limit}`}`, { headers: { 'x-stremio-auth': key } })
    return { status: res.status, body: await res.json() }
  }
  return { db, ask }
}

test('asked again within a minute, history comes from memory and Now Playing is still live', async (t) => {
  const { db, ask } = await serve(t)
  const first = await ask('ann')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.stats.totalWatchTimeSeconds, 900)
  assert.equal(first.body.stats.totalSessions, 1)
  assert.equal(first.body.mostWatched.name, 'One')
  assert.deepEqual(first.body.nowPlaying, [])

  db.watchActivity.rows.push(watched('ann', 'tt2', 60))
  db.watchSession.rows.push(playing('ann', 'tt9'))
  const second = await ask('ann')
  assert.equal(db.watchActivity.reads.filter((r) => r.take === 20000).length, 1, 'the history is read once')
  assert.deepEqual(second.body.nowPlaying.map((p) => p.item.id), ['tt9'])
  const history = ({ nowPlaying: _n, ...rest }) => rest
  assert.deepEqual(history(second.body), history(first.body))
})

test('the watch rows are read with only the columns used, all of them real', async (t) => {
  const { db, ask } = await serve(t)
  await ask('ann')
  const columns = Object.keys(db.watchActivity.reads[0].select)
  assert.ok(!columns.includes('profileLabel') && !columns.includes('createdAt'))
  for (const file of ['schema.sqlite.prisma', 'schema.postgres.prisma']) {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', file), 'utf8')
    const model = /\nmodel WatchActivity \{[\s\S]*?\n\}/.exec(schema)[0]
    for (const c of columns) assert.match(model, new RegExp(`\\n\\s+${c}\\s`), `${file}: ${c}`)
  }
})

test('who is asking is checked every time, before anything kept is used', async (t) => {
  const { db, ask } = await serve(t)
  await ask('ann')
  const before = identityChecks
  assert.equal((await ask('ann', 'key-for-bob@example.com')).status, 401)
  assert.equal((await ask('ann', 'nonsense')).status, 401)
  assert.equal((await ask('ann')).status, 200)
  assert.ok(identityChecks >= before + 3)
  db.user.rows[0].isActive = false
  assert.equal((await ask('ann')).status, 404)
})

test('each person, limit and name has its own entry', async (t) => {
  const { db, ask } = await serve(t)
  db.watchActivity.rows.push(watched('ann', 'tt2', 60))
  assert.equal((await ask('ann')).body.sessions.length, 2)
  assert.equal((await ask('ann', undefined, '1')).body.sessions.length, 1)
  assert.equal((await ask('bob')).body.stats.totalWatchTimeSeconds, 60)
  db.user.rows[0].username = 'Annie'
  assert.equal((await ask('ann')).body.sessions[0].username, 'Annie')
})

test('an edit that clears Continue Watching clears this too', async (t) => {
  const { db, ask } = await serve(t)
  await ask('ann')
  db.watchActivity.rows.splice(0, 2)
  invalidateContinueWatching('other')
  assert.equal((await ask('ann')).body.stats.totalWatchTimeSeconds, 900)
  invalidateContinueWatching('acc')
  assert.equal((await ask('ann')).body.stats.totalWatchTimeSeconds, 0)
})

test('an entry lasts a minute; a build under way is shared, dropped by a clear, and not kept when it fails', async (t) => {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  let builds = 0
  const build = async () => ++builds
  assert.equal(await memberHistory('h', ['a'], build), 1)
  now += KEEP_MS - 1
  assert.equal(await memberHistory('h', ['a'], build), 1)
  now += 1
  assert.deepEqual(await Promise.all([memberHistory('h', ['a'], build), memberHistory('h', ['a'], build)]), [2, 2])

  let finish
  const old = memberHistory('h', ['b'], () => new Promise((resolve) => { finish = resolve }))
  await new Promise((resolve) => setImmediate(resolve))
  clearMemberHistory('h')
  finish('old')
  assert.equal(await old, 'old')
  assert.equal(await memberHistory('h', ['b'], async () => 'new'), 'new')

  await assert.rejects(memberHistory('h', ['c'], async () => { throw new Error('x') }))
  assert.equal(await memberHistory('h', ['c'], async () => 'ok'), 'ok')
})

test('the number kept is bounded, the oldest going first', async () => {
  let builds = 0
  const build = async () => ++builds
  for (let i = 0; i <= MAX_ENTRIES; i++) await memberHistory('bound', [i], build)
  const after = builds
  await memberHistory('bound', [MAX_ENTRIES], build)
  assert.equal(builds, after)
  await memberHistory('bound', [0], build)
  assert.equal(builds, after + 1)
})
