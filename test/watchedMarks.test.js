// "Already finished" on a Continue Watching card, and the household's marks on
// episodes in the details window (server/utils/watchedMarks.js). Made-up
// shows, people and ids; Cinemeta is stubbed.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { getContinueWatching } = require('../server/utils/continueWatching')
const { markEpisodes, episodeWatchedView, markFinished } = require('../server/utils/watchedMarks')
const makeUsersRouter = require('../server/routes/users')

const MIN = 60 * 1000
const HOUR = 60 * MIN
const NOW = Date.now()
const realFetch = globalThis.fetch

// --- A small in-memory database ------------------------------------------

function matches(row, where = {}) {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k]
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(v)
      if ('gte' in cond) return new Date(v).getTime() >= new Date(cond.gte).getTime()
      if ('startsWith' in cond) return String(v).startsWith(cond.startsWith)
      if ('not' in cond) return v !== cond.not
      return false
    }
    return v === cond
  })
}
function table(rows = []) {
  let n = 0
  const t = {
    rows,
    findMany: async ({ where, orderBy } = {}) => {
      const out = rows.filter((r) => matches(r, where))
      if (orderBy) {
        const [[k, dir]] = Object.entries(orderBy)
        out.sort((a, b) => (new Date(a[k]) - new Date(b[k])) * (dir === 'desc' ? -1 : 1))
      }
      return out
    },
    findFirst: async ({ where } = {}) => rows.find((r) => matches(r, where)) || null,
    deleteMany: async ({ where } = {}) => {
      const before = rows.length
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], where)) rows.splice(i, 1)
      return { count: before - rows.length }
    },
    updateMany: async ({ where, data } = {}) => {
      const hit = rows.filter((r) => matches(r, where))
      for (const r of hit) Object.assign(r, data)
      return { count: hit.length }
    },
    upsert: async ({ where, create, update }) => {
      const [uniq] = Object.values(where)
      const found = rows.find((r) => matches(r, uniq))
      if (found) { Object.assign(found, update); return found }
      const row = { id: `row-${++n}`, ...create }
      rows.push(row)
      return row
    },
  }
  return t
}
function database({ history = [], movies = [], sessions = [], marks = [], overrides = [], people = [] } = {}) {
  return {
    appAccount: { findUnique: async () => ({ sync: '{}' }), findFirst: async () => ({ sync: '{}' }) },
    episodeWatchHistory: table(history),
    movieWatchHistory: table(movies),
    watchSession: table(sessions),
    watchedMark: table(marks),
    manualWatchOverride: table(overrides),
    dismissedContinueWatching: table([]),
    user: table(people),
  }
}

// --- Stubbed Cinemeta --------------------------------------------------------

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const aired = (n) => new Date(NOW - (30 - n) * 24 * HOUR).toISOString()
function showMeta(id, episodes, { laterOne = false } = {}) {
  const videos = []
  for (let e = 1; e <= episodes; e++) videos.push({ id: `${id}:1:${e}`, season: 1, episode: e, title: `Episode ${e}`, released: aired(e) })
  if (laterOne) videos.push({ id: `${id}:1:${episodes + 1}`, season: 1, episode: episodes + 1, title: 'Not out yet', released: new Date(NOW + 7 * 24 * HOUR).toISOString() })
  return { meta: { id, type: 'series', name: `Show ${id}`, videos } }
}
function stubCinemeta(t, metas) {
  globalThis.fetch = async (url) => {
    const m = String(url).match(/\/meta\/(series|movie)\/(tt\d+)/)
    return m && metas[m[2]] ? json(metas[m[2]]) : json({}, 404)
  }
  t.after(() => { globalThis.fetch = realFetch })
}

// One person (a Jellyfin sign-in, so no profile lookups) per account.
const person = { id: 'p1', username: 'Sam', providerType: 'jellyfin' }
let accounts = 0
const freshAccount = () => `acct-${++accounts}`
const ep = (acc, showId, e, at, extra = {}) => ({ accountId: acc, userId: 'p1', showId, showName: 'x', videoId: `${showId}:1:${e}`, season: 1, episode: e, watchedAt: new Date(at), ...extra })
const partway = (acc, showId, e, startedAt) => ({ accountId: acc, userId: 'p1', itemId: showId, videoId: `${showId}:1:${e}`, season: 1, episode: e, startTime: new Date(startedAt), lastPosition: 10 * MIN, totalDuration: 41 * MIN })
const mark = (acc, showId, e, at) => ({ id: `m-${showId}-${e}`, accountId: acc, userId: 'p1', showId, videoId: e == null ? showId : `${showId}:1:${e}`, season: e == null ? null : 1, episode: e == null ? null : e, at: new Date(at) })

// --- Continue Watching ------------------------------------------------------

test('a card stopped partway moves on to the next episode once marked finished', async (t) => {
  stubCinemeta(t, { tt9100001: showMeta('tt9100001', 6) })
  const acc = freshAccount()
  const history = [ep(acc, 'tt9100001', 2, NOW - HOUR)]
  const sessions = [partway(acc, 'tt9100001', 2, NOW - HOUR)]

  const before = await getContinueWatching(database({ history, sessions, people: [person] }), acc)
  assert.equal(before.length, 1)
  assert.equal(before[0].resume, true)
  assert.deepEqual([before[0].nextEpisode.season, before[0].nextEpisode.episode], [1, 2])

  const acc2 = freshAccount()
  const after = await getContinueWatching(database({
    history: [ep(acc2, 'tt9100001', 2, NOW - HOUR)],
    sessions: [partway(acc2, 'tt9100001', 2, NOW - HOUR)],
    marks: [mark(acc2, 'tt9100001', 2, NOW)],
    people: [person],
  }), acc2)
  assert.equal(after.length, 1)
  assert.equal(after[0].resume, false)
  assert.deepEqual([after[0].nextEpisode.season, after[0].nextEpisode.episode], [1, 3])
  assert.deepEqual(after[0].lastWatched, { season: 1, episode: 2 })
})

test('watching again after the mark wins over it', async (t) => {
  stubCinemeta(t, { tt9100002: showMeta('tt9100002', 6) })
  const acc = freshAccount()
  const cards = await getContinueWatching(database({
    history: [ep(acc, 'tt9100002', 2, NOW - 5 * MIN)],
    sessions: [partway(acc, 'tt9100002', 2, NOW - 5 * MIN)],
    marks: [mark(acc, 'tt9100002', 2, NOW - HOUR)],
    people: [person],
  }), acc)
  assert.equal(cards[0].resume, true)
  assert.equal(cards[0].nextEpisode.episode, 2)
})

test('an Up next card marked watched moves on past that episode', async (t) => {
  stubCinemeta(t, { tt9100003: showMeta('tt9100003', 6) })
  const acc = freshAccount()
  const cards = await getContinueWatching(database({
    history: [ep(acc, 'tt9100003', 2, NOW - 2 * HOUR)],
    marks: [mark(acc, 'tt9100003', 3, NOW)],
    people: [person],
  }), acc)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].resume, false)
  assert.equal(cards[0].nextEpisode.episode, 4)
})

test('marking the newest episode out takes the card away until the next one airs', async (t) => {
  stubCinemeta(t, { tt9100004: showMeta('tt9100004', 4, { laterOne: true }) })
  const acc = freshAccount()
  const cards = await getContinueWatching(database({
    history: [ep(acc, 'tt9100004', 4, NOW - HOUR)],
    sessions: [partway(acc, 'tt9100004', 4, NOW - HOUR)],
    marks: [mark(acc, 'tt9100004', 4, NOW)],
    people: [person],
  }), acc)
  assert.equal(cards.length, 0)
})

test('someone else\'s mark leaves this person\'s card alone', async (t) => {
  stubCinemeta(t, { tt9100005: showMeta('tt9100005', 6) })
  const acc = freshAccount()
  const cards = await getContinueWatching(database({
    history: [ep(acc, 'tt9100005', 2, NOW - HOUR)],
    sessions: [partway(acc, 'tt9100005', 2, NOW - HOUR)],
    marks: [{ ...mark(acc, 'tt9100005', 2, NOW), userId: 'someone-else' }],
    people: [person],
  }), acc)
  assert.equal(cards[0].resume, true)
  assert.equal(cards[0].nextEpisode.episode, 2)
})

test('a movie marked finished leaves; one played again after the mark stays', async (t) => {
  stubCinemeta(t, {
    tt9200001: { meta: { id: 'tt9200001', type: 'movie', name: 'Movie one' } },
    tt9200002: { meta: { id: 'tt9200002', type: 'movie', name: 'Movie two' } },
  })
  const acc = freshAccount()
  const movie = (id, at) => ({ accountId: acc, userId: 'p1', itemId: id, itemName: id, watchedAt: new Date(at) })
  const session = (id, at) => ({ accountId: acc, userId: 'p1', itemId: id, videoId: null, startTime: new Date(at), lastPosition: 30 * MIN, totalDuration: 100 * MIN })
  const cards = await getContinueWatching(database({
    movies: [movie('tt9200001', NOW - HOUR), movie('tt9200002', NOW - 5 * MIN)],
    sessions: [session('tt9200001', NOW - HOUR), session('tt9200002', NOW - 5 * MIN)],
    marks: [mark(acc, 'tt9200001', null, NOW), mark(acc, 'tt9200002', null, NOW - HOUR)],
    people: [person],
  }), acc)
  assert.deepEqual(cards.map((c) => c.showId), ['tt9200002'])
})

// --- The household's episode marks ------------------------------------------

test('episode marks: kept only where they differ from what history and people\'s marks say', async () => {
  const db = database({
    history: [ep('a', 'tt9300001', 1, NOW), ep('a', 'tt9300001', 2, NOW)],
    marks: [mark('a', 'tt9300001', 3, NOW)],
  })
  // Watched: 1 and 2 by history, 3 by someone's own mark, 4 not at all.
  const view1 = await episodeWatchedView(db, 'a', 'tt9300001')
  assert.deepEqual([1, 2, 3, 4].map((e) => view1.watched(1, e)), [true, true, true, false])

  // Marking 1-4 watched stores a mark for 4 only.
  await markEpisodes(db, 'a', 'tt9300001', [1, 2, 3, 4].map((episode) => ({ season: 1, episode })), true)
  assert.deepEqual(db.manualWatchOverride.rows.map((o) => [o.itemId, o.watched]), [['tt9300001:1:4', true]])
  const view2 = await episodeWatchedView(db, 'a', 'tt9300001')
  assert.equal(view2.watched(1, 4), true)

  // Not watched: 2 is in history, so it is marked; 3 loses the person's own
  // mark (their card goes back); 4's mark is simply taken away.
  await markEpisodes(db, 'a', 'tt9300001', [2, 3, 4].map((episode) => ({ season: 1, episode })), false)
  assert.deepEqual(db.manualWatchOverride.rows.map((o) => [o.itemId, o.watched]), [['tt9300001:1:2', false]])
  assert.equal(db.watchedMark.rows.length, 0)
  const view3 = await episodeWatchedView(db, 'a', 'tt9300001')
  assert.deepEqual([1, 2, 3, 4].map((e) => view3.watched(1, e)), [true, false, false, false])
  // History itself is never touched.
  assert.equal(db.episodeWatchHistory.rows.length, 2)

  // Watched again: the mark on 2 goes, history shows through.
  await markEpisodes(db, 'a', 'tt9300001', [{ season: 1, episode: 2 }], true)
  assert.equal(db.manualWatchOverride.rows.length, 0)
})

test('a show\'s marks never touch another show that shares the start of its id', async () => {
  const db = database({ overrides: [{ accountId: 'a', itemId: 'tt93000011:1:1', watched: true }] })
  const view = await episodeWatchedView(db, 'a', 'tt9300001')
  assert.equal(view.watched(1, 1), false)
})

test('marking a title finished twice keeps one mark, with the newer time', async () => {
  const db = database()
  await markFinished(db, 'a', { userId: 'p1', showId: 'tt9400001', season: 2, episode: 6, at: new Date(NOW - HOUR) })
  await markFinished(db, 'a', { userId: 'p1', showId: 'tt9400001', season: 2, episode: 6, at: new Date(NOW) })
  assert.equal(db.watchedMark.rows.length, 1)
  assert.equal(db.watchedMark.rows[0].videoId, 'tt9400001:2:6')
  assert.equal(new Date(db.watchedMark.rows[0].at).getTime(), NOW)
  await markFinished(db, 'a', { userId: 'p1', showId: 'tt9400002' })
  assert.equal(db.watchedMark.rows[1].videoId, 'tt9400002')
  assert.equal(db.watchedMark.rows[1].season, null)
})

// --- The routes ---------------------------------------------------------------

async function serve(t, db) {
  const app = express()
  app.use(express.json())
  const pass = (v) => v
  app.use('/api/users', makeUsersRouter({ prisma: db, getAccountId: () => 'acc-r', decrypt: pass, encrypt: pass }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }))
  const base = `http://127.0.0.1:${server.address().port}/api/users`
  return {
    get: async (path) => { const r = await realFetch(base + path); return { status: r.status, body: await r.json() } },
    post: async (path, body) => {
      const r = await realFetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: r.status, body: await r.json() }
    },
  }
}

test('finished: only for someone in this account, with whole episode numbers', async (t) => {
  const db = database({ people: [{ id: 'p1', accountId: 'acc-r' }, { id: 'p9', accountId: 'other' }] })
  const api = await serve(t, db)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p9', showId: 'tt9500001', season: 1, episode: 2 })).status, 404)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500001', season: 1 })).status, 400)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500001', season: 1, episode: 1.5 })).status, 400)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p1' })).status, 400)
  assert.equal(db.watchedMark.rows.length, 0)

  const ok = await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500001', season: 1, episode: 2 })
  assert.equal(ok.status, 200)
  assert.deepEqual(db.watchedMark.rows.map((m) => [m.accountId, m.userId, m.videoId]), [['acc-r', 'p1', 'tt9500001:1:2']])
  const movie = await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500002' })
  assert.equal(movie.status, 200)
  assert.equal(db.watchedMark.rows[1].videoId, 'tt9500002')
})

test('Undo takes back only that click: the mark goes, or an earlier one comes back', async (t) => {
  const earlier = new Date(NOW - 5 * HOUR)
  const db = database({
    people: [{ id: 'p1', accountId: 'acc-r' }, { id: 'p2', accountId: 'acc-r' }],
    marks: [
      { accountId: 'acc-r', userId: 'p1', showId: 'tt9500003', videoId: 'tt9500003:1:4', season: 1, episode: 4, at: earlier },
      { accountId: 'acc-r', userId: 'p2', showId: 'tt9500001', videoId: 'tt9500001:1:2', season: 1, episode: 2, at: earlier },
    ],
  })
  const api = await serve(t, db)
  const fresh = await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500001', season: 1, episode: 2 })
  assert.equal(fresh.body.previousAt, null)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500001', season: 1, episode: 2, undo: true })).status, 200)
  assert.equal(db.watchedMark.rows.some((m) => m.userId === 'p1' && m.videoId === 'tt9500001:1:2'), false)
  // Someone else's mark on the same episode stays.
  assert.equal(db.watchedMark.rows.some((m) => m.userId === 'p2' && m.videoId === 'tt9500001:1:2'), true)

  // Marked again over an earlier mark: Undo puts the earlier time back.
  const again = await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500003', season: 1, episode: 4 })
  assert.equal(again.body.previousAt, earlier.toISOString())
  await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500003', season: 1, episode: 4, undo: true, previousAt: again.body.previousAt })
  const back = db.watchedMark.rows.find((m) => m.userId === 'p1' && m.videoId === 'tt9500003:1:4')
  assert.equal(new Date(back.at).getTime(), earlier.getTime())

  // A movie, and someone outside the account is refused.
  await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500002' })
  await api.post('/continue-watching/finished', { userId: 'p1', showId: 'tt9500002', undo: true })
  assert.equal(db.watchedMark.rows.some((m) => m.videoId === 'tt9500002'), false)
  assert.equal((await api.post('/continue-watching/finished', { userId: 'p9', showId: 'tt9500001', season: 1, episode: 2, undo: true })).status, 404)
})

test('the episode list shows marks, and the mark route checks what it is given', async (t) => {
  stubCinemeta(t, { tt9600001: showMeta('tt9600001', 4) })
  const db = database({ history: [ep('acc-r', 'tt9600001', 1, NOW)] })
  const api = await serve(t, db)
  assert.equal((await api.post('/media-episodes/mark', { itemId: 'nope', episodes: [{ season: 1, episode: 1 }], watched: true })).status, 400)
  assert.equal((await api.post('/media-episodes/mark', { itemId: 'tt9600001', episodes: [], watched: true })).status, 400)
  assert.equal((await api.post('/media-episodes/mark', { itemId: 'tt9600001', episodes: [{ season: 1 }], watched: true })).status, 400)
  assert.equal((await api.post('/media-episodes/mark', { itemId: 'tt9600001', episodes: [{ season: 1, episode: 1 }], watched: 'yes' })).status, 400)

  const r = await api.post('/media-episodes/mark', { itemId: 'tt9600001', episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 1, episode: 3 }], watched: true })
  assert.equal(r.status, 200)
  await api.post('/media-episodes/mark', { itemId: 'tt9600001', episodes: [{ season: 1, episode: 1 }], watched: false })
  const list = await api.get('/media-episodes?itemId=tt9600001')
  assert.equal(list.status, 200)
  const [s1] = list.body.seasons
  assert.deepEqual(s1.episodes.map((e) => e.watched), [false, true, true, false])
  assert.equal(s1.watchedCount, 2)
})
