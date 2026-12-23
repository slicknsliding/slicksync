// "Next episode in Continue Watching" (Keep in step, per person, off by
// default): on Jellyfin, AIOStreams and AIOMetadata the episode after one
// moved there as finished is started one second in
// (server/utils/watchCopy/adapters.js startNext).
const test = require('node:test')
const assert = require('node:assert/strict')
const { ADAPTERS, forgetForTests } = require('../server/utils/watchCopy/adapters')
const { createJellyfinProvider, UP_NEXT_MS } = require('../server/providers/jellyfin')
const kis = require('../server/utils/watchCopy/keepInStep')

const NOW = Date.parse('2026-12-22T20:00:00Z')
const FIN = NOW - 5 * 60000
const DAY = 86400000

const ep = (n, more = {}) => ({ itemId: `e${n}`, season: 1, episode: n, aired: NOW - (30 - n) * DAY, missing: false, ...more })
const played = (n, at = NOW - 10 * DAY) => ({ itemId: `e${n}`, type: 'episode', id: 'tt5', seriesName: 'Show', season: 1, episode: n, played: true, playedAt: at, positionMs: 0, durationMs: 1440000 })
const at = (n, positionMs) => ({ ...played(n), played: false, positionMs })
const finished = (...episodes) => ({ key: 'tt5', id: 'tt5', type: 'series', name: 'Show', changes: { addEpisodes: episodes.map((episode) => ({ season: 1, episode, at: FIN })) } })

// A server that keeps what it is told, as the three real ones do.
function server({ kind = 'jellyfin', episodes = [1, 2, 3, 4, 5].map((n) => ep(n)), rows = [], refuseDated = false, refuseAll = false } = {}) {
  const calls = []
  const held = new Map(rows.map((r) => [r.itemId, { ...r }]))
  const row = (id) => held.get(id) || { ...played(Number(id.slice(1))), itemId: id, played: false, playedAt: null }
  const provider = {
    serverKind: kind,
    titleIndex: async () => null,
    findItem: async (id) => (id === 'tt5' ? 'show5' : null),
    episodesOf: async () => episodes,
    watchState: async () => [...held.values()].filter((r) => r.played || r.positionMs > 0),
    runtimeMs: async () => 0,
    setPlayedAt: async (id, when) => { calls.push(['played', id, when]); held.set(id, { ...row(id), played: true, playedAt: when, positionMs: 0 }) },
    setPosition: async (id, pos, profile, when = null) => {
      calls.push(['pos', id, pos, when])
      if (refuseAll) throw new Error('refused')
      if (refuseDated && when) return
      held.set(id, { ...row(id), played: false, positionMs: pos, playedAt: when || NOW })
    },
  }
  const copy = async (item, deps = {}) => {
    const read = await ADAPTERS.jellyfin.read(provider, null)
    calls.length = 0
    return ADAPTERS.jellyfin.write(provider, read, [item], { now: NOW, upNext: true, ...deps })
  }
  const starts = () => calls.filter((c) => c[0] === 'pos' && c[2] === UP_NEXT_MS).map((c) => c[1])
  return { provider, calls, copy, starts }
}

test('reading a server: one second in is the next episode put there, not somewhere they stopped', async () => {
  const only = await ADAPTERS.jellyfin.read(server({ rows: [played(1), at(2, UP_NEXT_MS)] }).provider, null)
  assert.equal(only.state.get('tt5').resume, null)
  assert.equal(only.positions.get('e2'), UP_NEXT_MS, 'still known, so a copy can tell it apart')
  const real = await ADAPTERS.jellyfin.read(server({ rows: [played(1), at(2, UP_NEXT_MS), at(3, 600000)] }).provider, null)
  assert.equal(real.state.get('tt5').resume.episode, 3)
  assert.equal(real.state.get('tt5').resume.position, 600000)
  // A show holding nothing else is not read as a title they have touched.
  const alone = await ADAPTERS.jellyfin.read(server({ rows: [at(2, UP_NEXT_MS)] }).provider, null)
  assert.equal(alone.state.has('tt5'), false)
  assert.equal(alone.positions.get('e2'), UP_NEXT_MS)
})

test('the episode after the one just finished is started one second in, dated just after it', async () => {
  const s = server({ rows: [played(1)] })
  const r = await s.copy(finished(2))
  assert.deepEqual(s.calls, [['played', 'e2', FIN], ['pos', 'e3', UP_NEXT_MS, FIN + 1000]])
  assert.deepEqual(r.undo.positions, [{ itemId: 'e3', before: 0, set: UP_NEXT_MS }])
  assert.deepEqual(r.failed, [])
})

test('off unless asked: a copy without the switch starts nothing', async () => {
  const s = server({ rows: [played(1)] })
  await s.copy(finished(2), { upNext: false })
  assert.deepEqual(s.calls, [['played', 'e2', FIN]])
})

test('several finished at once: only the one after the last is started', async () => {
  const s = server()
  await s.copy(finished(1, 2, 3))
  assert.deepEqual(s.starts(), ['e4'])
})

test('an episode already finished there is passed over; one they are part-way through is left alone', async () => {
  const seen = server({ rows: [played(3)] })
  await seen.copy(finished(2))
  assert.deepEqual(seen.starts(), ['e4'])
  const partWay = server({ rows: [at(3, 600000)] })
  await partWay.copy(finished(2))
  assert.deepEqual(partWay.calls, [['played', 'e2', FIN]], 'e3 keeps its place and nothing else is started')
})

test('a resume point in the same copy is the start: nothing else is put there', async () => {
  const s = server()
  const item = finished(2)
  item.changes.resume = { season: 1, episode: 3, position: 300000, duration: 1440000, at: FIN + 60000 }
  await s.copy(item)
  assert.deepEqual(s.calls.filter((c) => c[0] === 'pos'), [['pos', 'e3', 300000, FIN + 60000]])
})

test('a season\'s last episode carries on into the next season; after the last one there is nothing to start', async () => {
  const episodes = [
    { itemId: 'sp', season: 0, episode: 1, aired: NOW - 5 * DAY, missing: false },
    ep(1), ep(2),
    { itemId: 'n1', season: 2, episode: 1, aired: NOW - DAY, missing: false },
  ]
  const s = server({ episodes })
  await s.copy(finished(2))
  assert.deepEqual(s.starts(), ['n1'], 'the special in between is never started')
  const end = server({ episodes })
  await end.copy({ key: 'tt5', id: 'tt5', type: 'series', changes: { addEpisodes: [{ season: 2, episode: 1, at: FIN }] } })
  assert.deepEqual(end.starts(), [])
})

test('AIOStreams and AIOMetadata list episodes ahead of time: only one that is out is started', async () => {
  for (const kind of ['aiostreams', 'aiometadata']) {
    const ahead = server({ kind, episodes: [ep(1), ep(2), ep(3, { aired: NOW + DAY })] })
    await ahead.copy(finished(2))
    assert.deepEqual(ahead.starts(), [], `${kind}: not out yet`)
    const out = server({ kind, episodes: [ep(1), ep(2), ep(3, { aired: NOW - 1000 })] })
    await out.copy(finished(2))
    assert.deepEqual(out.starts(), ['e3'], `${kind}: out`)
  }
})

test('a date with no time of day is out when that day starts where the account is', async () => {
  // Midnight in Los Angeles on December 23 is 08:00 UTC.
  const episodes = [ep(1), ep(2), ep(3, { aired: Date.parse('2026-12-23T00:00:00Z') })]
  const early = server({ kind: 'aiometadata', episodes })
  await early.copy(finished(2), { timeZone: 'America/Los_Angeles', now: Date.parse('2026-12-23T07:59:00Z') })
  assert.deepEqual(early.starts(), [])
  const onTheDay = server({ kind: 'aiometadata', episodes })
  await onTheDay.copy(finished(2), { timeZone: 'America/Los_Angeles', now: Date.parse('2026-12-23T08:00:00Z') })
  assert.deepEqual(onTheDay.starts(), ['e3'])
})

test('no air date from the server: Cinemeta\'s is used, and with none anywhere nothing is started', async () => {
  const episodes = [ep(1), ep(2), ep(3, { aired: null })]
  const cinemeta = (released) => async () => ({ ok: true, json: async () => ({ meta: { videos: [1, 2, 3].map((n) => ({ id: `tt5:1:${n}`, season: 1, episode: n, released: n === 3 ? released : '2026-11-01T00:00:00.000Z' })) } }) })
  forgetForTests()
  const out = server({ kind: 'aiostreams', episodes })
  await out.copy(finished(2), { fetch: cinemeta('2026-12-20T02:00:00.000Z') })
  assert.deepEqual(out.starts(), ['e3'])
  forgetForTests()
  const ahead = server({ kind: 'aiostreams', episodes })
  await ahead.copy(finished(2), { fetch: cinemeta('2026-12-29T02:00:00.000Z') })
  assert.deepEqual(ahead.starts(), [])
  forgetForTests()
  const unknown = server({ kind: 'aiostreams', episodes })
  await unknown.copy(finished(2), { fetch: async () => ({ ok: false }) })
  assert.deepEqual(unknown.starts(), [])
  forgetForTests()
})

test('a real Jellyfin: an episode it has no file for is passed over, and one it has is out whatever its date', async () => {
  const s = server({ episodes: [ep(1), ep(2), ep(3, { missing: true }), ep(4, { aired: NOW + 30 * DAY })] })
  await s.copy(finished(2))
  assert.deepEqual(s.starts(), ['e4'])
})

test('a show has one such start at a time: an earlier one nobody played is taken off', async () => {
  const s = server({ rows: [played(1), played(2), at(3, UP_NEXT_MS)] })
  await s.copy(finished(4))
  assert.deepEqual(s.calls, [['played', 'e4', FIN], ['pos', 'e5', UP_NEXT_MS, FIN + 1000], ['pos', 'e3', 0, null]])
  // They finish the one that was put there: it is marked, never also sent a position.
  const moved = server({ rows: [played(1), played(2), at(3, UP_NEXT_MS)] })
  await moved.copy(finished(3))
  assert.deepEqual(moved.calls, [['played', 'e3', FIN], ['pos', 'e4', UP_NEXT_MS, FIN + 1000]])
  // The one that is next already has it: nothing is written twice.
  const again = server({ rows: [played(1), at(3, UP_NEXT_MS)] })
  await again.copy(finished(2))
  assert.deepEqual(again.calls, [['played', 'e2', FIN]])
})

test('a start the server refuses never fails the copy of what they finished', async () => {
  const s = server({ refuseAll: true })
  const r = await s.copy(finished(2))
  assert.deepEqual(r.failed, [])
  assert.equal(r.written, 1)
  assert.deepEqual(r.undo.positions, [])
})

test('AIOStreams: a dated start it did not keep is sent again, dated now', async () => {
  const s = server({ kind: 'aiostreams', refuseDated: true })
  await s.copy(finished(2))
  assert.deepEqual(s.calls.filter((c) => c[0] === 'pos'), [['pos', 'e3', UP_NEXT_MS, FIN + 1000], ['pos', 'e3', UP_NEXT_MS, null]])
})

// ------------------------------------------------------------ Keep in step

// One person: Nuvio (sends and receives) and an AIOMetadata sign-in.
function household({ nextUp = false } = {}) {
  const ON = NOW - 60 * 60000
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, nextUp, members: '[]', enabledAt: new Date(ON), lastPassAt: null }
  const moves = []
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', userId: 'u1', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: 'aiometadata' }] },
    jellyfinProfile: { findMany: async () => [] },
    appAccount: { findFirst: async () => null },
    watchSyncSetting: {
      findUnique: async () => setting,
      findMany: async () => [setting],
      update: async ({ data }) => Object.assign(setting, data),
      upsert: async ({ update }) => Object.assign(setting, update),
    },
    watchSyncMove: {
      findMany: async () => moves.slice().reverse(),
      createMany: async ({ data }) => { moves.push(...data) },
      deleteMany: async () => ({ count: 0 }),
    },
  }
  const nuvioData = { watched: [
    { content_id: 'tt5', content_type: 'series', title: 'Show', season: 1, episode: 1, watched_at: ON - DAY },
    { content_id: 'tt5', content_type: 'series', title: 'Show', season: 1, episode: 2, watched_at: FIN },
  ], progress: [], library: [] }
  const sent = { watched: [], progress: [] }
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }],
    getProfileAvatars: async () => new Map(),
    getWatchState: async () => nuvioData,
    pushWatchedItems: async (p, items) => { sent.watched.push(...items); nuvioData.watched.push(...items) },
    pushWatchProgress: async (p, items) => { sent.progress.push(...items) },
    pushLibraryItems: async () => {},
    deleteWatchProgress: async () => {},
  }
  const jf = server({ kind: 'aiometadata', rows: [played(1, ON - DAY)] })
  const deps = { createProvider: (r) => (r.providerType === 'nuvio' ? nuvio : jf.provider), decrypt: (t) => t }
  return { prisma, deps, setting, jf, sent }
}

test('the switch is each person\'s own, and off until they turn it on', async () => {
  const w = household()
  assert.equal((await kis.describe(w.prisma, w.deps, 'acc', 'u1')).nextUp, false)
  const on = await kis.save(w.prisma, w.deps, 'acc', 'u1', { nextUp: true })
  assert.equal(on.nextUp, true)
  assert.equal(w.setting.enabled, true, 'Keep in step itself is as it was')
  // Changing something else keeps it; only true or false changes it.
  assert.equal((await kis.save(w.prisma, w.deps, 'acc', 'u1', { enabled: false, nextUp: 'yes' })).nextUp, true)
  assert.equal((await kis.save(w.prisma, w.deps, 'acc', 'u1', { nextUp: false })).nextUp, false)
})

test('Keep in step, switch off: the finished episode moves and nothing is started', async () => {
  forgetForTests()
  const w = household()
  const moved = await kis.runPerson(w.prisma, w.deps, w.setting, NOW)
  assert.deepEqual(moved.map((m) => [m.title, [...m.to]]), [['Show', ['AIOMetadata']]])
  assert.deepEqual(w.jf.calls, [['played', 'e2', FIN]])
})

test('Keep in step, switch on: the next episode is started there, and never carried back to their other apps', async () => {
  forgetForTests()
  const w = household({ nextUp: true })
  await kis.runPerson(w.prisma, w.deps, w.setting, NOW)
  assert.deepEqual(w.jf.calls, [['played', 'e2', FIN], ['pos', 'e3', UP_NEXT_MS, FIN + 1000]])
  // The pass after: their server now holds episode 3 one second in.
  w.setting.lastPassAt = new Date(NOW)
  w.jf.calls.length = 0
  const again = await kis.runPerson(w.prisma, w.deps, w.setting, NOW + 4 * 60000)
  assert.deepEqual(again, [])
  assert.deepEqual(w.sent.progress, [], 'no resume point reaches Nuvio')
  assert.deepEqual(w.jf.calls, [])
})

// ------------------------------------------------------- the server itself

function fakeServer(routes) {
  const original = global.fetch
  global.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url)
    const key = Object.keys(routes).find((k) => (pathname + '?' + searchParams).includes(k))
    return { ok: true, status: 200, text: async () => JSON.stringify(key ? routes[key](searchParams) : { Items: [] }) }
  }
  return () => { global.fetch = original }
}

test('watch tracking: an episode only put in Continue Watching is not read as something they watched', async () => {
  const episode = (n, UserData) => ({ Type: 'Episode', Id: `e${n}`, SeriesId: 's1', SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: n, RunTimeTicks: 14400000000, UserData })
  const restore = fakeServer({
    '/UserItems/Resume': () => ({ Items: [episode(3, { PlaybackPositionTicks: UP_NEXT_MS * 10000, Played: false, LastPlayedDate: '2026-12-22T19:55:01Z' })] }),
    'Filters=IsPlayed': () => ({ Items: [episode(2, { PlaybackPositionTicks: 0, Played: true, PlayCount: 1, LastPlayedDate: '2026-12-22T19:55:00Z' })] }),
    'Ids=s1': () => ({ Items: [{ Id: 's1', Name: 'Show', ProviderIds: { Imdb: 'tt5' } }] }),
  })
  try {
    const provider = createJellyfinProvider({ serverUrl: 'https://jf.test', token: 't', userId: 'u1', serverId: 'srv-next-1', slicksyncUserId: 'person-next-1' })
    const library = await provider.getLibrary()
    assert.equal(library.length, 1)
    assert.equal(library[0].state.video_id, 'tt5:1:2', 'the show is still on the episode they finished')
    assert.equal(library[0].state.flaggedWatched, 1)
  } finally {
    restore()
    require('../server/utils/jellyfinLive').forgetUser('person-next-1')
  }
})

test('a show\'s episodes come with their air date, and a real Jellyfin says which it has no file for', async () => {
  const Items = [
    { Id: 'a', ParentIndexNumber: 1, IndexNumber: 1, PremiereDate: '2019-05-06T00:00:00.0000000Z', LocationType: 'FileSystem' },
    { Id: 'b', ParentIndexNumber: 1, IndexNumber: 2, LocationType: 'Virtual' },
  ]
  const restore = fakeServer({ '/Shows/s1/Episodes': () => ({ Items }) })
  try {
    const real = createJellyfinProvider({ serverUrl: 'https://jf.test', token: 't', userId: 'u1', serverId: 'srv-next-2' })
    assert.deepEqual(await real.episodesOf('s1'), [
      { itemId: 'a', season: 1, episode: 1, aired: Date.parse('2019-05-06T00:00:00Z'), missing: false },
      { itemId: 'b', season: 1, episode: 2, aired: null, missing: true },
    ])
    // The other two make every title on request: none is ever missing.
    const aio = createJellyfinProvider({ serverUrl: 'https://aio.test/jellyfin', token: 't', userId: 'u1', serverId: 'srv-next-3', serverKind: 'aiostreams' })
    assert.deepEqual((await aio.episodesOf('s1')).map((e) => e.missing), [false, false])
  } finally {
    restore()
  }
})
