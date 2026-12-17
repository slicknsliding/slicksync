'use strict'

// A person's own Settings, batch 2: the last scrobble that arrived (#29), the
// Follow answer without a TMDb key (#29), "New episodes" pushes on their own
// devices (#27) and "Leave out what I've watched" on the SlickTrax Watchlist
// row (#26).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

let seq = 0
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return v.some((w) => matches(row, w))
  if (k === 'AND') return v.every((w) => matches(row, w))
  if (k === 'NOT') return !matches(row, v)
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('in' in v) return v.in.includes(row[k])
    if ('gte' in v) return row[k] != null && row[k] >= v.gte
    if ('not' in v) return (row[k] ?? null) !== v.not
  }
  return (row[k] ?? null) === (v ?? null)
})
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row })
function table(rows = []) {
  const uniq = (where) => {
    const v = Object.values(where)[0]
    return where.id ? { id: where.id } : (v && typeof v === 'object' ? v : where)
  }
  const t = {
    rows,
    findMany: async ({ where, select, orderBy } = {}) => {
      const out = rows.filter((r) => matches(r, where))
      const key = orderBy && Object.keys(orderBy)[0]
      if (key) out.sort((a, b) => (orderBy[key] === 'desc' ? -1 : 1) * (a[key] - b[key]))
      return out.map((r) => pick(r, select))
    },
    findFirst: async (q = {}) => (await t.findMany(q))[0] || null,
    findUnique: async ({ where, select }) => { const r = rows.find((x) => matches(x, uniq(where))); return r ? pick(r, select) : null },
    create: async ({ data }) => { const r = { id: `r${++seq}`, ...data }; rows.push(r); return r },
    update: async ({ where, data }) => { const r = rows.find((x) => matches(x, uniq(where))); if (!r) throw new Error('not found'); Object.assign(r, data); return r },
    upsert: async ({ where, create, update }) => { const r = rows.find((x) => matches(x, uniq(where))); if (r) { Object.assign(r, update); return r } return t.create({ data: create }) },
  }
  return t
}
function db(tables = []) {
  const prisma = {}
  for (const name of ['user', 'appAccount', 'episodeWatchHistory', 'movieWatchHistory', 'watchedMark', 'showEpisodeAlertState', 'mutedShow', 'followedSubject', 'episodeAlert', ...tables]) prisma[name] = table()
  prisma.appAccount.rows.push({ id: 'default', sync: {} })
  return prisma
}
const days = (n) => new Date(Date.now() - n * 86400000)

// ---- #29: scrobbling ----

test('the last play a scrobbling app sent is remembered with the title its history row has', async () => {
  const { recordLastScrobble, readLastScrobble } = require('../server/routes/scrobble')
  const prisma = db()
  prisma.user.rows.push({ id: 'maya', accountId: 'default' })
  prisma.episodeWatchHistory.rows.push({ accountId: 'default', userId: 'maya', showId: 'tt14452776', season: 3, episode: 2, showName: 'The Bear' })
  await recordLastScrobble(prisma, 'maya', 'default', { itemType: 'series', itemId: 'tt14452776', season: 3, episode: 2, title: 'the bear (sent)' })
  const last = readLastScrobble(prisma.user.rows[0].lastScrobbleJson)
  assert.equal(last.title, 'The Bear S3 E2')
  assert.ok(Date.now() - new Date(last.at).getTime() < 5000)

  prisma.movieWatchHistory.rows.push({ accountId: 'default', userId: 'maya', itemId: 'tt15239678', itemName: 'Dune: Part Two' })
  await recordLastScrobble(prisma, 'maya', 'default', { itemType: 'movie', itemId: 'tt15239678', season: null, episode: null, title: null })
  assert.equal(readLastScrobble(prisma.user.rows[0].lastScrobbleJson).title, 'Dune: Part Two')

  assert.equal(readLastScrobble(null), null)
  assert.equal(readLastScrobble('not json'), null)
  assert.equal(readLastScrobble('{"at":5}'), null)
})

test('following a show says whether a TMDb key is set; following a person does not', async () => {
  const express = require('express')
  const saved = process.env.TMDB_API_KEY
  delete process.env.TMDB_API_KEY
  const prisma = db()
  const app = express()
  app.use(express.json())
  app.use('/api/follows', require('../server/routes/follows')({ prisma, getAccountId: () => 'default' }))
  const server = app.listen(0)
  const base = `http://127.0.0.1:${server.address().port}/api/follows`
  const follow = (body) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())
  try {
    assert.equal((await follow({ kind: 'show', subjectId: 'tt11280740', name: 'Severance' })).tmdbKey, false)
    prisma.appAccount.rows[0].sync = { tmdbApiKey: 'placeholder-key' }
    assert.equal((await follow({ kind: 'show', subjectId: 'tt11280740', name: 'Severance' })).tmdbKey, true)
    assert.equal('tmdbKey' in (await follow({ kind: 'person', subjectId: '17419', name: 'Someone' })), false)
  } finally {
    server.close()
    if (saved !== undefined) process.env.TMDB_API_KEY = saved
  }
})

// ---- #27: New episodes on their own devices ----

const push = require('../server/utils/personEpisodePush')

function household() {
  const prisma = db()
  prisma.user.rows.push({ id: 'maya', accountId: 'default', episodePushJson: JSON.stringify({ on: true, muted: ['tt11280740'] }) })
  prisma.user.rows.push({ id: 'lee', accountId: 'default', episodePushJson: null })
  prisma.user.rows.push({ id: 'sam', accountId: 'other', episodePushJson: JSON.stringify({ on: true }) })
  const watch = (userId, showId, showName, at) => prisma.episodeWatchHistory.rows.push({ accountId: 'default', userId, showId, showName, poster: null, season: 1, episode: 1, watchedAt: at })
  watch('maya', 'tt14452776', 'The Bear', days(2))
  watch('maya', 'tt14452776', 'The Bear', days(9))
  watch('maya', 'tt11280740', 'Severance', days(7))
  watch('maya', 'tt5875444', 'Slow Horses', days(200)) // outside four months
  return prisma
}

test('their list is the shows they watched in the last four months, newest first, with their mutes', async () => {
  const prisma = household()
  const shows = await push.showsFor(prisma, 'default', 'maya')
  assert.deepEqual(shows.map((s) => [s.name, s.muted]), [['The Bear', false], ['Severance', true]])
  assert.deepEqual(await push.stateFor(prisma, 'default', 'maya'), { on: true, mutedNames: ['Severance'] })
  assert.deepEqual(await push.stateFor(prisma, 'default', 'lee'), { on: false, mutedNames: [] })
  await push.setMuted(prisma, 'maya', 'tt11280740', false)
  await push.setMuted(prisma, 'maya', 'tt14452776', true)
  assert.deepEqual((await push.stateFor(prisma, 'default', 'maya')).mutedNames, ['The Bear'])
  await push.setOn(prisma, 'maya', false)
  assert.equal(push.readPrefs(prisma.user.rows[0].episodePushJson).on, false)
  assert.deepEqual(push.readPrefs(prisma.user.rows[0].episodePushJson).muted, ['tt14452776'], 'turning it off keeps their mutes')
})

test('a new episode is pushed once per show per day, only to watchers who turned it on and did not mute it', async () => {
  const prisma = household()
  const sent = []
  const send = async (_p, accountId, userId, payload) => { sent.push({ accountId, userId, ...payload }) }
  const listening = await push.listeners(prisma)
  assert.deepEqual([...listening.keys()].sort(), ['maya', 'sam'])
  const ep = { accountId: 'default', showId: 'tt14452776', showName: 'The Bear', poster: null, season: 3, episode: 2, title: 'Next', watchers: ['maya', 'lee', 'sam'], today: 20000 }

  assert.equal(await push.notifyWatchers(prisma, listening, ep, { send }), 1)
  assert.deepEqual(sent.map((s) => [s.userId, s.title, s.body]), [['maya', 'New episode: The Bear', 'S3 E2 · Next is out']])
  // Another episode the same day: no second push.
  assert.equal(await push.notifyWatchers(prisma, listening, { ...ep, episode: 3 }, { send }), 0)
  // The next day: pushed again.
  assert.equal(await push.notifyWatchers(prisma, listening, { ...ep, episode: 4, today: 20001 }, { send }), 1)
  // A muted show: nothing.
  assert.equal(await push.notifyWatchers(prisma, listening, { ...ep, showId: 'tt11280740', showName: 'Severance' }, { send }), 0)
  // Turned off since the check started: nothing.
  await push.setOn(prisma, 'maya', false)
  assert.equal(await push.notifyWatchers(prisma, listening, { ...ep, today: 20005 }, { send }), 0)
  assert.equal(sent.length, 2)
})

test('the admin muting a show stops their alert but not a person’s own push', async () => {
  const prisma = household()
  prisma.mutedShow.rows.push({ accountId: 'default', showId: 'tt14452776' })
  prisma.showEpisodeAlertState.rows.push({ accountId: 'default', showId: 'tt14452776', lastSeason: 1, lastEpisode: 1 })
  prisma.episodeWatchHistory.rows.forEach((r) => { r.videoId = `${r.showId}:1:1` })

  // Stand-ins for the outside lookups, set before episodeAlerts.js is loaded.
  const notifyPath = require.resolve('../server/utils/notify')
  const notify = require(notifyPath)
  const realFetch = notify.fetchMetadata
  notify.fetchMetadata = async () => ({ title: 'The Bear', poster: null, allEpisodes: [{ season: 1, episode: 1, released: '2020-01-01T00:00:00.000Z' }, { season: 1, episode: 2, released: '2020-01-08T00:00:00.000Z', title: 'Two' }] })
  const pushPath = require.resolve('../server/utils/pushNotifications')
  const pushMod = require(pushPath)
  const realPerson = pushMod.sendPushToPerson
  const realAccount = pushMod.sendPushToAccount
  const sent = []
  pushMod.sendPushToPerson = async (_p, _a, userId, payload) => { sent.push(['person', userId, payload.body]) }
  pushMod.sendPushToAccount = async (_p, _a, payload) => { sent.push(['admin', payload.body]) }
  delete require.cache[require.resolve('../server/utils/episodeAlerts')]
  try {
    const { checkForNewEpisodes } = require('../server/utils/episodeAlerts')
    await checkForNewEpisodes(prisma)
    assert.deepEqual(sent, [['person', 'maya', 'S1 E2 · Two is out']])
    assert.equal(prisma.episodeAlert.rows.length, 0, 'no bell entry for the admin')
    assert.equal(prisma.showEpisodeAlertState.rows[0].lastEpisode, 2)
  } finally {
    notify.fetchMetadata = realFetch
    pushMod.sendPushToPerson = realPerson
    pushMod.sendPushToAccount = realAccount
    delete require.cache[require.resolve('../server/utils/episodeAlerts')]
  }
})

// ---- #26: Leave out what I've watched ----

const hide = require('../server/utils/traxHideWatched')

test('finished movies and caught-up shows leave the row; the rest stay', async () => {
  const prisma = db()
  const movies = (rows) => rows.forEach((r) => prisma.movieWatchHistory.rows.push({ accountId: 'default', userId: 'maya', ...r }))
  movies([{ itemId: 'tt-done', completed: true }, { itemId: 'tt-unknown', completed: null }, { itemId: 'tt-early', completed: false }])
  prisma.watchedMark.rows.push({ accountId: 'default', userId: 'maya', showId: 'tt-marked', season: null, episode: null })
  prisma.movieWatchHistory.rows.push({ accountId: 'default', userId: 'lee', itemId: 'tt-lee', completed: true })
  const movieDone = await hide.finishedIds(prisma, 'default', 'maya', 'movie', ['tt-done', 'tt-unknown', 'tt-early', 'tt-marked', 'tt-lee', 'tt-never'])
  assert.deepEqual([...movieDone].sort(), ['tt-done', 'tt-marked', 'tt-unknown'])

  const state = (showId, s, e) => prisma.showEpisodeAlertState.rows.push({ accountId: 'default', showId, lastSeason: s, lastEpisode: e })
  const ep = (showId, season, episode, completed = true) => prisma.episodeWatchHistory.rows.push({ accountId: 'default', userId: 'maya', showId, season, episode, completed })
  state('tt-caught', 2, 5); ep('tt-caught', 2, 5)
  state('tt-behind', 2, 5); ep('tt-behind', 2, 4)
  state('tt-stopped', 1, 3); ep('tt-stopped', 1, 3, false)
  state('tt-mark', 1, 3); ep('tt-mark', 1, 2); prisma.watchedMark.rows.push({ accountId: 'default', userId: 'maya', showId: 'tt-mark', season: 1, episode: 3 })
  state('tt-special', 1, 1); ep('tt-special', 0, 9)
  state('tt-muted', 1, 1); ep('tt-muted', 1, 1); prisma.mutedShow.rows.push({ accountId: 'default', showId: 'tt-muted' })
  ep('tt-unknown-show', 5, 5) // no state: the latest episode isn't known
  const showDone = await hide.finishedIds(prisma, 'default', 'maya', 'series', ['tt-caught', 'tt-behind', 'tt-stopped', 'tt-mark', 'tt-special', 'tt-muted', 'tt-unknown-show'])
  assert.deepEqual([...showDone].sort(), ['tt-caught', 'tt-mark'])

  // A new episode lands: the show comes back.
  prisma.showEpisodeAlertState.rows.find((r) => r.showId === 'tt-caught').lastEpisode = 6
  assert.equal((await hide.finishedIds(prisma, 'default', 'maya', 'series', ['tt-caught'])).size, 0)
})

test('the row changes only when their switch is on', async () => {
  const prisma = db()
  prisma.movieWatchHistory.rows.push({ accountId: 'default', userId: 'maya', itemId: 'tt-done', completed: true })
  const items = [{ itemId: 'tt-done' }, { itemId: 'tt-new' }]
  assert.deepEqual(await hide.filterWatchlist(prisma, 'default', 'maya', 'movie', items), items)
  await hide.setOn(prisma, 'default', 'maya', true)
  assert.equal(await hide.isOn(prisma, 'default', 'maya'), true)
  assert.equal(await hide.isOn(prisma, 'default', 'lee'), false)
  assert.deepEqual(await hide.filterWatchlist(prisma, 'default', 'maya', 'movie', items), [{ itemId: 'tt-new' }])
  assert.deepEqual(await hide.filterWatchlist(prisma, 'default', 'lee', 'movie', items), items, 'someone else still sees every title')
  await hide.setOn(prisma, 'default', 'maya', false)
  assert.deepEqual(await hide.filterWatchlist(prisma, 'default', 'maya', 'movie', items), items)
})

test('both new person columns are in both schema files', () => {
  const fs = require('fs')
  for (const f of ['schema.sqlite.prisma', 'schema.postgres.prisma']) {
    const s = fs.readFileSync(path.join(__dirname, '..', 'prisma', f), 'utf8')
    assert.match(s, /lastScrobbleJson\s+String\?/, f)
    assert.match(s, /episodePushJson\s+String\?/, f)
  }
})

test('a scrobbling app is heard on a private install with no login of its own', async () => {
  const express = require('express')
  const crypto = require('crypto')
  const { getServerKey, aesGcmEncrypt } = require('../server/utils/encryption')
  const { markKeysChanged } = require('../server/utils/apiKeyIndex')
  const key = crypto.randomBytes(16).toString('hex')
  const userKey = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('maya'), getServerKey()])).digest()
  const prisma = db()
  prisma.user.rows.push({ id: 'maya', accountId: 'default', isActive: true, apiKey: aesGcmEncrypt(userKey, key) })
  prisma.user.findMany = async () => prisma.user.rows.filter((u) => u.apiKey).map((u) => ({ id: u.id, apiKey: u.apiKey, accountId: u.accountId }))
  markKeysChanged()
  const app = express()
  app.use(express.json())
  // As index.js does when there is no login of SlickSync's own.
  app.use((req, _res, next) => { if (!req.appAccountId) { req.appAccountId = 'default'; req.appAccountIsDefault = true } next() })
  app.use('/api/scrobble', require('../server/routes/scrobble')({ prisma }))
  const server = app.listen(0)
  const url = `http://127.0.0.1:${server.address().port}/api/scrobble/start`
  try {
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ progress: 5, movie: { title: 'Dune', ids: { imdb: 'tt15239678' } } }) })
    assert.equal(ok.status, 200, 'their own key is heard')
    const bad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${'0'.repeat(32)}` }, body: JSON.stringify({ progress: 5, movie: { title: 'Dune', ids: { imdb: 'tt15239678' } } }) })
    assert.equal(bad.status, 401, 'a wrong key still is not')
  } finally {
    server.close()
    markKeysChanged()
  }
})
