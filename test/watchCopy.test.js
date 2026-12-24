// Copy watch history (server/utils/watchCopy): Stremio's watched bits, the
// never-backwards plan, each provider's write and undo, and a whole run.
const test = require('node:test')
const assert = require('node:assert/strict')
const zlib = require('zlib')
const bits = require('../server/utils/watchCopy/stremioWatched')
const { plan, planTitle } = require('../server/utils/watchCopy/plan')
const { ADAPTERS, forgetForTests } = require('../server/utils/watchCopy/adapters')
const watchCopy = require('../server/utils/watchCopy')

const SHOW = 'tt25274446'
const videos = (show, seasons) => seasons.flatMap(([s, n]) => Array.from({ length: n }, (_, i) => ({ id: `${show}:${s}:${i + 1}`, season: s, episode: i + 1 })))

function title(id, type, extra = {}) {
  return { id, type, name: id, poster: null, watchedAt: null, episodes: new Map(), resume: null, inLibrary: false, lastActivity: 1000, ...extra }
}

test('reads a real Stremio watched field: S1 1-9 and S2 1-5', () => {
  const ids = bits.orderVideos(videos(SHOW, [[1, 9], [2, 8]]))
  const watched = bits.readWatched(`${SHOW}:2:5:14:eJz7b8/AAAAEvQE/`, ids)
  assert.equal(watched.size, 14)
  assert.ok(watched.has(`${SHOW}:2:5`))
  assert.ok(!watched.has(`${SHOW}:2:6`))
})

test('a written field reads back the same, and survives a special added in front', () => {
  const ids = bits.orderVideos(videos(SHOW, [[1, 9], [2, 8]]))
  const want = new Set([`${SHOW}:1:1`, `${SHOW}:1:3`, `${SHOW}:2:2`])
  const field = bits.writeWatched(want, ids)
  assert.match(field, new RegExp(`^${SHOW}:2:2:11:`))
  assert.deepEqual([...bits.readWatched(field, ids)].sort(), [...want].sort())
  // Cinemeta later lists a special (season 0 sorts first): the anchor shifts the bits.
  const withSpecial = bits.orderVideos([{ id: `${SHOW}:0:1`, season: 0, episode: 1 }, ...videos(SHOW, [[1, 9], [2, 8]])])
  assert.deepEqual([...bits.readWatched(field, withSpecial)].sort(), [...want].sort())
})

test('bits are least-significant first, as stremio-core packs them', () => {
  const ids = ['a:1:1', 'a:1:2', 'a:1:3']
  const field = bits.writeWatched(['a:1:1', 'a:1:3'], ids)
  const packed = field.split(':').pop()
  assert.deepEqual([...zlib.inflateSync(Buffer.from(packed, 'base64'))], [0b101])
})

test('nothing watched writes no field', () => {
  assert.equal(bits.writeWatched([], ['a:1:1']), null)
})

test('plan: copies what is missing, keeps what is further along, never goes back', () => {
  const src = new Map([
    ['tt1', title('tt1', 'movie', { watchedAt: 5 })],
    ['tt2', title('tt2', 'series', { episodes: new Map([['1:1', 1], ['1:2', 2]]), resume: { season: 1, episode: 3, position: 600000, duration: 2400000, at: 3 } })],
    ['tt3', title('tt3', 'movie', { resume: { position: 100000, duration: 6000000, at: 4 } })],
    ['tt4', title('tt4', 'movie', { watchedAt: 9 })],
  ])
  const dst = new Map([
    ['tt2', title('tt2', 'series', { episodes: new Map([['1:1', 1]]) })],
    ['tt3', title('tt3', 'movie', { watchedAt: 7 })],
    ['tt4', title('tt4', 'movie', { watchedAt: 8 })],
  ])
  const out = plan(src, dst, {})
  const by = Object.fromEntries(out.items.map((i) => [i.key, i]))
  assert.equal(by.tt1.outcome, 'copy')
  assert.deepEqual(by.tt1.changes.markWatched, { at: 5 })
  assert.equal(by.tt2.outcome, 'copy')
  assert.deepEqual(by.tt2.changes.addEpisodes, [{ season: 1, episode: 2, at: 2 }])
  assert.equal(by.tt2.changes.resume.episode, 3)
  assert.equal(by.tt3.outcome, 'further')
  assert.equal(by.tt4.outcome, 'there')
  assert.deepEqual(out.totals, { found: 4, copy: 2, there: 1, further: 1, match: 0, missing: 0 })
})

test('plan: a resume point behind the destination is kept', () => {
  const src = title('tt2', 'series', { resume: { season: 1, episode: 2, position: 1, duration: 10, at: 1 } })
  const dst = title('tt2', 'series', { episodes: new Map([['1:4', 1]]) })
  assert.equal(planTitle(src, dst, {}).outcome, 'further')
})

test('plan: the same state on both sides is "already there", not "further along"', () => {
  const same = () => title('tt2', 'series', { episodes: new Map([['1:1', 1], ['1:8', 2]]), resume: { season: 1, episode: 3, position: 5, duration: 10, at: 1 } })
  assert.equal(planTitle(same(), same(), {}).outcome, 'there')
  const playing = () => title('tt3', 'series', { resume: { season: 2, episode: 1, position: 5, duration: 10, at: 1 } })
  assert.equal(planTitle(playing(), playing(), {}).outcome, 'there')
  const film = () => title('tt4', 'movie', { resume: { position: 5, duration: 100, at: 1 } })
  assert.equal(planTitle(film(), film(), {}).outcome, 'there')
})

test('plan: whole-show marks (Nuvio, live channels) copy', () => {
  const src = title('streamed:x', 'series', { watchedAt: 9 })
  assert.deepEqual(planTitle(src, null, {}).changes, { markWatched: { at: 9 } })
  assert.equal(planTitle(src, title('streamed:x', 'series', { watchedAt: 1 }), {}).outcome, 'there')
})

test('plan: with resume points off, a title that only has one is left out (not "already there")', () => {
  const src = new Map([
    ['tt1', title('tt1', 'movie', { resume: { position: 5, duration: 100, at: 1 } })],
    ['tt2', title('tt2', 'movie', { watchedAt: 3 })],
  ])
  const out = plan(src, new Map(), { resume: false })
  assert.deepEqual(out.items.map((i) => [i.key, i.outcome]), [['tt2', 'copy']])
})

test('plan: "Since" leaves older history out, and titles with no id need a match', () => {
  const src = new Map([
    ['tt1', title('tt1', 'movie', { watchedAt: 50, lastActivity: 50 })],
    ['tt2', title('tt2', 'movie', { watchedAt: 500, lastActivity: 500 })],
    ['name:x', title(null, 'movie', { name: 'X', watchedAt: 600, lastActivity: 600 })],
  ])
  const out = plan(src, new Map(), { sinceMs: 100 })
  assert.deepEqual(out.items.map((i) => [i.key, i.outcome]), [['name:x', 'match'], ['tt2', 'copy']])
})

test('plan: a real Jellyfin missing the title says so instead of copying', () => {
  const src = new Map([['tt1', title('tt1', 'movie', { watchedAt: 1 })]])
  const out = plan(src, new Map(), {}, { isPresent: () => false })
  assert.equal(out.items[0].outcome, 'missing')
})

test('Stremio write: marks episodes in the packed field and a movie watched; undo puts it back', async () => {
  forgetForTests()
  const fetch = async () => ({ ok: true, json: async () => ({ meta: { videos: videos(SHOW, [[1, 3]]) } }) })
  const library = [{ _id: SHOW, type: 'series', name: 'Show', removed: false, temp: false, _mtime: 'old', state: { watched: null, lastWatched: '2026-01-01T00:00:00Z' } }]
  const puts = []
  const provider = {
    getLibrary: async () => library,
    addLibraryItem: async (changes) => {
      puts.push(...changes)
      for (const c of changes) { const i = library.findIndex((x) => x._id === c._id); if (i >= 0) library[i] = c; else library.push(c) }
    },
  }
  const read = await ADAPTERS.stremio.read(provider, null, { fetch })
  const items = [
    { key: SHOW, id: SHOW, type: 'series', name: 'Show', changes: { addEpisodes: [{ season: 1, episode: 1, at: 0 }, { season: 1, episode: 2, at: 0 }] } },
    { key: 'tt9', id: 'tt9', type: 'movie', name: 'Film', changes: { markWatched: { at: Date.parse('2026-02-01T00:00:00Z') } } },
  ]
  const result = await ADAPTERS.stremio.write(provider, read, items, { fetch, now: Date.parse('2026-03-01T00:00:00Z') })
  assert.equal(result.written, 2)
  const show = library.find((x) => x._id === SHOW)
  assert.deepEqual([...bits.readWatched(show.state.watched, bits.orderVideos(videos(SHOW, [[1, 3]])))].sort(), [`${SHOW}:1:1`, `${SHOW}:1:2`])
  const film = library.find((x) => x._id === 'tt9')
  assert.equal(film.state.flaggedWatched, 1)
  assert.equal(film.removed, true) // history only - not added to their library
  const undone = await ADAPTERS.stremio.undo(provider, result.undo, { now: Date.parse('2026-03-02T00:00:00Z') })
  assert.equal(undone.restored, 2)
  assert.equal(library.find((x) => x._id === SHOW).state.watched, null)
  assert.equal(library.find((x) => x._id === 'tt9').state.flaggedWatched, 0)
  // Stremio has no delete: the item the copy made is left as type "other", which every Stremio app skips.
  assert.equal(library.find((x) => x._id === 'tt9').type, 'other')
  assert.equal(library.find((x) => x._id === SHOW).type, 'series', 'an item that existed before keeps its own type')
  // Copying that title again writes a normal item over it.
  const read2 = await ADAPTERS.stremio.read(provider, null, { fetch })
  assert.equal(read2.state.has('tt9'), false)
  await ADAPTERS.stremio.write(provider, read2, [items[1]], { fetch, now: Date.parse('2026-03-03T00:00:00Z') })
  assert.equal(library.find((x) => x._id === 'tt9').type, 'movie')
  assert.equal(library.find((x) => x._id === 'tt9').state.flaggedWatched, 1)
})

test('Stremio undo leaves a title alone when it changed after the copy', async () => {
  const library = [{ _id: 'tt9', type: 'movie', _mtime: 'later', state: {} }]
  const provider = { getLibrary: async () => library, addLibraryItem: async () => { throw new Error('should not write') } }
  const r = await ADAPTERS.stremio.undo(provider, { items: [{ id: 'tt9', before: null, mtime: 'copy' }] })
  assert.deepEqual(r, { restored: 0, kept: 1 })
})

test('Stremio: an item it holds as another kind (a live channel is "tv") is not read, and nothing is written in its place', async () => {
  const now = Date.parse('2026-06-10T12:00:00Z')
  const noList = async () => { throw new Error('nothing here asks for an episode list') }
  const channel = (extra = {}) => ({
    _id: 'tvchan:abc', type: 'tv', name: 'News 24', poster: 'p.png', posterShape: 'landscape', removed: false, temp: false,
    _ctime: '2026-01-01T00:00:00.000Z', _mtime: '2026-06-01T00:00:00.000Z',
    state: { lastWatched: '2026-06-01T00:00:00.000Z', timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false },
    behaviorHints: { defaultVideoId: 'tvchan:abc', featuredVideoId: null, hasScheduledVideos: false },
    ...extra,
  })
  const arriving = {
    'marked watched as a whole': { markWatched: { at: now - 60000 } },
    'a stopping point': { resume: { season: 1, episode: 1, position: 600000, duration: 1800000, at: now - 60000 } },
    'a finished episode': { addEpisodes: [{ season: 1, episode: 1, at: now - 60000 }] },
    'added to the library': { addLibrary: true },
  }
  const copy = async (library, changes) => {
    const puts = []
    const provider = { getLibrary: async () => library, addLibraryItem: async (c) => { puts.push(...c) } }
    const read = await ADAPTERS.stremio.read(provider, null, { fetch: noList })
    const r = await ADAPTERS.stremio.write(provider, read, [{ key: 'tvchan:abc', id: 'tvchan:abc', type: 'series', name: 'News 24', changes }], { now, fetch: noList })
    return { read, r, puts }
  }
  for (const held of [channel(), channel({ removed: true }), channel({ type: 'channel' }), channel({ type: 'other' }), channel({ type: 'other', removed: true, temp: true })]) {
    for (const [what, changes] of Object.entries(arriving)) {
      const say = `${held.type}${held.removed ? ', not in the library' : ''}: ${what}`
      const { read, r, puts } = await copy([held], changes)
      assert.deepEqual([read.state.has('tvchan:abc'), read.raw.has('tvchan:abc')], [false, false], say)
      assert.deepEqual(puts, [], say)
      assert.deepEqual([r.written, r.failed, r.missed, r.skipped, r.undo.items], [0, [], [], ['tvchan:abc'], []], say)
    }
  }
  // One Stremio doesn't hold at all is new there, as before. So is what an
  // undone copy left behind: type "other", out of the library.
  for (const library of [[], [channel({ type: 'other', removed: true, poster: '' })]]) {
    const { puts } = await copy(library, arriving['marked watched as a whole'])
    assert.deepEqual(puts.map((i) => [i._id, i.type, i.removed, i.state.flaggedWatched]), [['tvchan:abc', 'series', true, 1]])
  }
})

test('Nuvio: read per profile, write upserts with real dates, undo deletes by key', async () => {
  const calls = []
  const provider = {
    getWatchState: async (p) => ({
      watched: [{ content_id: 'tt5', content_type: 'series', title: 'Show', season: 1, episode: 1, watched_at: 10 }],
      progress: [{ content_id: 'tt6', content_type: 'movie', video_id: 'tt6', position: 1000, duration: 10000, last_watched: 20 }],
      library: [{ content_id: 'tt7', content_type: 'movie', name: 'Saved' }],
      profile: p,
    }),
    pushWatchedItems: async (p, items) => calls.push(['watched', p, items]),
    pushWatchProgress: async (p, items) => calls.push(['progress', p, items]),
    pushLibraryItems: async (p, items) => calls.push(['library', p, items]),
    deleteWatchedItems: async (p, keys) => calls.push(['-watched', p, keys]),
    deleteWatchProgress: async (p, keys) => calls.push(['-progress', p, keys]),
    deleteLibraryItems: async (p, keys) => calls.push(['-library', p, keys]),
  }
  const read = await ADAPTERS.nuvio.read(provider, '2')
  assert.equal(read.profileId, 2)
  assert.ok(read.state.get('tt5').episodes.has('1:1'))
  assert.equal(read.state.get('tt6').resume.position, 1000)
  assert.equal(read.state.get('tt7').inLibrary, true)
  const r = await ADAPTERS.nuvio.write(provider, read, [
    { key: 'tt5', id: 'tt5', type: 'series', name: 'Show', changes: { addEpisodes: [{ season: 1, episode: 2, at: 99 }], resume: { season: 1, episode: 3, position: 5, duration: 50, at: 100 } } },
    { key: 'tt8', id: 'tt8', type: 'movie', name: 'Film', changes: { markWatched: { at: 77 }, addLibrary: true } },
  ], { now: 1000 })
  const watched = calls.find((c) => c[0] === 'watched')
  assert.equal(watched[1], 2)
  assert.deepEqual(watched[2].map((w) => [w.content_id, w.season, w.episode, w.watched_at]), [['tt5', 1, 2, 99], ['tt8', null, null, 77]])
  const pushes = calls.filter((c) => c[0] === 'progress')
  assert.equal(pushes[0][2][0].progress_key, 'tt5_s1e3')
  assert.equal(pushes[0][2][0].last_watched, 100)
  // Nuvio refused it (it isn't there on read-back), so it goes again dated now.
  assert.equal(pushes.length, 2)
  assert.equal(pushes[1][2][0].last_watched, 1000)
  await ADAPTERS.nuvio.undo(provider, r.undo)
  assert.deepEqual(calls.find((c) => c[0] === '-progress')[2], ['tt5_s1e3'])
  assert.deepEqual(calls.find((c) => c[0] === '-library')[2], [{ content_id: 'tt8', content_type: 'movie' }])
})

test('Jellyfin write: played on the real date per episode, a profile kept, undo unmarks', async () => {
  const calls = []
  const provider = {
    titleIndex: async () => null,
    findItem: async (id) => (id === 'tt5' ? 'series5' : id === 'tt8' ? 'movie8' : null),
    episodesOf: async () => [{ itemId: 'e1', season: 1, episode: 1 }, { itemId: 'e2', season: 1, episode: 2 }],
    setPlayedAt: async (id, at, profile) => calls.push(['played', id, at, profile]),
    setPosition: async (id, pos, profile) => calls.push(['pos', id, pos, profile]),
    setPlayed: async (id, played, profile) => calls.push(['unplayed', id, played, profile]),
  }
  const r = await ADAPTERS.jellyfin.write(provider, { profile: 'Sam' }, [
    { key: 'tt5', id: 'tt5', type: 'series', changes: { addEpisodes: [{ season: 1, episode: 2, at: 42 }], resume: { season: 1, episode: 1, position: 9, at: 1 } } },
    { key: 'tt8', id: 'tt8', type: 'movie', changes: { markWatched: { at: 7 } } },
    { key: 'tt0', id: 'tt0', type: 'movie', changes: { markWatched: { at: 7 } } },
  ])
  assert.ok(calls.some((c) => c[0] === 'played' && c[1] === 'e2' && c[2] === 42 && c[3] === 'Sam'))
  assert.ok(calls.some((c) => c[0] === 'played' && c[1] === 'movie8'))
  assert.ok(calls.some((c) => c[0] === 'pos' && c[1] === 'e1' && c[2] === 9))
  assert.deepEqual(r.failed.map((f) => f.key), ['tt0'])
  await ADAPTERS.jellyfin.undo(provider, r.undo)
  assert.ok(calls.some((c) => c[0] === 'unplayed' && c[1] === 'e2' && c[2] === false && c[3] === 'Sam'))
})

test('Jellyfin write: a special the server has finished, or is as far into, is left as it is', async () => {
  const calls = []
  const provider = {
    titleIndex: async () => null,
    findItem: async () => 'series5',
    episodesOf: async () => [...[1, 2, 3, 4].map((e) => ({ itemId: `s${e}`, season: 0, episode: e })), { itemId: 'e1', season: 1, episode: 1 }],
    setPosition: async (id, pos) => calls.push([id, pos]),
  }
  // What the server held before the copy: 0 is finished, above 0 a position.
  const read = { profile: null, positions: new Map([['s1', 0], ['s2', 900], ['s3', 500], ['s4', 100], ['e1', 900]]) }
  const stop = (key, season, episode) => ({ key, id: 'tt5', type: 'series', changes: { resume: { season, episode, position: 500, at: 1 } } })
  const r = await ADAPTERS.jellyfin.write(provider, read, [stop('finished', 0, 1), stop('further', 0, 2), stop('same', 0, 3), stop('behind', 0, 4), stop('new', 0, 5), stop('regular', 1, 1)])
  // The plan decides for an episode of a season, as ever: only a special is looked up here.
  assert.deepEqual(calls.sort(), [['e1', 500], ['s4', 500]])
  assert.deepEqual(r.skipped.sort(), ['finished', 'further', 'same'])
  assert.deepEqual(r.missed, [{ key: 'new', season: 0, episode: 5 }])
  assert.deepEqual(r.failed, [])
  assert.deepEqual(r.undo.positions.map((p) => [p.itemId, p.before, p.set]).sort(), [['e1', 900, 500], ['s4', 100, 500]])
})

test('another person can be either side: "<id>|<side>", scoped to the account', async () => {
  watchCopy.forgetForTests()
  const people = {
    u1: { id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 },
    u2: { id: 'u2', accountId: 'acc', username: 'Sam', providerType: 'stremio', stremioAuthKey: 'k' },
    x9: { id: 'x9', accountId: 'other', username: 'Stranger', providerType: 'stremio', stremioAuthKey: 'k' },
  }
  const library = []
  const stremioProvider = { getLibrary: async () => library, addLibraryItem: async (c) => library.push(...c) }
  const nuvioProvider = { getWatchState: async () => ({ watched: [{ content_id: 'tt8', content_type: 'movie', title: 'Film', watched_at: 5 }], progress: [], library: [] }) }
  const runs = []
  const prisma = {
    user: {
      findFirst: async ({ where }) => { const u = people[where.id]; return u && u.accountId === where.accountId ? u : null },
      findMany: async ({ where }) => Object.values(people).filter((u) => u.accountId === where.accountId && u.id !== where.id.not),
    },
    userProviderCredential: { findMany: async () => [] },
    watchCopyRun: { create: async ({ data }) => { const r = { id: 'r1', state: 'done', createdAt: new Date(), ...data }; runs.push(r); return r } },
  }
  const deps = { createProvider: (row) => (row.providerType === 'nuvio' ? nuvioProvider : stremioProvider), decrypt: (t) => t, wait: true }
  const others = await watchCopy.others(prisma, 'acc', 'u1')
  assert.deepEqual(others.map((o) => [o.side, o.name, o.person.username]), [['u2|stremio', 'Stremio', 'Sam']])
  const job = await watchCopy.run(prisma, deps, 'acc', 'u1', { from: 'nuvio:1', to: 'u2|stremio' })
  assert.equal(job.state, 'done')
  assert.equal(library[0]._id, 'tt8')
  assert.equal(runs[0].toSide, 'u2|stremio')
  // Someone from another account is never reachable.
  await assert.rejects(watchCopy.preview(prisma, deps, 'acc', 'u1', { from: 'x9|stremio', to: 'nuvio:1' }), /Person not found/)
})

test('Jellyfin read: a title with no ids keeps what was watched, so it can be matched', async () => {
  const provider = { watchState: async () => [
    { itemId: 'a', type: 'movie', id: null, name: 'Mystery Film', played: true, playedAt: 7, positionMs: 0 },
    { itemId: 'b', type: 'episode', id: null, seriesName: 'Mystery Show', season: 1, episode: 2, played: true, playedAt: 8, positionMs: 0 },
  ] }
  const { state } = await ADAPTERS.jellyfin.read(provider, null)
  assert.equal(state.get('name:mystery film').watchedAt, 7)
  assert.ok(state.get('name:mystery show').episodes.has('1:2'))
  const out = plan(state, new Map(), {})
  assert.deepEqual(out.items.map((i) => i.outcome), ['match', 'match'])
})

test('a sign-in that stopped working is named in plain words', async () => {
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Mia', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', providerType: 'stremio', stremioAuthKey: 'k' }] },
  }
  const expired = Object.assign(new Error('Provider authentication expired'), { code: 'PROVIDER_AUTH_EXPIRED' })
  const deps = { createProvider: (row) => (row.providerType === 'nuvio' ? { getWatchState: async () => { throw expired } } : { getLibrary: async () => [] }) }
  await assert.rejects(watchCopy.preview(prisma, deps, 'acc', 'u1', { from: 'stremio', to: 'nuvio:1' }), /Mia’s Nuvio sign-in needs reconnecting/)
})

test('AIOStreams/AIOMetadata: finished = a dated stop at the runtime; refused writes are sent again', async () => {
  const calls = []
  let landed = false
  const provider = {
    serverKind: 'aiostreams',
    titleIndex: async () => null,
    findItem: async () => 'm1',
    runtimeMs: async () => 7200000,
    setPosition: async (id, pos, profile, at) => calls.push(['pos', id, pos, at]),
    setPlayedAt: async (id, at) => { calls.push(['played', id, at]); landed = true },
    watchState: async () => [{ itemId: 'm1', played: landed, positionMs: 0 }],
  }
  await ADAPTERS.jellyfin.write(provider, { profile: null }, [{ key: 'tt1', id: 'tt1', type: 'movie', changes: { markWatched: { at: 42 } } }])
  assert.deepEqual(calls[0], ['pos', 'm1', 7200000, 42])
  // The server kept the newer activity it had (not played): sent again, dated now.
  assert.deepEqual(calls[1], ['played', 'm1', null])
})

test('AIOMetadata: finished is marked played directly (it keeps no date and a stop at the end stays a resume point)', async () => {
  const calls = []
  const provider = {
    serverKind: 'aiometadata',
    titleIndex: async () => null,
    findItem: async () => 'm1',
    runtimeMs: async () => 7200000,
    setPosition: async (...a) => calls.push(['pos', ...a]),
    setPlayedAt: async (id, at) => calls.push(['played', id, at]),
    watchState: async () => [{ itemId: 'm1', played: true, positionMs: 0 }],
  }
  await ADAPTERS.jellyfin.write(provider, { profile: null }, [{ key: 'tt1', id: 'tt1', type: 'movie', changes: { markWatched: { at: 42 } } }])
  assert.deepEqual(calls, [['played', 'm1', 42]])
})

test('Jellyfin-type read: stopped in the last tenth counts as finished', async () => {
  const provider = { watchState: async () => [{ itemId: 'a', type: 'movie', id: 'tt1', name: 'Film', played: false, playedAt: 5, positionMs: 95, durationMs: 100 }] }
  const { state } = await ADAPTERS.jellyfin.read(provider, null)
  assert.equal(state.get('tt1').watchedAt, 5)
  assert.equal(state.get('tt1').resume, null)
})

test('a whole run: Nuvio profile to Stremio, saved for undo, then undone', async () => {
  watchCopy.forgetForTests()
  forgetForTests()
  const runs = []
  const library = []
  const stremioProvider = {
    getLibrary: async () => library,
    addLibraryItem: async (changes) => { for (const c of changes) { const i = library.findIndex((x) => x._id === c._id); if (i >= 0) library[i] = c; else library.push(c) } },
  }
  const nuvioProvider = {
    getProfiles: async () => [{ profile_index: 1, name: 'Living room' }, { profile_index: 2, name: 'Kids' }],
    getWatchState: async () => ({ watched: [{ content_id: 'tt8', content_type: 'movie', title: 'Film', watched_at: 5 }], progress: [], library: [] }),
  }
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Chris', email: 'chris@example.com', providerType: 'stremio', stremioAuthKey: 'k' }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }] },
    watchCopyRun: {
      create: async ({ data }) => { const row = { id: 'run1', state: 'done', createdAt: new Date(), ...data }; runs.push(row); return row },
      findFirst: async ({ where }) => runs.find((r) => (!where.id || r.id === where.id) && (!where.state || r.state === where.state)) || null,
      update: async ({ where, data }) => Object.assign(runs.find((r) => r.id === where.id), data),
    },
  }
  const deps = { createProvider: (row) => (row.providerType === 'nuvio' ? nuvioProvider : stremioProvider), decrypt: (t) => t, wait: true }
  const sides = await watchCopy.sides(prisma, deps, 'acc', 'u1')
  assert.deepEqual(sides.map((s) => s.name), ['Stremio', 'Nuvio'])
  assert.equal(sides[0].detail, 'c***@e***.com')
  assert.deepEqual(sides[1].profiles.map((p) => p.side), ['nuvio:1', 'nuvio:2'])
  const pv = await watchCopy.preview(prisma, deps, 'acc', 'u1', { from: 'nuvio:2', to: 'stremio' })
  assert.equal(pv.totals.copy, 1)
  const job = await watchCopy.run(prisma, deps, 'acc', 'u1', { from: 'nuvio:2', to: 'stremio' })
  assert.equal(job.state, 'done')
  assert.equal(library[0].state.flaggedWatched, 1)
  const last = await watchCopy.lastRun(prisma, 'acc', 'u1')
  assert.equal(last.copied, 1)
  await watchCopy.undo(prisma, deps, 'acc', 'u1', 'run1')
  assert.equal(library[0].state.flaggedWatched, 0)
  assert.equal(runs[0].state, 'undone')
  await assert.rejects(watchCopy.undo(prisma, deps, 'acc', 'u1', 'run1'), /Nothing to undo/)
})

test('Nuvio undo: keeps what was watched after the copy, and puts an earlier resume point back', async () => {
  const COPY = Date.parse('2026-10-20T12:00:00Z')
  const calls = []
  let state = {
    watched: [],
    progress: [{ progress_key: 'tt5_s1e3', content_id: 'tt5', position: 100, duration: 2000, last_watched: COPY - 86400000 }],
    library: [],
  }
  const provider = {
    getWatchState: async () => state,
    pushWatchedItems: async (_p, rows) => calls.push(['watched', rows.length]),
    pushWatchProgress: async (_p, rows) => calls.push(['progress', rows.map((r) => [r.progress_key, r.position])]),
    pushLibraryItems: async () => {},
    deleteWatchedItems: async (_p, rows) => calls.push(['unwatch', rows]),
    deleteWatchProgress: async (_p, keys) => calls.push(['unprogress', keys]),
    deleteLibraryItems: async () => {},
  }
  const read = await ADAPTERS.nuvio.read(provider, 1)
  state = {
    ...state,
    progress: [{ progress_key: 'tt5_s1e3', content_id: 'tt5', position: 900, duration: 2000, last_watched: COPY }],
  }
  const r = await ADAPTERS.nuvio.write(provider, read, [
    { key: 'tt5', id: 'tt5', type: 'series', changes: { addEpisodes: [{ season: 1, episode: 1, at: 5 }, { season: 1, episode: 2, at: 5 }], resume: { season: 1, episode: 3, position: 900, duration: 2000, at: COPY } } },
  ], { now: COPY })
  // Afterwards they watch episode 2 again for real.
  state = { watched: [{ content_id: 'tt5', season: 1, episode: 1, watched_at: 5 }, { content_id: 'tt5', season: 1, episode: 2, watched_at: COPY + 3600000 }], progress: state.progress, library: [] }
  calls.length = 0
  const out = await ADAPTERS.nuvio.undo(provider, r.undo)
  assert.deepEqual(calls.find((c) => c[0] === 'unwatch')[1], [{ content_id: 'tt5', season: 1, episode: 1 }])
  assert.deepEqual(calls.find((c) => c[0] === 'progress')[1], [['tt5_s1e3', 100]], 'the resume point from before the copy is back')
  assert.equal(calls.some((c) => c[0] === 'unprogress'), false)
  assert.equal(out.kept, 1)
})

test('Jellyfin undo: played since the copy stays played, a resume point goes back to where it was', async () => {
  const COPY = Date.parse('2026-10-20T12:00:00Z')
  const calls = []
  let rows = [{ itemId: 'm2', type: 'movie', id: 'tt2', played: false, positionMs: 60000, durationMs: 6000000, playedAt: COPY - 86400000 }]
  const provider = {
    watchState: async () => rows,
    titleIndex: async () => null,
    findItem: async (id) => ({ tt1: 'm1', tt2: 'm2' }[id] || null),
    setPlayedAt: async () => {},
    setPosition: async (id, pos) => calls.push(['pos', id, pos]),
    setPlayed: async (id, played) => calls.push(['played', id, played]),
  }
  const read = await ADAPTERS.jellyfin.read(provider, null)
  const r = await ADAPTERS.jellyfin.write(provider, read, [
    { key: 'tt1', id: 'tt1', type: 'movie', changes: { markWatched: { at: 5 } } },
    { key: 'tt2', id: 'tt2', type: 'movie', changes: { resume: { position: 3000000, at: COPY } } },
  ], { now: COPY })
  rows = [
    { itemId: 'm1', played: true, playedAt: COPY + 7200000, positionMs: 0 },
    { itemId: 'm2', played: false, playedAt: COPY, positionMs: 3000000 },
  ]
  calls.length = 0
  const out = await ADAPTERS.jellyfin.undo(provider, r.undo)
  assert.equal(calls.some((c) => c[0] === 'played'), false, 'm1 was watched again after the copy')
  assert.deepEqual(calls, [['pos', 'm2', 60000]])
  assert.equal(out.kept, 1)
})

test('a double-tap starts one copy, not two', async () => {
  watchCopy.forgetForTests()
  require('../server/utils/watchCopy/locks').forgetForTests()
  let release
  const gate = new Promise((r) => { release = r })
  const people = { u1: { id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 } }
  const nuvioProvider = {
    getWatchState: async (p) => { await gate; return p === 1 ? { watched: [{ content_id: 'tt8', content_type: 'movie', title: 'Film', watched_at: 5 }], progress: [], library: [] } : { watched: [], progress: [], library: [] } },
    pushWatchedItems: async () => {}, pushWatchProgress: async () => {}, pushLibraryItems: async () => {},
  }
  const prisma = {
    user: { findFirst: async ({ where }) => people[where.id] || null },
    userProviderCredential: { findMany: async () => [] },
    watchCopyRun: { create: async ({ data }) => ({ id: 'r1', ...data }) },
  }
  const deps = { createProvider: () => nuvioProvider, decrypt: (t) => t, wait: true }
  const first = watchCopy.run(prisma, deps, 'acc', 'u1', { from: 'nuvio:1', to: 'nuvio:2' })
  await assert.rejects(watchCopy.run(prisma, deps, 'acc', 'u1', { from: 'nuvio:1', to: 'nuvio:2' }), /Already copying/)
  release()
  const job = await first
  assert.equal(job.state, 'done')
  assert.equal(require('../server/utils/watchCopy/locks').holder('acc|u1|nuvio'), null, 'the sign-in is free again')
})

test('cards: each side says watched, part-way (with how far) or not yet', () => {
  const { describe } = require('../server/utils/watchCopy/plan')
  assert.equal(describe(null).state, 'none')
  assert.equal(describe(title('tt1', 'movie', { watchedAt: 5 })).state, 'watched')
  const part = describe(title('tt1', 'movie', { resume: { position: 30 * 60000, duration: 120 * 60000 } }))
  assert.deepEqual([part.state, part.pct], ['partial', 25])
  const show = title('tt2', 'series', { episodes: new Map([['1:1', 1], ['1:2', 2]]) })
  assert.equal(describe(show).state, 'watched')
  assert.equal(describe({ ...show, resume: { season: 1, episode: 3, position: 60000, duration: 0 } }).pct, undefined, 'no length, no ring amount')
})

test('cards: a copy names what is specific to it, a plain mark says nothing', () => {
  const src = title('tt3', 'series', { episodes: new Map([['1:1', 1], ['1:2', 2]]), resume: { season: 1, episode: 3, position: 73 * 60000, duration: 90 * 60000 } })
  const movie = title('tt4', 'movie', { resume: { position: 12 * 60000, duration: 100 * 60000 } })
  const watched = title('tt5', 'movie', { watchedAt: 9 })
  const r = plan(new Map([['a', src], ['b', movie], ['c', watched]]), new Map(), {})
  const by = Object.fromEntries(r.items.map((i) => [i.key, i.detail]))
  assert.equal(by.a, '2 episodes · S1 E3 from 1 h 13 m')
  assert.equal(by.b, 'from 12 m')
  assert.equal(by.c, null)
})

test('undo of a copy into a household profile that is no longer signed in says so, and takes nothing back on the main profile', async () => {
  watchCopy.forgetForTests()
  const { createJellyfinProvider } = require('../server/providers/jellyfin')
  const original = global.fetch
  const asked = []
  global.fetch = async (url, opts) => {
    const token = /Token="([^"]+)"/.exec(String(opts?.headers?.Authorization || ''))?.[1]
    asked.push(`${token} ${opts?.method || 'GET'} ${new URL(url).pathname}`)
    if (down && (opts?.method || 'GET') === 'GET') return { ok: false, status: 502, statusText: 'Bad Gateway', headers: { get: () => null }, text: async () => '' }
    return { ok: true, status: 200, text: async () => JSON.stringify({ Items: [] }) }
  }
  let tracked = []
  let down = false
  const runs = [{ id: 'run1', accountId: 'acc', userId: 'J', state: 'done', createdAt: new Date(), toSide: 'jellyfin:Sam', undo: JSON.stringify({ kind: 'jellyfin', profile: 'Sam', at: Date.now(), played: ['i1'], positions: [] }) }]
  const prisma = {
    user: { findFirst: async () => ({ id: 'J', accountId: 'acc', username: 'Jo', providerType: 'jellyfin', jellyfinToken: 'jo-token', jellyfinServerUrl: 'https://aio.test/jellyfin', jellyfinUserId: 'jo', jellyfinServerKind: 'aiostreams' }) },
    userProviderCredential: { findMany: async () => [] },
    watchCopyRun: {
      findFirst: async ({ where }) => runs.find((r) => r.id === where.id) || null,
      update: async ({ where, data }) => Object.assign(runs.find((r) => r.id === where.id), data),
    },
  }
  const deps = {
    decrypt: (t) => t,
    createProvider: (row) => createJellyfinProvider({ serverUrl: row.jellyfinServerUrl, token: row.jellyfinToken, userId: row.jellyfinUserId, serverKind: 'aiostreams', serverId: 'srv-undo', slicksyncUserId: row.id, resolveProfiles: async () => tracked }),
  }
  try {
    await assert.rejects(watchCopy.undo(prisma, deps, 'acc', 'J', 'run1'), (e) => e.status === 409 && /^Sam’s AIOStreams sign-in needs reconnecting/.test(e.message))
    assert.deepEqual(asked, [], 'nothing was asked of the server, least of all as the main sign-in')
    assert.equal(runs[0].state, 'done', 'kept, to undo once Sam is signed in again')
    assert.deepEqual(JSON.parse(runs[0].undo).played, ['i1'])
    tracked = [{ id: 'p1', jellyfinUserId: 'sam', name: 'Sam', token: 'sam-token' }]
    // Signed in again, while the server cannot list its library: the undo itself still goes through.
    down = true
    const done = await watchCopy.undo(prisma, deps, 'acc', 'J', 'run1')
    assert.equal(done.restored, 1)
    assert.deepEqual(asked.filter((a) => a.startsWith('jo-token')), [])
    assert.ok(asked.includes('sam-token DELETE /jellyfin/UserPlayedItems/i1'), asked.join(' | '))
    assert.equal(runs[0].state, 'undone')
    // A copy into the main sign-in: its library is read once, by the undo itself.
    runs.push({ id: 'run2', accountId: 'acc', userId: 'J', state: 'done', createdAt: new Date(), toSide: 'jellyfin', undo: JSON.stringify({ kind: 'jellyfin', profile: null, at: Date.now(), played: ['i2'], positions: [] }) })
    down = false
    asked.length = 0
    await watchCopy.undo(prisma, deps, 'acc', 'J', 'run2')
    assert.deepEqual(asked.filter((a) => a.startsWith('jo-token')), ['jo-token GET /jellyfin/Items', 'jo-token GET /jellyfin/Items', 'jo-token DELETE /jellyfin/UserPlayedItems/i2'])
  } finally {
    global.fetch = original
  }
})

test('Jellyfin undo: what the server refuses is counted and kept for another try', async () => {
  const calls = []
  let refuse = true
  const provider = {
    setPlayed: async (id) => { if (refuse && id === 'e2') throw new Error('refused'); calls.push(id) },
    setPosition: async () => { throw new Error('refused') },
  }
  const record = { profile: 'Sam', played: ['e1', 'e2'], positions: [{ itemId: 'e3', before: 0, set: 9 }] }
  const out = await ADAPTERS.jellyfin.undo(provider, record)
  assert.equal(out.failed, 2)
  assert.equal(out.restored, 1)
  assert.deepEqual(out.remaining, { played: ['e2'], positions: [{ itemId: 'e3', before: 0, set: 9 }] })
  refuse = false
  const again = await ADAPTERS.jellyfin.undo({ ...provider, setPosition: async () => {} }, { ...record, ...out.remaining })
  assert.equal(again.failed, 0)
  assert.deepEqual(calls, ['e1', 'e2'])
})

// ------------------------------------- the preview lists what a copy writes

// One person with a Nuvio profile to copy from and one place to copy to
// (`toNuvio`: the other way round, from their Stremio into Nuvio).
function copyWorld({ nuvio, stremio = null, jellyfin = null, fetch = null, toNuvio = false }) {
  watchCopy.forgetForTests()
  forgetForTests()
  const runs = []
  const nuvioData = { watched: [], progress: [], library: [], ...nuvio }
  const nuvioProvider = {
    getProfiles: async () => [{ profile_index: 1, name: 'Sam' }], getWatchState: async () => nuvioData,
    pushWatchedItems: async (_p, items) => { nuvioData.watched.push(...items) }, pushWatchProgress: async (_p, items) => { nuvioData.progress.push(...items) },
    pushLibraryItems: async (_p, items) => { nuvioData.library.push(...items) }, deleteWatchProgress: async () => {},
  }
  const stremioProvider = stremio && {
    getLibrary: async () => stremio,
    addLibraryItem: async (changes) => { for (const c of changes) { const i = stremio.findIndex((x) => x._id === c._id); if (i >= 0) stremio[i] = c; else stremio.push(c) } },
  }
  const main = stremio
    ? { providerType: 'stremio', stremioAuthKey: 'k' }
    : { providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: jellyfin.kind || 'jellyfin', jellyfinUserName: 'Sam' }
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Sam', email: 'sam@example.com', ...main }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }] },
    watchCopyRun: { create: async ({ data }) => { const row = { id: `run${runs.length + 1}`, state: 'done', createdAt: new Date(), ...data }; runs.push(row); return row } },
  }
  const deps = {
    createProvider: (row) => (row.providerType === 'nuvio' ? nuvioProvider : stremioProvider || jellyfin.provider),
    decrypt: (t) => t, wait: true, now: Date.parse('2026-06-10T12:00:00Z'),
    fetch: fetch || (async () => { throw new Error('nothing here asks the network') }),
  }
  const sides = toNuvio ? { from: 'stremio', to: 'nuvio:1' } : { from: 'nuvio:1', to: stremio ? 'stremio' : 'jellyfin' }
  return {
    runs, nuvioData,
    preview: (body = {}) => watchCopy.preview(prisma, deps, 'acc', 'u1', { ...sides, ...body }),
    run: (body = {}) => watchCopy.run(prisma, deps, 'acc', 'u1', { ...sides, ...body }),
  }
}
const groups = (pv) => Object.fromEntries(['copy', 'there', 'further', 'match', 'missing'].map((o) => [o, pv.items.filter((i) => i.outcome === o).map((i) => i.key).sort()]))
const whole = (id, type, title) => ({ content_id: id, content_type: type, title, season: null, episode: null, watched_at: '2026-06-01T10:00:00Z' })

test('Copy into Stremio: the preview lists as "will copy" only what the copy writes', async () => {
  const blank = { timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false }
  const held = (id, type, state = {}, extra = {}) => ({ _id: id, type, name: id, poster: 'p.png', removed: false, temp: false, _ctime: '2026-01-01T00:00:00.000Z', _mtime: '2026-05-01T00:00:00.000Z', state: { lastWatched: '2026-05-01T00:00:00.000Z', ...blank, ...state }, ...extra })
  const library = [
    held('tvchan:abc', 'tv'), // their live channel
    held('tt5', 'series', { timesWatched: 1, flaggedWatched: 1 }), // counted as watched there already
    held('tt7', 'series', { timesWatched: 1, flaggedWatched: 1, timeOffset: 600000, duration: 1800000, video_id: 'tt7:1:2', lastWatched: '2026-06-05T00:00:00.000Z' }, { removed: true, temp: true }), // and carried on with since
    held('tt6', 'series'), // in their library, never opened
  ]
  const before = JSON.stringify(library.slice(0, 3))
  const w = copyWorld({
    stremio: library,
    nuvio: { watched: [whole('tt8', 'movie', 'Film'), whole('tvchan:abc', 'tv', 'News 24'), whole('tt5', 'series', 'Counted'), whole('tt7', 'series', 'Carried on'), whole('tt6', 'series', 'In the library'), whole('tt9', 'series', 'New there')] },
  })
  const pv = await w.preview()
  assert.deepEqual(groups(pv), { copy: ['tt6', 'tt8', 'tt9'], there: ['tt5', 'tt7'], further: [], match: [], missing: [] })
  // Their channel can't take a watched mark in Stremio: it isn't listed at all.
  assert.equal(pv.items.some((i) => i.key === 'tvchan:abc'), false)
  assert.deepEqual(pv.totals, { found: 5, copy: 3, there: 2, further: 0, match: 0, missing: 0 })
  const there = Object.fromEntries(pv.items.filter((i) => i.outcome === 'there').map((i) => [i.key, [i.to.text, i.to.state, i.changes, i.detail ?? null]]))
  assert.deepEqual(there.tt5, ['Marked watched', 'watched', null, null])
  assert.deepEqual(there.tt7, ['S1 E2 · 20 min left', 'partial', null, null])

  const job = await w.run()
  assert.deepEqual([job.state, job.total, job.done, job.failed], ['done', 3, 3, 0])
  assert.equal(JSON.stringify(library.slice(0, 3)), before, 'the three a copy leaves alone are as they were')
  assert.deepEqual(library.slice(3).map((i) => [i._id, i.state.flaggedWatched]).sort(), [['tt6', 1], ['tt8', 1], ['tt9', 1]])
  // Asked for by key all the same (an older preview on the page): still left out.
  const again = copyWorld({ stremio: library.slice(0, 3), nuvio: { watched: [whole('tvchan:abc', 'tv', 'News 24'), whole('tt5', 'series', 'Counted')] } })
  assert.deepEqual((await again.preview()).totals, { found: 1, copy: 0, there: 1, further: 0, match: 0, missing: 0 })
  await assert.rejects(again.run({ keys: ['tvchan:abc', 'tt5'] }), /Nothing to copy/)
  assert.equal(JSON.stringify(library.slice(0, 3)), before)
})

test('Copy into Jellyfin, AIOStreams or AIOMetadata: a special already there and a whole-show mark are not listed as "will copy"', async () => {
  const stop = (id, season, episode, position) => ({ content_id: id, content_type: 'series', video_id: `${id}:${season}:${episode}`, season, episode, position, duration: 1800000, last_watched: '2026-06-01T10:00:00Z' })
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    const calls = []
    const shows = ['tt1', 'tt2', 'tt3', 'tt4', 'tt5', 'tt6']
    const provider = {
      serverKind: kind,
      // What the server holds of each show's first special: finished, further in, as far in, behind, nothing; tt6 has no such special.
      watchState: async () => [
        { itemId: 'tt1-s', id: 'tt1', type: 'episode', seriesName: 'Finished', season: 0, episode: 1, played: true, positionMs: 0, durationMs: 1800000, playedAt: 5 },
        { itemId: 'tt2-s', id: 'tt2', type: 'episode', seriesName: 'Further', season: 0, episode: 1, played: false, positionMs: 900000, durationMs: 1800000, playedAt: 5 },
        { itemId: 'tt3-s', id: 'tt3', type: 'episode', seriesName: 'Same', season: 0, episode: 1, played: false, positionMs: 600000, durationMs: 1800000, playedAt: 5 },
        { itemId: 'tt4-s', id: 'tt4', type: 'episode', seriesName: 'Behind', season: 0, episode: 1, played: false, positionMs: 300000, durationMs: 1800000, playedAt: 5 },
      ],
      titleIndex: async () => new Map([...shows, 'tt10'].map((id) => [id, { itemId: `${id}-show` }])),
      episodesOf: async (showId) => { calls.push(['episodesOf', showId]); return showId === 'tt6-show' ? [{ itemId: 'tt6-e1', season: 1, episode: 1 }] : [{ itemId: showId.replace('-show', '-s'), season: 0, episode: 1 }, { itemId: showId.replace('-show', '-e1'), season: 1, episode: 1 }] },
      setPosition: async (id, pos) => { calls.push(['setPosition', id, pos]) },
      setPlayed: async (id) => { calls.push(['setPlayed', id]) },
    }
    const w = copyWorld({
      jellyfin: { kind, provider },
      nuvio: {
        watched: [whole('tt10', 'series', 'Marked as a whole')],
        progress: shows.map((id) => stop(id, 0, 1, 600000)),
      },
    })
    const pv = await w.preview()
    // Finished there or further in: kept as it is. As far in: already there.
    // Behind, or nothing there: it copies. So does one the server lists no such special for (the copy says so).
    assert.deepEqual(groups(pv), { copy: ['tt4', 'tt5', 'tt6'], there: ['tt3'], further: ['tt1', 'tt2'], match: [], missing: [] }, kind)
    // A whole show marked watched has no form on such a server: not listed.
    assert.equal(pv.items.some((i) => i.key === 'tt10'), false, kind)
    assert.deepEqual(pv.totals, { found: 6, copy: 3, there: 1, further: 2, match: 0, missing: 0 }, kind)
    const at = Object.fromEntries(pv.items.map((i) => [i.key, i.to.text]))
    assert.deepEqual([at.tt1, at.tt2, at.tt3], ['S0 E1 finished', 'S0 E1 · 15 min left', 'S0 E1 · 20 min left'], kind)
    assert.equal(calls.some((c) => c[0] !== 'episodesOf'), false, `${kind}: a preview writes nothing`)

    calls.length = 0
    const job = await w.run()
    assert.equal(job.total, 3, kind)
    // (AIOStreams and AIOMetadata are sent a stopping point again when it doesn't read back.)
    assert.deepEqual([...new Set(calls.filter((c) => c[0] === 'setPosition').map((c) => c.slice(1).join(' ')))].sort(), ['tt4-s 600000', 'tt5-s 600000'], kind)
    assert.equal(calls.some((c) => c[0] === 'setPlayed'), false, kind)

    // A server that can't list a show's episodes just now: the preview still
    // comes, and the copy itself decides, as it always has.
    const down = copyWorld({ jellyfin: { kind, provider: { ...provider, episodesOf: async () => { throw Object.assign(new Error('Bad Gateway'), { status: 502 }) } } }, nuvio: { progress: shows.map((id) => stop(id, 0, 1, 600000)) } })
    assert.deepEqual(groups(await down.preview()).copy, shows, kind)
  }
})

test('Copy into Stremio or Nuvio: a stopping point for a special finished there is kept as it is', async () => {
  // Each show has two specials and an episode; tt5's first special is the one finished at the destination.
  const list = (id) => [{ id: `${id}:0:1`, season: 0, episode: 1 }, { id: `${id}:0:2`, season: 0, episode: 2 }, { id: `${id}:1:1`, season: 1, episode: 1 }]
  const fetch = async (url) => ({ ok: true, json: async () => ({ meta: { name: 'Show', videos: list(String(url).match(/tt\d+/)[0]) } }) })
  const blank = { lastWatched: '2026-05-01T00:00:00.000Z', timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false }
  const show = (id, state, extra = {}) => ({ _id: id, type: 'series', name: id, poster: 'p.png', removed: false, temp: false, _ctime: '2026-01-01T00:00:00.000Z', _mtime: '2026-05-01T00:00:00.000Z', state: { ...blank, ...state }, ...extra })
  const done = (id, special) => bits.writeWatched(new Set([`${id}:0:${special}`]), bits.orderVideos(list(id)))
  const stopNuvio = (id) => ({ content_id: id, content_type: 'series', video_id: `${id}:0:1`, season: 0, episode: 1, position: 600000, duration: 1800000, last_watched: '2026-06-01T10:00:00Z', progress_key: `${id}_s0e1` })
  const doneNuvio = (id, special) => ({ content_id: id, content_type: 'series', title: id, season: 0, episode: special, watched_at: '2026-06-02T10:00:00Z' })

  // Into Stremio: tt5's first special is finished there; tt6 has its second finished, tt7 nothing.
  const library = [show('tt5', { watched: done('tt5', 1), timesWatched: 1, flaggedWatched: 1 }), show('tt6', { watched: done('tt6', 2), timesWatched: 1, flaggedWatched: 1 }), show('tt7', {})]
  const before = JSON.stringify(library[0])
  const s = copyWorld({ stremio: library, fetch, nuvio: { progress: ['tt5', 'tt6', 'tt7'].map(stopNuvio) } })
  const ps = await s.preview()
  assert.deepEqual(groups(ps), { copy: ['tt6', 'tt7'], there: [], further: ['tt5'], match: [], missing: [] })
  assert.deepEqual(ps.items.filter((i) => i.key === 'tt5').map((i) => [i.to.text, i.to.state, i.changes]), [['S0 E1 finished', 'watched', null]])
  const js = await s.run()
  assert.deepEqual([js.state, js.total, js.done, js.failed], ['done', 2, 2, 0])
  assert.equal(JSON.stringify(library[0]), before)
  assert.deepEqual(library.slice(1).map((i) => [i._id, i.state.video_id, i.state.timeOffset]), [['tt6', 'tt6:0:1', 600000], ['tt7', 'tt7:0:1', 600000]])
  assert.deepEqual(bits.readWatched(library[1].state.watched, bits.orderVideos(list('tt6'))), new Set(['tt6:0:2']), 'what was finished there stays finished')

  // Into Nuvio, from the same person's Stremio: the same three shows stopped in their first special.
  const stopped = ['tt5', 'tt6', 'tt7'].map((id) => show(id, { video_id: `${id}:0:1`, timeOffset: 600000, duration: 1800000, lastWatched: '2026-06-01T10:00:00.000Z' }, { removed: true, temp: true }))
  const n = copyWorld({ stremio: stopped, fetch, toNuvio: true, nuvio: { watched: [doneNuvio('tt5', 1), doneNuvio('tt6', 2)] } })
  const pn = await n.preview()
  assert.deepEqual(groups(pn), { copy: ['tt6', 'tt7'], there: [], further: ['tt5'], match: [], missing: [] })
  assert.deepEqual(pn.items.filter((i) => i.key === 'tt5').map((i) => [i.to.text, i.to.state, i.changes]), [['S0 E1 finished', 'watched', null]])
  const jn = await n.run()
  assert.deepEqual([jn.state, jn.total, jn.done, jn.failed], ['done', 2, 2, 0])
  assert.deepEqual(n.nuvioData.progress.map((p) => [p.progress_key, p.position]).sort(), [['tt6_s0e1', 600000], ['tt7_s0e1', 600000]])
  assert.equal(n.nuvioData.watched.length, 2)

  // Asked for by key all the same, with nothing else to copy: nothing is written.
  const only = copyWorld({ stremio: [stopped[0]], fetch, toNuvio: true, nuvio: { watched: [doneNuvio('tt5', 1)] } })
  await assert.rejects(only.run({ keys: ['tt5'] }), /Nothing to copy/)
  assert.deepEqual(only.nuvioData.progress, [])
})

test('Copy into Stremio: a whole-show mark whose stopping point does not go there is not listed as "will copy" when Stremio has the mark', async () => {
  const list = [{ id: 'tt5:0:1', season: 0, episode: 1 }, { id: 'tt5:1:1', season: 1, episode: 1 }]
  const fetch = async () => ({ ok: true, json: async () => ({ meta: { name: 'Show', videos: list } }) })
  const counted = (id, watched) => ({ _id: id, type: 'series', name: id, poster: 'p.png', removed: false, temp: false, _ctime: '2026-01-01T00:00:00.000Z', _mtime: '2026-05-01T00:00:00.000Z', state: { lastWatched: '2026-05-01T00:00:00.000Z', timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 1, flaggedWatched: 1, duration: 0, video_id: null, watched, noNotif: false } })
  const stop = (id, season, at) => ({ content_id: id, content_type: 'series', video_id: `${id}:${season}:1`, season, episode: 1, position: 600000, duration: 1800000, last_watched: at, progress_key: `${id}_s${season}e1` })
  const library = [
    counted('tt5', bits.writeWatched(new Set(['tt5:0:1']), bits.orderVideos(list))), // the special finished there
    counted('kitsu:8', null),
    counted('kitsu:9', null),
  ]
  const before = JSON.stringify(library.slice(0, 2))
  const w = copyWorld({
    stremio: library, fetch,
    nuvio: {
      watched: ['tt5', 'kitsu:8', 'kitsu:9'].map((id) => whole(id, 'series', id)),
      // In the special; in an episode before the mark was made; and after it, which is still copied.
      progress: [stop('tt5', 0, '2026-06-02T10:00:00Z'), stop('kitsu:8', 1, '2026-05-30T10:00:00Z'), stop('kitsu:9', 1, '2026-06-02T10:00:00Z')],
    },
  })
  const pv = await w.preview()
  assert.deepEqual(groups(pv), { copy: ['kitsu:9'], there: ['kitsu:8', 'tt5'], further: [], match: [], missing: [] })
  assert.deepEqual(pv.items.filter((i) => i.outcome === 'there').map((i) => [i.to.text, i.changes, i.detail]), [['Marked watched', null, null], ['Marked watched', null, null]])
  const job = await w.run()
  assert.deepEqual([job.state, job.total, job.done, job.failed], ['done', 1, 1, 0])
  assert.equal(JSON.stringify(library.slice(0, 2)), before)
  assert.deepEqual([library[2].state.video_id, library[2].state.timeOffset], ['kitsu:9:1', 600000])
})

test('Copy into Stremio or Nuvio: the card names a stopping point only when it goes there with the whole-show mark', async () => {
  const list = [{ id: 'tt5:0:1', season: 0, episode: 1 }, { id: 'tt5:0:2', season: 0, episode: 2 }, { id: 'tt5:1:1', season: 1, episode: 1 }]
  const fetch = async () => ({ ok: true, json: async () => ({ meta: { name: 'Show', videos: list } }) })
  const blank = { lastWatched: '2026-05-01T00:00:00.000Z', timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false }
  const show = (id, state = {}, extra = {}) => ({ _id: id, type: 'series', name: id, poster: 'p.png', removed: false, temp: false, _ctime: '2026-01-01T00:00:00.000Z', _mtime: '2026-05-01T00:00:00.000Z', state: { ...blank, ...state }, ...extra })
  const stop = (id, season, at) => ({ content_id: id, content_type: 'series', video_id: `${id}:${season}:1`, season, episode: 1, position: 600000, duration: 1800000, last_watched: at, progress_key: `${id}_s${season}e1` })

  // Marked on June 1. kitsu:7 is not in Stremio and kitsu:8 never opened there, both stopped in before
  // the mark; kitsu:9 stopped in after it; tt5 stopped in a special that is finished in Stremio.
  const done = bits.writeWatched(new Set(['tt5:0:1']), bits.orderVideos(list))
  const library = [show('kitsu:8'), show('tt5', { watched: done, timesWatched: 1, video_id: 'tt5:0:2', timeOffset: 1 })]
  const ids = ['kitsu:7', 'kitsu:8', 'kitsu:9', 'tt5']
  const s = copyWorld({
    stremio: library, fetch,
    nuvio: { watched: ids.map((id) => whole(id, 'series', id)), progress: [stop('kitsu:7', 1, '2026-05-30T10:00:00Z'), stop('kitsu:8', 1, '2026-05-30T10:00:00Z'), stop('kitsu:9', 1, '2026-06-02T10:00:00Z'), stop('tt5', 0, '2026-06-02T10:00:00Z')] },
  })
  const pv = await s.preview()
  assert.deepEqual(groups(pv).copy, ids)
  assert.deepEqual(Object.fromEntries(pv.items.map((i) => [i.key, i.detail])), { 'kitsu:7': null, 'kitsu:8': null, 'kitsu:9': 'S1 E1 from 10 m', tt5: null })
  const job = await s.run()
  assert.deepEqual([job.state, job.done], ['done', 4])
  assert.deepEqual(Object.fromEntries(library.map((i) => [i._id, i.state.timeOffset])), { 'kitsu:7': 0, 'kitsu:8': 0, 'kitsu:9': 600000, tt5: 0 })

  // Into Nuvio, which has that special finished: the show joins the library, the stopping point stays behind.
  const n = copyWorld({
    stremio: [show('tt5', { video_id: 'tt5:0:1', timeOffset: 600000, duration: 1800000, lastWatched: '2026-06-01T10:00:00.000Z' })], fetch, toNuvio: true,
    nuvio: { watched: [{ content_id: 'tt5', content_type: 'series', title: 'tt5', season: 0, episode: 1, watched_at: '2026-06-02T10:00:00Z' }] },
  })
  const pn = await n.preview({ library: true })
  assert.deepEqual(pn.items.map((i) => [i.key, i.outcome, i.detail]), [['tt5', 'copy', null]])
  await n.run({ library: true })
  assert.deepEqual([n.nuvioData.library.map((l) => l.content_id), n.nuvioData.progress], [['tt5'], []])
})

// ------------------------------- what an older version's reading of anime left

// Up to 1.117.0 a copy read kitsu:456:7 in Stremio as season 456 and wrote
// that where it went. Chris has a Stremio (where such a copy came from) and a
// Nuvio; Bea's Stremio is another place it went ("u2|stremio").
function animeWorld({ mine, other = [], rows = [], watched = [] }) {
  watchCopy.forgetForTests()
  forgetForTests()
  const nuvioData = { watched: [...watched], progress: [...rows], library: [] }
  const libraries = { u1: mine, u2: other }
  const log = []
  const runs = []
  const refuse = {}
  const nuvioProvider = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }],
    getWatchState: async () => JSON.parse(JSON.stringify(nuvioData)),
    pushWatchedItems: async () => {}, pushLibraryItems: async () => {},
    pushWatchProgress: async (_p, items) => {
      if (refuse.nuvio) throw new Error('Nuvio is down')
      log.push(`put ${items.map((i) => i.progress_key).join(' ')}`)
      for (const i of items) { const k = nuvioData.progress.findIndex((p) => p.progress_key === i.progress_key); if (k >= 0) nuvioData.progress[k] = i; else nuvioData.progress.push(i) }
    },
    deleteWatchProgress: async (_p, keys) => { log.push(`out ${keys.join(' ')}`); nuvioData.progress = nuvioData.progress.filter((p) => !keys.includes(p.progress_key)) },
  }
  const stremioProvider = (who) => ({
    getLibrary: async () => JSON.parse(JSON.stringify(libraries[who])),
    addLibraryItem: async (items) => {
      log.push(`${who} ${items.map((i) => i.state.video_id).join(' ')}`)
      for (const i of items) { const k = libraries[who].findIndex((x) => x._id === i._id); if (k >= 0) libraries[who][k] = i; else libraries[who].push(i) }
    },
  })
  const prisma = {
    user: { findFirst: async ({ where }) => ({ id: where.id, accountId: 'acc', username: where.id === 'u1' ? 'Chris' : 'Bea', providerType: 'stremio', stremioAuthKey: 'k' }) },
    userProviderCredential: { findMany: async ({ where }) => (where.userId === 'u1' ? [{ id: 'c1', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }] : []) },
    watchCopyRun: { create: async ({ data }) => { const row = { id: `run${runs.length + 1}`, state: 'done', createdAt: new Date(), ...data }; runs.push(row); return row } },
  }
  const deps = {
    createProvider: (row) => (row.providerType === 'nuvio' ? nuvioProvider : stremioProvider(row.id)),
    decrypt: (t) => t, wait: true, now: Date.parse('2026-06-10T12:00:00Z'),
    fetch: async () => { throw new Error('nothing here asks the network') },
  }
  return {
    nuvioData, libraries, log, runs, refuse,
    preview: (from, to, body = {}) => watchCopy.preview(prisma, deps, 'acc', 'u1', { from, to, ...body }),
    run: (from, to, body = {}) => watchCopy.run(prisma, deps, 'acc', 'u1', { from, to, ...body }),
    rows: () => nuvioData.progress.map((p) => `${p.progress_key} ${p.video_id} ${p.position / 60000}`).sort(),
    items: (who) => libraries[who].map((i) => `${i._id} ${i.state.video_id} ${i.state.timeOffset / 60000}`).sort(),
  }
}
const WHEN = Date.parse('2026-06-01T10:00:00Z')
const DAY_MS = 86400000
// A show in Stremio, stopped `min` minutes into a 24 minute episode.
const animeAt = (id, vid, { min = 10, at = WHEN, ...extra } = {}) => ({
  _id: id, type: 'series', name: id, poster: 'p.png', removed: false, temp: false, _ctime: '2026-01-01T00:00:00.000Z', _mtime: new Date(at).toISOString(),
  state: { lastWatched: new Date(at).toISOString(), timeWatched: 0, timeOffset: min * 60000, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 1440000, video_id: vid, watched: null, noNotif: false }, ...extra,
})
// A stopping point as a copy wrote it: <id>_s<season>e<episode> in Nuvio, <id>:<season>:<episode> in Stremio.
const rowAt = (id, season, episode, { min = 10, at = WHEN } = {}) => ({ content_id: id, content_type: 'series', video_id: `${id}:${season}:${episode}`, season, episode, position: min * 60000, duration: 1440000, last_watched: at, progress_key: `${id}_s${season}e${episode}` })
const itemAt = (id, season, episode) => { const it = animeAt(id, `${id}:${season}:${episode}`, { removed: true, temp: true }); Object.assign(it.state, { season, episode }); return it }
const said = (pv, key) => { const i = pv.items.find((x) => x.key === key); return i ? [i.outcome, i.from.text, i.to.text, i.detail ?? null] : null }
// Stremio now: kitsu:456 gone on to episode 9, mal:123 (its episodes go by kitsu:789) where it was.
const goneOn = () => [animeAt('kitsu:456', 'kitsu:456:9', { min: 5, at: WHEN + DAY_MS }), animeAt('mal:123', 'kitsu:789:3')]

test('Copy into Nuvio: an anime stopping point an older version left at a season the show does not have is read as that episode, and the copy puts it right', async () => {
  const w = animeWorld({ mine: goneOn(), rows: [rowAt('kitsu:456', 456, 7), rowAt('mal:123', 789, 3)] })
  const before = JSON.stringify(w.nuvioData)
  const pv = await w.preview('stremio', 'nuvio:1')
  // Until now both were "further along" in Nuvio (S456 E7, S789 E3), so neither ever copied there again.
  assert.deepEqual(said(pv, 'kitsu:456'), ['copy', 'S1 E9 · 19 min left', 'S1 E7 · 14 min left', 'S1 E9 from 5 m'])
  assert.deepEqual(said(pv, 'mal:123'), ['there', 'S1 E3 · 14 min left', 'S1 E3 · 14 min left', null])
  assert.deepEqual(pv.totals, { found: 2, copy: 1, there: 1, further: 0, match: 0, missing: 0 })
  assert.equal(JSON.stringify(w.nuvioData), before, 'a preview writes nothing')
  assert.deepEqual(w.log, [])

  const job = await w.run('stremio', 'nuvio:1')
  assert.deepEqual([job.state, job.total, job.done, job.failed], ['done', 1, 1, 0])
  assert.deepEqual(w.rows(), ['kitsu:456_s1e7 kitsu:456:1:7 10', 'kitsu:456_s1e9 kitsu:456:1:9 5', 'mal:123_s1e3 mal:123:1:3 10'])
  // In before the wrong ones go out: Nuvio refuses a stopping point older than a removal.
  assert.deepEqual(w.log, ['put kitsu:456_s1e7 mal:123_s1e3', 'out kitsu:456_s456e7 mal:123_s789e3', 'put kitsu:456_s1e9'])
  assert.deepEqual(w.nuvioData.progress.filter((p) => p.episode !== 9).map((p) => p.last_watched), [WHEN, WHEN], 'dated as they were')
  // Undo takes back what the copy brought, not what it put right.
  assert.deepEqual(JSON.parse(w.runs[0].undo).progress, [{ key: 'kitsu:456_s1e9', before: null }])
  await assert.rejects(w.run('stremio', 'nuvio:1'), /Nothing to copy/)
  assert.equal(w.log.length, 3)
})

test('Copy into another Stremio: such a stopping point goes to the episode id the show goes by', async () => {
  const w = animeWorld({ mine: goneOn(), other: [itemAt('kitsu:456', 456, 7), itemAt('mal:123', 789, 3)] })
  const before = JSON.stringify(w.libraries.u2)
  const pv = await w.preview('stremio', 'u2|stremio')
  assert.deepEqual(said(pv, 'kitsu:456'), ['copy', 'S1 E9 · 19 min left', 'S1 E7 · 14 min left', 'S1 E9 from 5 m'])
  assert.deepEqual(said(pv, 'mal:123'), ['there', 'S1 E3 · 14 min left', 'S1 E3 · 14 min left', null])
  assert.equal(JSON.stringify(w.libraries.u2), before, 'a preview writes nothing')

  const job = await w.run('stremio', 'u2|stremio')
  assert.deepEqual([job.state, job.total], ['done', 1])
  assert.deepEqual(w.items('u2'), ['kitsu:456 kitsu:456:9 5', 'mal:123 kitsu:789:3 10'])
  assert.deepEqual(w.log, ['u2 kitsu:456:7 kitsu:789:3', 'u2 kitsu:456:9'])
  // The one only put right: as far in, dated as it was, a second on its stamp so every device takes it.
  const mal = w.libraries.u2.find((i) => i._id === 'mal:123')
  assert.deepEqual([mal.state.season, mal.state.lastWatched, mal._mtime], [1, new Date(WHEN).toISOString(), new Date(WHEN + 1000).toISOString()])
})

test('Copy from where an older version left such a stopping point: it is never copied on as that season', async () => {
  // Back into the Stremio it came from, which has gone on: until now this wrote kitsu:456:456:7 over episode 9.
  const w = animeWorld({ mine: goneOn(), rows: [rowAt('kitsu:456', 456, 7), rowAt('mal:123', 789, 3)] })
  const held = [JSON.stringify(w.libraries.u1), JSON.stringify(w.nuvioData)]
  const pv = await w.preview('nuvio:1', 'stremio')
  assert.deepEqual(said(pv, 'kitsu:456'), ['further', 'S1 E7 · 14 min left', 'S1 E9 · 19 min left', null])
  assert.deepEqual(said(pv, 'mal:123'), ['there', 'S1 E3 · 14 min left', 'S1 E3 · 14 min left', null])
  await assert.rejects(w.run('nuvio:1', 'stremio'), /Nothing to copy/)
  assert.deepEqual([JSON.stringify(w.libraries.u1), JSON.stringify(w.nuvioData), w.log], [...held, []])

  // The same from another Stremio.
  const s = animeWorld({ mine: goneOn(), other: [itemAt('kitsu:456', 456, 7)] })
  assert.deepEqual(said(await s.preview('u2|stremio', 'stremio'), 'kitsu:456'), ['further', 'S1 E7 · 14 min left', 'S1 E9 · 19 min left', null])
  await assert.rejects(s.run('u2|stremio', 'stremio'), /Nothing to copy/)
  assert.deepEqual(s.log, [])

  // Stremio went back to episode 5: episode 7 really is further along, and copies as episode 7.
  // The place a copy comes from is only read, so the row there stays for a copy into it.
  const b = animeWorld({ mine: [animeAt('kitsu:456', 'kitsu:456:5', { min: 8 })], rows: [rowAt('kitsu:456', 456, 7, { at: WHEN + 3600000 })] })
  assert.deepEqual(said(await b.preview('nuvio:1', 'stremio'), 'kitsu:456'), ['copy', 'S1 E7 · 14 min left', 'S1 E5 · 16 min left', 'S1 E7 from 10 m'])
  await b.run('nuvio:1', 'stremio')
  assert.deepEqual([b.items('u1'), b.rows(), b.log], [['kitsu:456 kitsu:456:7 10'], ['kitsu:456_s456e7 kitsu:456:456:7 10'], ['u1 kitsu:456:7']])
})

test('Copy: only what that reading wrote is put right', async () => {
  // Not one season an entry (tmdb:55), not as a copy wrote it (its episode id), not named
  // without a season in Stremio (kitsu:900), and a season the show does have (kitsu:1).
  const odd = { ...rowAt('kitsu:456', 456, 7), video_id: 'kitsu:456:7' }
  const w = animeWorld({
    mine: [animeAt('tmdb:55', 'tmdb:55:4'), animeAt('kitsu:456', 'kitsu:456:9'), animeAt('kitsu:900', 'kitsu:900:1:6'), animeAt('kitsu:1', 'kitsu:1:4')],
    rows: [rowAt('tmdb:55', 55, 2), odd, rowAt('kitsu:900', 900, 3), rowAt('kitsu:1', 1, 2)],
  })
  const pv = await w.preview('stremio', 'nuvio:1')
  assert.deepEqual(['tmdb:55', 'kitsu:456', 'kitsu:900', 'kitsu:1'].map((k) => said(pv, k).slice(0, 3).join(' | ')), [
    'further | S1 E4 · 14 min left | S55 E2 · 14 min left',
    'further | S1 E9 · 14 min left | S456 E7 · 14 min left',
    'further | S1 E6 · 14 min left | S900 E3 · 14 min left',
    'copy | S1 E4 · 14 min left | S1 E2 · 14 min left',
  ])
  await w.run('stremio', 'nuvio:1')
  assert.deepEqual(w.log, ['put kitsu:1_s1e4'])

  // The episode has a stopping point of its own in Nuvio, or is finished there: that is what Nuvio has of it.
  const o = animeWorld({
    mine: [animeAt('kitsu:456', 'kitsu:456:7'), animeAt('mal:123', 'kitsu:789:3')],
    rows: [rowAt('kitsu:456', 456, 7), rowAt('kitsu:456', 1, 7, { min: 3, at: WHEN - DAY_MS }), rowAt('mal:123', 789, 3)],
    watched: [{ content_id: 'mal:123', content_type: 'series', title: 'mal:123', season: 1, episode: 3, watched_at: WHEN + 60000 }],
  })
  const po = await o.preview('stremio', 'nuvio:1')
  assert.deepEqual(said(po, 'kitsu:456'), ['copy', 'S1 E7 · 14 min left', 'S1 E7 · 21 min left', 'S1 E7 from 10 m'])
  assert.deepEqual(said(po, 'mal:123'), ['further', 'S1 E3 · 14 min left', 'S1 E3 finished', null])
  await o.run('stremio', 'nuvio:1')
  assert.deepEqual([o.log, o.rows()], [['out kitsu:456_s456e7 mal:123_s789e3', 'put kitsu:456_s1e7'], ['kitsu:456_s1e7 kitsu:456:1:7 10']])
})

test('Copy: a place that cannot be put right stops the copy, and the next one does both', async () => {
  const w = animeWorld({ mine: goneOn().slice(0, 1), rows: [rowAt('kitsu:456', 456, 7)] })
  w.refuse.nuvio = true
  await assert.rejects(w.run('stremio', 'nuvio:1'), /Nuvio is down/)
  assert.deepEqual([w.rows(), w.log, watchCopy.status('u1')], [['kitsu:456_s456e7 kitsu:456:456:7 10'], [], null])
  w.refuse.nuvio = false
  const job = await w.run('stremio', 'nuvio:1')
  assert.deepEqual([job.state, w.rows()], ['done', ['kitsu:456_s1e7 kitsu:456:1:7 10', 'kitsu:456_s1e9 kitsu:456:1:9 5']])
})

test('Copy of other titles only: what is wrong in the destination is put right all the same', async () => {
  const w = animeWorld({ mine: [...goneOn().slice(0, 1), animeAt('kitsu:77', 'kitsu:77:2')], rows: [rowAt('kitsu:456', 456, 7)] })
  const job = await w.run('stremio', 'nuvio:1', { keys: ['kitsu:77'] })
  assert.deepEqual([job.total, w.rows()], [1, ['kitsu:456_s1e7 kitsu:456:1:7 10', 'kitsu:77_s1e2 kitsu:77:1:2 10']])
})
