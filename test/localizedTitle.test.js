// A stream named in another language is matched through TMDb's translated
// names (server/utils/localizedTitle.js). Real case Dec 2026: "Dexter
// Vzkříšení S02E06" found nothing in Cinemeta, so it kept the Czech name and no
// id, and the bell said it was streamed but not recorded.
const test = require('node:test')
const assert = require('node:assert/strict')
const { findByLocalizedName, normalizeName, _cache } = require('../server/utils/localizedTitle')

// A stand-in for TMDb: search results per query, details per id.
function fakeTmdb({ search = {}, details = {} }) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const u = new URL(url)
    let body = null
    const s = /^\/3\/search\/(movie|tv)$/.exec(u.pathname)
    const d = /^\/3\/(movie|tv)\/(\d+)$/.exec(u.pathname)
    if (s) body = { results: search[u.searchParams.get('query')] || [] }
    else if (d) body = details[d[2]] || null
    return { ok: !!body, json: async () => body }
  }
  return { fetchImpl, calls }
}

const dexterResurrection = {
  id: 259909, name: 'Dexter: Resurrection', original_name: 'Dexter: Resurrection', first_air_date: '2025-07-11',
  external_ids: { imdb_id: 'tt33043892' },
  translations: { translations: [{ iso_639_1: 'cs', data: { name: 'Dexter: Vzkříšení' } }, { iso_639_1: 'de', data: { name: 'Dexter: Resurrection' } }] },
  alternative_titles: { results: [] },
}
const dexterOriginal = {
  id: 1405, name: 'Dexter', original_name: 'Dexter', first_air_date: '2006-10-01',
  external_ids: { imdb_id: 'tt0773262' },
  translations: { translations: [{ iso_639_1: 'cs', data: { name: 'Dexter' } }] },
  alternative_titles: { results: [] },
}

test.beforeEach(() => _cache.clear())

test('a show streamed under its Czech name finds its own id', async () => {
  const tmdb = fakeTmdb({
    search: { 'Dexter  Vzkříšení': [{ id: 1405 }, { id: 259909 }] },
    details: { 1405: dexterOriginal, 259909: dexterResurrection },
  })
  const found = await findByLocalizedName('Dexter  Vzkříšení', null, 'series', 'key', tmdb.fetchImpl)
  assert.deepEqual(found, { imdbId: 'tt33043892', type: 'series', name: 'Dexter: Resurrection' })
})

test('a film needs the same year as well as the name', async () => {
  const film = (id, year, imdb) => ({ id, title: 'Example', original_title: 'Example', release_date: `${year}-05-01`, imdb_id: imdb, translations: { translations: [{ data: { title: 'Příklad' } }] }, alternative_titles: { titles: [] } })
  const tmdb = fakeTmdb({ search: { 'Příklad': [{ id: 1, release_date: '1999-05-01' }, { id: 2, release_date: '2026-05-01' }] }, details: { 1: film(1, 1999, 'tt0000001'), 2: film(2, 2026, 'tt0000002') } })
  assert.equal((await findByLocalizedName('Příklad', '2026', 'movie', 'key', tmdb.fetchImpl))?.imdbId, 'tt0000002')
  _cache.clear()
  assert.equal(await findByLocalizedName('Příklad', '2011', 'movie', 'key', tmdb.fetchImpl), null)
})

test('two titles with that exact name: no guess', async () => {
  const film = (id, imdb) => ({ id, title: `Film ${id}`, release_date: '2026-01-01', imdb_id: imdb, translations: { translations: [{ data: { title: 'Návrat' } }] }, alternative_titles: { titles: [] } })
  const tmdb = fakeTmdb({ search: { 'Návrat': [{ id: 1 }, { id: 2 }] }, details: { 1: film(1, 'tt0000001'), 2: film(2, 'tt0000002') } })
  assert.equal(await findByLocalizedName('Návrat', null, 'movie', 'key', tmdb.fetchImpl), null)
})

test('a name that is only close is not a match', async () => {
  const tmdb = fakeTmdb({ search: { 'Dexter Vzkříšení Nová krev': [{ id: 259909 }] }, details: { 259909: dexterResurrection } })
  assert.equal(await findByLocalizedName('Dexter Vzkříšení Nová krev', null, 'series', 'key', tmdb.fetchImpl), null)
})

test('no key, no lookup', async () => {
  const tmdb = fakeTmdb({})
  assert.equal(await findByLocalizedName('Dexter  Vzkříšení', null, 'series', '', tmdb.fetchImpl), null)
  assert.equal(tmdb.calls.length, 0)
})

test('the same name again is answered from what was found', async () => {
  const tmdb = fakeTmdb({ search: { 'Dexter  Vzkříšení': [{ id: 259909 }] }, details: { 259909: dexterResurrection } })
  await findByLocalizedName('Dexter  Vzkříšení', null, 'series', 'key', tmdb.fetchImpl)
  const before = tmdb.calls.length
  await findByLocalizedName('Dexter  Vzkříšení', null, 'series', 'key', tmdb.fetchImpl)
  assert.equal(tmdb.calls.length, before)
})

test('names compare by their letters in any script, accents kept', () => {
  assert.equal(normalizeName('Dexter: Vzkříšení'), normalizeName('Dexter  Vzkříšení'))
  assert.notEqual(normalizeName('Vzkříšení'), normalizeName('Vzkriseni'))
  assert.equal(normalizeName('Návrat (2026)'), 'návrat')
})
