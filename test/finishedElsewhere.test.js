// An episode (or film) stopped part-way on one app and finished on another:
// its resume point ends with it, so the title doesn't stay in Continue
// Watching. Issue #130. Stremio moves the show on to the next released
// episode, as its own apps do; Nuvio drops the resume point, as its apps do.
const test = require('node:test')
const assert = require('node:assert/strict')
const kis = require('../server/utils/watchCopy/keepInStep')
const bits = require('../server/utils/watchCopy/stremioWatched')
const { ADAPTERS, forgetForTests } = require('../server/utils/watchCopy/adapters')

const SHOW = 'tt130'
const MIN = 60000
const ON = Date.parse('2026-12-01T12:00:00Z')
const STOPPED = Date.parse('2026-12-19T18:00:00Z')
const FINISHED = Date.parse('2026-12-19T20:00:00Z')
const NOW = FINISHED + 3 * MIN
const EPISODES = [
  { id: `${SHOW}:0:1`, season: 0, episode: 1, released: '2026-10-01T00:00:00Z' },
  ...[1, 2, 3, 4].map((e) => ({ id: `${SHOW}:1:${e}`, season: 1, episode: e, released: `2026-12-0${e}T00:00:00Z` })),
  { id: `${SHOW}:1:5`, season: 1, episode: 5, released: '2026-12-31T00:00:00Z' }, // not out yet
]
const IDS = bits.orderVideos(EPISODES)
const ep = (e) => `${SHOW}:1:${e}`
const ticked = (item) => [...bits.readWatched(item.state.watched, IDS)].sort()

function stremioShow({ at = STOPPED, video = ep(2), watched = [ep(1)], position = 30 * MIN, flagged = 0 } = {}) {
  return {
    _id: SHOW, type: 'series', name: 'Show', removed: false, temp: false, _mtime: new Date(at).toISOString(),
    state: { video_id: video, timeOffset: position, duration: 60 * MIN, timeWatched: 30 * MIN, overallTimeWatched: 60 * MIN, flaggedWatched: flagged, timesWatched: 0, lastWatched: new Date(at).toISOString(), watched: bits.writeWatched(watched, IDS) },
  }
}
const nuvioSeen = (e, at = FINISHED) => ({ content_id: SHOW, content_type: 'series', title: 'Show', season: 1, episode: e, watched_at: at })
const nuvioStopped = (e, at, position = 30 * MIN) => ({ content_id: SHOW, content_type: 'series', video_id: ep(e), season: 1, episode: e, position, duration: 60 * MIN, last_watched: at, progress_key: `${SHOW}_s1e${e}` })

function world({ library = [], watched = [], progress = [], moves = [] } = {}) {
  forgetForTests()
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, members: '[]', enabledAt: new Date(ON), lastPassAt: new Date(FINISHED - 2 * MIN) }
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Sam', providerType: 'stremio', stremioAuthKey: 'k' }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }] },
    watchSyncSetting: { findUnique: async () => setting },
    watchSyncMove: { findMany: async (q) => (q.skip ? [] : moves.slice().reverse()), createMany: async ({ data }) => { moves.push(...data) }, deleteMany: async () => ({ count: 0 }) },
  }
  const data = { watched, progress, library: [] }
  const writes = { stremio: 0, nuvio: 0 }
  const stremio = {
    getLibrary: async () => JSON.parse(JSON.stringify(library)),
    addLibraryItem: async (items) => { for (const i of items) { writes.stremio++; const k = library.findIndex((x) => x._id === i._id); if (k >= 0) library[k] = i; else library.push(i) } },
  }
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Sam' }],
    getProfileAvatars: async () => new Map(),
    getWatchState: async () => JSON.parse(JSON.stringify(data)),
    pushWatchedItems: async (_p, items) => { writes.nuvio++; data.watched.push(...items) },
    pushWatchProgress: async (_p, items) => { writes.nuvio++; for (const i of items) { data.progress = data.progress.filter((x) => x.progress_key !== i.progress_key); data.progress.push(i) } },
    deleteWatchProgress: async (_p, keys) => { writes.nuvio++; data.progress = data.progress.filter((x) => !keys.includes(x.progress_key)) },
    deleteWatchedItems: async (_p, keys) => { data.watched = data.watched.filter((w) => !keys.some((k) => k.content_id === w.content_id && (k.season ?? null) === (w.season ?? null) && (k.episode ?? null) === (w.episode ?? null))) },
    pushLibraryItems: async () => {},
  }
  const fetch = async () => ({ ok: true, json: async () => ({ meta: { name: 'Show', videos: EPISODES } }) })
  const deps = { createProvider: (row) => (row.providerType === 'nuvio' ? nuvio : stremio), decrypt: (t) => t, fetch }
  let at = NOW
  const pass = async () => { const moved = await kis.runPerson(prisma, deps, setting, at); setting.lastPassAt = new Date(at); at += 4 * MIN; return moved }
  return { pass, library, data, moves, writes, stremio, nuvio, deps }
}

test('stopped on Stremio, finished on Nuvio: Stremio goes on to the next episode', async () => {
  const w = world({ library: [stremioShow()], watched: [nuvioSeen(1), nuvioSeen(2)] })
  await w.pass()
  const { state } = w.library[0]
  assert.deepEqual(ticked(w.library[0]), [ep(1), ep(2)])
  assert.equal(state.video_id, ep(3))
  assert.equal(state.timeOffset, 1, 'how Stremio itself marks "up next"')
  assert.equal(state.timeWatched, 0)
  assert.equal(state.flaggedWatched, 0)
  assert.equal(state.overallTimeWatched, 90 * MIN)
})

test('…past the ones finished after it too', async () => {
  const w = world({ library: [stremioShow()], watched: [nuvioSeen(1), nuvioSeen(2), nuvioSeen(3)] })
  await w.pass()
  assert.equal(w.library[0].state.video_id, ep(4))
})

test('"up next" on Stremio, finished elsewhere: on to the one after, whatever the dates', async () => {
  const w = world({ library: [stremioShow({ at: FINISHED + MIN, video: ep(3), watched: [ep(1), ep(2)], position: 1 })], watched: [nuvioSeen(1), nuvioSeen(2), nuvioSeen(3)] })
  await w.pass()
  assert.equal(w.library[0].state.video_id, ep(4))
  assert.equal(w.library[0].state.timeOffset, 1)
})

test('…and out of Continue Watching when the next one is not out yet', async () => {
  const w = world({ library: [stremioShow({ video: ep(4), watched: [ep(1), ep(2), ep(3)] })], watched: [nuvioSeen(4)] })
  await w.pass()
  assert.deepEqual(ticked(w.library[0]), [ep(1), ep(2), ep(3), ep(4)])
  assert.equal(w.library[0].state.timeOffset, 0)
})

test('"up next" on Stremio is not a resume point for Nuvio, and nothing echoes back', async () => {
  const w = world({ library: [stremioShow()], watched: [nuvioSeen(1), nuvioSeen(2)] })
  await w.pass()
  const after = { ...w.writes }
  assert.deepEqual(await w.pass(), [])
  assert.deepEqual(await w.pass(), [])
  assert.deepEqual(w.writes, after)
  assert.deepEqual(w.data.progress, [])
})

test('opened again on Stremio after it was finished elsewhere: that resume point stays', async () => {
  const w = world({ library: [stremioShow({ at: FINISHED + MIN })], watched: [nuvioSeen(1), nuvioSeen(2)] })
  await w.pass(); await w.pass()
  assert.equal(w.library[0].state.video_id, ep(2))
  assert.equal(w.library[0].state.timeOffset, 30 * MIN)
})

test('paused at 75% on Stremio, which already ticks it: the resume point stays there', async () => {
  const w = world({ library: [stremioShow({ at: FINISHED, watched: [ep(1), ep(2)], position: 45 * MIN, flagged: 1 })], watched: [nuvioSeen(1)] })
  await w.pass(); await w.pass()
  assert.ok(w.data.watched.some((x) => x.episode === 2), 'finished on Nuvio')
  assert.equal(w.library[0].state.video_id, ep(2))
  assert.equal(w.library[0].state.timeOffset, 45 * MIN)
})

test('rewatching an episode on Stremio keeps its resume point', async () => {
  const w = world({ library: [stremioShow({ at: FINISHED, watched: [ep(1), ep(2)] })], watched: [nuvioSeen(1, STOPPED), nuvioSeen(2, STOPPED)] })
  await w.pass(); await w.pass()
  assert.equal(w.library[0].state.timeOffset, 30 * MIN)
})

// What 1.116.0 wrote: ticked, dated with the finish, the resume point untouched.
const DONE = Date.parse('2026-12-10T20:00:00Z')
const PASSED = DONE + 2 * MIN
const moveTo = (label) => ({ at: new Date(PASSED), title: 'Show', what: 'S1 E2 finished', fromLabel: 'x', toLabels: JSON.stringify([label]) })
const leftOnStremio = (savedAt = PASSED) => ({ ...stremioShow({ at: DONE, watched: [ep(1), ep(2)] }), _mtime: new Date(savedAt).toISOString() })

test('a show an earlier version left behind on Stremio is put right, quietly', async () => {
  const w = world({ library: [leftOnStremio()], watched: [nuvioSeen(1, DONE), nuvioSeen(2, DONE)], moves: [moveTo('Stremio')] })
  assert.deepEqual(await w.pass(), [])
  assert.equal(w.library[0].state.video_id, ep(3))
  assert.equal(w.library[0].state.timeOffset, 1)
  assert.equal(w.moves.length, 1, 'not listed as something that moved')
  const writes = w.writes.stremio
  await w.pass()
  assert.equal(w.writes.stremio, writes, 'once')
})

test('…but not one saved in Stremio since, or one SlickSync never wrote', async () => {
  for (const o of [{ library: [leftOnStremio(PASSED + MIN)], moves: [moveTo('Stremio')] }, { library: [leftOnStremio()] }]) {
    const w = world({ ...o, watched: [nuvioSeen(1, DONE), nuvioSeen(2, DONE)] })
    await w.pass(); await w.pass()
    assert.equal(w.library[0].state.video_id, ep(2))
    assert.equal(w.library[0].state.timeOffset, 30 * MIN)
  }
})

test('stopped on Nuvio, finished on Stremio: the resume point goes', async () => {
  const w = world({
    library: [stremioShow({ at: FINISHED, video: ep(3), watched: [ep(1), ep(2)], position: 1 })],
    watched: [nuvioSeen(1, STOPPED)], progress: [nuvioStopped(2, STOPPED), nuvioStopped(4, STOPPED - 60 * MIN)],
  })
  const moved = await w.pass()
  assert.ok(w.data.watched.some((x) => x.episode === 2))
  assert.deepEqual(w.data.progress.map((p) => p.progress_key), [`${SHOW}_s1e4`], 'another episode’s resume point is not touched')
  assert.equal(moved[0].what, '2 episodes · up to S1 E2')
})

test('a Nuvio resume point newer than the finish stays', async () => {
  const w = world({ library: [stremioShow({ at: STOPPED, video: ep(3), watched: [ep(1), ep(2)], position: 1 })], watched: [nuvioSeen(1)], progress: [nuvioStopped(2, FINISHED)] })
  w.deps.now = NOW
  const read = await ADAPTERS.nuvio.read(w.nuvio, '1')
  await ADAPTERS.nuvio.write(w.nuvio, read, [{ key: SHOW, id: SHOW, type: 'series', name: 'Show', changes: { addEpisodes: [{ season: 1, episode: 2, at: STOPPED }] } }], w.deps)
  assert.equal(w.data.progress.length, 1)
})

test('a Nuvio resume point an earlier version left behind goes too', async () => {
  const w = world({ library: [stremioShow({ at: DONE, video: ep(3), watched: [ep(1), ep(2)], position: 1 })], watched: [nuvioSeen(1, DONE), nuvioSeen(2, DONE)], progress: [nuvioStopped(2, DONE - 60 * MIN)], moves: [moveTo('Nuvio · Sam')] })
  assert.deepEqual(await w.pass(), [])
  assert.deepEqual(w.data.progress, [])
})

test('…also behind a newer one of the same show, which stays', async () => {
  const w = world({ library: [stremioShow({ at: DONE, video: ep(3), watched: [ep(1), ep(2)], position: 1 })], watched: [nuvioSeen(1, DONE), nuvioSeen(2, DONE)], progress: [nuvioStopped(2, DONE - 60 * MIN), nuvioStopped(3, DONE, 5 * MIN)], moves: [moveTo('Nuvio · Sam')] })
  await w.pass()
  assert.deepEqual(w.data.progress.map((p) => p.progress_key), [`${SHOW}_s1e3`])
})

test('a film stopped on Nuvio and finished on Stremio leaves Continue Watching', async () => {
  const film = { _id: 'tt9', type: 'movie', name: 'Film', removed: false, temp: false, _mtime: 'x', state: { timeOffset: 0, duration: 100 * MIN, timesWatched: 1, flaggedWatched: 1, lastWatched: new Date(FINISHED).toISOString() } }
  const w = world({ library: [film], progress: [{ content_id: 'tt9', content_type: 'movie', video_id: 'tt9', season: null, episode: null, position: 40 * MIN, duration: 100 * MIN, last_watched: STOPPED, progress_key: 'tt9' }] })
  await w.pass()
  assert.deepEqual(w.data.watched.map((x) => x.content_id), ['tt9'])
  assert.deepEqual(w.data.progress, [])
})

test('undo of a copy brings the resume point back, on both', async () => {
  const w = world({ library: [stremioShow()], progress: [nuvioStopped(2, STOPPED)] })
  const changes = { addEpisodes: [{ season: 1, episode: 2, at: FINISHED }] }
  const items = [{ key: SHOW, id: SHOW, type: 'series', name: 'Show', changes }]
  const deps = { ...w.deps, now: NOW }
  const s = await ADAPTERS.stremio.write(w.stremio, await ADAPTERS.stremio.read(w.stremio, null, deps), items, deps)
  assert.equal(w.library[0].state.video_id, ep(3))
  await ADAPTERS.stremio.undo(w.stremio, s.undo, deps)
  assert.equal(w.library[0].state.video_id, ep(2))
  assert.equal(w.library[0].state.timeOffset, 30 * MIN)
  const n = await ADAPTERS.nuvio.write(w.nuvio, await ADAPTERS.nuvio.read(w.nuvio, '1'), items, deps)
  assert.deepEqual(w.data.progress, [])
  await ADAPTERS.nuvio.undo(w.nuvio, n.undo)
  assert.deepEqual(w.data.progress.map((p) => [p.progress_key, p.position]), [[`${SHOW}_s1e2`, 30 * MIN]])
  assert.deepEqual(w.data.watched, [])
})
