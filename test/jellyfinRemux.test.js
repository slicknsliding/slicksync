// Remux: a Jellyfin-compatible server that builds its titles from Stremio
// addons. It ignores the date on "mark played" and saves a title only once an
// app opens it; a plain Jellyfin must behave exactly as before.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createJellyfinProvider } = require('../server/providers/jellyfin')
const { ADAPTERS } = require('../server/utils/watchCopy/adapters')

// Each test uses its own address: whether a server is Remux is kept per address.
function fakeServer({ remux, items = {}, search = [], shows = {} }) {
  const calls = []
  const original = global.fetch
  global.fetch = async (url, init = {}) => {
    const u = new URL(url)
    const c = { method: init.method || 'GET', path: u.pathname, q: u.searchParams, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(c)
    let body = { Items: [] }
    if (c.path === '/System/Info/Public') body = remux ? { ProductName: 'Jellyfin Server', Version: '12.4.0', RemuxVersion: '0.42.0' } : { ProductName: 'Jellyfin Server', Version: '10.11.0' }
    else if (c.path === '/Items' && c.q.get('searchTerm')) body = { Items: search }
    else if (c.path.startsWith('/Items/')) body = items[c.path.slice('/Items/'.length)] || null
    else if (c.path.startsWith('/Shows/')) body = { Items: shows[c.path.split('/')[2]] || [] }
    else if (c.method === 'POST') body = undefined
    return { ok: true, status: 200, text: async () => (body === undefined ? '' : JSON.stringify(body)) }
  }
  return { calls, restore: () => { global.fetch = original } }
}
const providerAt = (serverUrl) => createJellyfinProvider({ serverUrl, token: 't', userId: 'u1', serverId: serverUrl })
const AT = Date.parse('2024-03-05T20:00:00Z')

test('Remux: a copied watched mark keeps its real date through the item\'s user data', async () => {
  const server = fakeServer({ remux: true })
  try {
    await providerAt('https://remux-a.test').setPlayedAt('m1', AT)
    const played = server.calls.find((c) => c.path === '/UserPlayedItems/m1')
    assert.equal(played.method, 'POST')
    const userData = server.calls.find((c) => c.path === '/UserItems/m1/UserData')
    assert.equal(userData.method, 'POST')
    assert.deepEqual(userData.body, { LastPlayedDate: '2024-03-05T20:00:00.000Z' })
    // After the played mark, so Remux's "now" doesn't win.
    assert.ok(server.calls.indexOf(userData) > server.calls.indexOf(played))
  } finally { server.restore() }
})

test('Remux: a watched mark with no date sends no user data', async () => {
  const server = fakeServer({ remux: true })
  try {
    await providerAt('https://remux-b.test').setPlayedAt('m1', null)
    assert.equal(server.calls.some((c) => c.path.includes('/UserData')), false)
  } finally { server.restore() }
})

test('plain Jellyfin: the date goes on the played mark only, as before', async () => {
  const server = fakeServer({ remux: false })
  try {
    await providerAt('https://jf-a.test').setPlayedAt('m1', AT)
    const played = server.calls.find((c) => c.path === '/UserPlayedItems/m1')
    assert.equal(played.q.get('datePlayed'), '2024-03-05T20:00:00.000Z')
    assert.equal(server.calls.some((c) => c.path.includes('/UserData')), false)
  } finally { server.restore() }
})

test('Remux: a movie nobody has opened yet is found by IMDb id and opened so Remux saves it', async () => {
  const server = fakeServer({
    remux: true,
    search: [{ Id: 'other', ProviderIds: { Imdb: 'tt0000001' } }, { Id: 'abc123', ProviderIds: { Imdb: 'tt0112471' } }],
    items: { abc123: { Id: 'abc123', Name: 'Before Sunrise' } },
  })
  try {
    const provider = providerAt('https://remux-c.test')
    assert.equal(await provider.findItem('tt0112471', 'movie'), 'abc123')
    const search = server.calls.find((c) => c.q.get('searchTerm'))
    assert.equal(search.q.get('searchTerm'), 'tt0112471')
    assert.equal(search.q.get('IncludeItemTypes'), 'Movie')
    assert.ok(server.calls.some((c) => c.path === '/Items/abc123' && c.q.get('userId') === 'u1'))
    assert.equal(await provider.openUnseenTitle('tt0112471', 'movie'), 'abc123')
    assert.equal(await provider.findsUnseenTitles(), true)
  } finally { server.restore() }
})

test('Remux: an unseen show is opened, then its episode is found', async () => {
  const server = fakeServer({
    remux: true,
    search: [{ Id: 'show1', ProviderIds: { Imdb: 'tt0098936' } }],
    items: { show1: { Id: 'show1', Name: 'Twin Peaks' } },
    shows: { show1: [{ Id: 'ep11', ParentIndexNumber: 1, IndexNumber: 1 }, { Id: 'ep12', ParentIndexNumber: 1, IndexNumber: 2 }] },
  })
  try {
    assert.equal(await providerAt('https://remux-d.test').findItem('tt0098936:1:2', 'series'), 'ep12')
    assert.equal(server.calls.find((c) => c.q.get('searchTerm')).q.get('IncludeItemTypes'), 'Series')
  } finally { server.restore() }
})

test('Remux: a search hit for another title, or a title without an IMDb id, is not taken', async () => {
  const server = fakeServer({ remux: true, search: [{ Id: 'wrong', ProviderIds: { Imdb: 'tt9999999' } }] })
  try {
    const provider = providerAt('https://remux-e.test')
    assert.equal(await provider.findItem('tt0112471', 'movie'), null)
    assert.equal(server.calls.some((c) => c.path === '/Items/wrong'), false)
    const before = server.calls.length
    assert.equal(await provider.findItem('tmdb:603', 'movie'), null)
    assert.equal(server.calls.slice(before).some((c) => c.q.get('searchTerm')), false)
  } finally { server.restore() }
})

test('plain Jellyfin: a title missing from the library is not searched for', async () => {
  const server = fakeServer({ remux: false, search: [{ Id: 'abc123', ProviderIds: { Imdb: 'tt0112471' } }] })
  try {
    const provider = providerAt('https://jf-b.test')
    assert.equal(await provider.findItem('tt0112471', 'movie'), null)
    assert.equal(await provider.openUnseenTitle('tt0112471', 'movie'), null)
    assert.equal(await provider.findsUnseenTitles(), false)
    assert.equal(server.calls.some((c) => c.q.get('searchTerm')), false)
  } finally { server.restore() }
})

test('Copy watch history to Remux: titles it hasn\'t saved yet are copied, not skipped', async () => {
  const index = new Map([['tt1', { itemId: 'm1', type: 'movie' }]])
  const remux = { titleIndex: async () => index, findsUnseenTitles: async () => true }
  const presence = await ADAPTERS.jellyfin.presence(remux)
  assert.equal(presence.isPresent({ id: 'tt1' }), true)
  assert.equal(presence.isPresent({ id: 'tt2' }), true)
  assert.equal(presence.isPresent({ id: 'tmdb:603' }), false)

  const plain = { titleIndex: async () => index, findsUnseenTitles: async () => false }
  assert.equal((await ADAPTERS.jellyfin.presence(plain)).isPresent({ id: 'tt2' }), false)

  const calls = []
  const provider = {
    titleIndex: async () => index,
    findItem: async () => { throw new Error('the index answers first') },
    openUnseenTitle: async (id) => { calls.push(['open', id]); return id === 'tt2' ? 'm2' : null },
    setPlayedAt: async (id, at) => calls.push(['played', id, at]),
  }
  const r = await ADAPTERS.jellyfin.write(provider, { profile: null }, [
    { key: 'tt1', id: 'tt1', type: 'movie', changes: { markWatched: { at: 5 } } },
    { key: 'tt2', id: 'tt2', type: 'movie', changes: { markWatched: { at: 6 } } },
    { key: 'tt3', id: 'tt3', type: 'movie', changes: { markWatched: { at: 7 } } },
  ], { index })
  assert.deepEqual(calls.filter((c) => c[0] === 'played').map((c) => c[1]).sort(), ['m1', 'm2'])
  assert.deepEqual(calls.filter((c) => c[0] === 'open').map((c) => c[1]).sort(), ['tt2', 'tt3'])
  assert.deepEqual(r.failed, [{ key: 'tt3', reason: 'Not on that server' }])
})
