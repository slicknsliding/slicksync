// Scrobbles from players that send only a TMDb or TVDB id
// (server/utils/scrobbleIds.js + routes/scrobble.js): the id is turned into
// the IMDb id with the account's TMDb key, and recorded like any other play.
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const express = require('express')
const { usableIds, imdbIdFor, forgetForTests } = require('../server/utils/scrobbleIds')
const listImport = require('../server/utils/listImport')
const discreteWatch = require('../server/utils/discreteWatch')

// A stand-in TMDb: The Matrix (movie 603, TVDB 169), Breaking Bad (tv 1396, TVDB 81189).
function fakeTmdb() {
  const calls = []
  const fn = async (url) => {
    const u = new URL(url)
    calls.push(u.pathname + (u.searchParams.get('external_source') ? `?${u.searchParams.get('external_source')}` : ''))
    const json = (body) => ({ ok: true, status: 200, json: async () => body })
    if (u.pathname === '/3/movie/603/external_ids') return json({ imdb_id: 'tt0133093' })
    if (u.pathname === '/3/tv/1396/external_ids') return json({ imdb_id: 'tt0903747' })
    if (u.pathname === '/3/movie/999/external_ids') return json({ imdb_id: null })
    if (u.pathname === '/3/find/169') return json({ movie_results: [{ id: 603 }], tv_results: [] })
    if (u.pathname === '/3/find/81189') return json({ movie_results: [], tv_results: [{ id: 1396 }] })
    if (u.pathname === '/3/movie/500/external_ids') return { ok: false, status: 503, json: async () => ({}) }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return { fn, calls }
}
const withKey = (key) => ({ resolveKey: async () => key })

test.beforeEach(() => forgetForTests())

test('which ids count', () => {
  assert.deepEqual(usableIds({ imdb: 'tt0133093', tmdb: 603, slug: 'the-matrix' }), { imdb: 'tt0133093', tmdb: 603 })
  assert.deepEqual(usableIds({ tvdb: '81189' }), { tvdb: 81189 })
  assert.equal(usableIds({ imdb: 'nope', tmdb: 0, trakt: 5 }), null)
  assert.equal(usableIds(null), null)
})

test('an IMDb id is used as it is, without a key or TMDb', async () => {
  const t = fakeTmdb()
  assert.deepEqual(await imdbIdFor(null, 'a', { imdb: 'tt1' }, 'movie', { ...withKey(null), fetch: t.fn }), { imdb: 'tt1' })
  assert.equal(t.calls.length, 0)
})

test('TMDb and TVDB numbers become IMDb ids, and are remembered', async () => {
  const t = fakeTmdb()
  const deps = { ...withKey('k'), fetch: t.fn }
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 603 }, 'movie', deps), { imdb: 'tt0133093' })
  assert.deepEqual(await imdbIdFor(null, 'a', { tvdb: 169 }, 'movie', deps), { imdb: 'tt0133093' })
  assert.deepEqual(await imdbIdFor(null, 'a', { tvdb: 81189 }, 'series', deps), { imdb: 'tt0903747' })
  const n = t.calls.length
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 603 }, 'movie', deps), { imdb: 'tt0133093' })
  assert.equal(t.calls.length, n, 'second time from memory')
})

test('a TMDb number for a show is looked up as a show, not a film', async () => {
  const t = fakeTmdb()
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 1396 }, 'series', { ...withKey('k'), fetch: t.fn }), { imdb: 'tt0903747' })
  assert.deepEqual(t.calls, ['/3/tv/1396/external_ids'])
})

test('no key, no match, and TMDb down are told apart', async () => {
  const t = fakeTmdb()
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 603 }, 'movie', { ...withKey(null), fetch: t.fn }), { imdb: null, reason: 'no-key' })
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 999 }, 'movie', { ...withKey('k'), fetch: t.fn }), { imdb: null, reason: 'not-found' })
  assert.deepEqual(await imdbIdFor(null, 'a', { tmdb: 404 }, 'movie', { ...withKey('k'), fetch: t.fn }), { imdb: null, reason: 'not-found' })
  await assert.rejects(imdbIdFor(null, 'a', { tmdb: 500 }, 'movie', { ...withKey('k'), fetch: t.fn }), /503/)
  const n = t.calls.length
  await imdbIdFor(null, 'a', { tmdb: 999 }, 'movie', { ...withKey('k'), fetch: t.fn })
  assert.equal(t.calls.length, n, 'a known miss is not asked again')
})

// The route, end to end, with the key lookup and the History writer stood in.
async function withServer(fn, { key = 'k' } = {}) {
  const t = fakeTmdb()
  const before = { fetch: global.fetch, key: listImport.resolveTmdbKeyForAccount, rec: discreteWatch.recordDiscreteWatch }
  const recorded = []
  global.fetch = t.fn
  listImport.resolveTmdbKeyForAccount = async () => key
  discreteWatch.recordDiscreteWatch = async (_p, w) => { recorded.push(w); return { ok: true } }
  const app = express()
  app.use((req, _res, next) => { req.appAccountId = 'a'; req.appUserId = 'u1'; next() })
  app.use(express.json())
  app.use('/scrobble', require('../server/routes/scrobble')({ prisma: {} }))
  const server = http.createServer(app)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path, body) => {
    const res = await before.fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  try {
    await fn(post, recorded)
  } finally {
    server.close()
    global.fetch = before.fetch
    listImport.resolveTmdbKeyForAccount = before.key
    discreteWatch.recordDiscreteWatch = before.rec
  }
}

test('a finished episode sent with only a TVDB show id lands in History under the IMDb id', async () => {
  await withServer(async (post, recorded) => {
    const r = await post('/scrobble/stop', { show: { title: 'Breaking Bad', ids: { tvdb: 81189 } }, episode: { season: 1, number: 2 }, progress: 95 })
    assert.equal(r.status, 201)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].itemId, 'tt0903747')
    assert.equal(recorded[0].itemType, 'series')
    assert.equal(recorded[0].season, 1)
    assert.equal(recorded[0].episode, 2)
  })
})

test('start and pause accept TMDb ids; a stop under 80% records nothing and asks TMDb nothing', async () => {
  await withServer(async (post, recorded) => {
    assert.equal((await post('/scrobble/start', { movie: { ids: { tmdb: 603 } }, progress: 1 })).status, 200)
    assert.equal((await post('/scrobble/pause', { movie: { ids: { tmdb: 603 } }, progress: 40 })).status, 200)
    assert.equal((await post('/scrobble/stop', { movie: { ids: { tmdb: 603 } }, progress: 40 })).status, 200)
    assert.equal(recorded.length, 0)
  })
})

test('without a TMDb key the player is told why; an IMDb id still works', async () => {
  await withServer(async (post, recorded) => {
    const r = await post('/scrobble/stop', { movie: { ids: { tmdb: 603 } }, progress: 100 })
    assert.equal(r.status, 422)
    assert.match(r.body.error_description, /TMDb key/)
    assert.equal((await post('/scrobble/stop', { movie: { ids: { imdb: 'tt0133093' } }, progress: 100 })).status, 201)
    assert.equal(recorded[0].itemId, 'tt0133093')
    assert.equal((await post('/scrobble/stop', { movie: { ids: { slug: 'x' } }, progress: 100 })).status, 400)
  }, { key: null })
})
