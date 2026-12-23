// AIOMetadata lists a title's usual runtime, while the place someone stopped is
// in the file they played. A longer cut must not read as finished part-way.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createJellyfinProvider } = require('../server/providers/jellyfin')
const { ADAPTERS } = require('../server/utils/watchCopy/adapters')
const jellyfinLive = require('../server/utils/jellyfinLive')

const MIN = 60 * 1000
const ticks = (ms) => ms * 10000
const LISTED = 179 * MIN
const FILE = 235 * MIN
// How history decides it: nine tenths of the way in.
const finished = (state) => state.timeOffset / state.duration >= 0.9

const movie = (userData) => ({
  Type: 'Movie', Id: 'm1', Name: 'The Two Towers', RunTimeTicks: ticks(LISTED), ProviderIds: { Imdb: 'tt0167261' },
  UserData: { Played: false, LastPlayedDate: '2026-12-20T10:00:00Z', ...userData },
})
// From the release after v4.3.2: the saved place itself, and how far into the file that is.
const stoppedAt = (ms, length = FILE) => movie({ PlaybackPositionTicks: ticks(ms), PlayedPercentage: (ms / length) * 100 })

async function withServer(item, session, run, serverKind = 'aiometadata') {
  const original = global.fetch
  global.fetch = async (url) => {
    const u = String(url)
    let body = { Items: [] }
    if (u.includes('/UserItems/Resume') || u.includes('Filters=IsResumable')) body = { Items: item ? [item] : [] }
    else if (u.includes('/AIOStreams/Activity')) body = { sessions: session ? [session] : [] }
    else if (u.includes('/Sessions')) body = session ? [session] : []
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  try {
    return await run(createJellyfinProvider({ serverUrl: 'https://aiom-length.test/jellyfin/x', token: 't', userId: 'u1', serverKind, serverId: 'srv-length', slicksyncUserId: 'person-length' }))
  } finally {
    global.fetch = original
    jellyfinLive.forgetUser('person-length')
  }
}
const libraryState = (item, session, kind) => withServer(item, session, async (p) => (await p.getLibrary()).find((i) => i._id === 'tt0167261').state, kind)

test('a longer cut stopped part-way is a place to resume, not a finished film', async () => {
  const item = stoppedAt(165 * MIN)
  const state = await libraryState(item)
  assert.equal(state.timeOffset, 165 * MIN)
  assert.equal(state.duration, FILE)
  assert.equal(finished(state), false)

  const { state: titles } = await withServer(item, null, (p) => ADAPTERS.jellyfin.read(p, null))
  const film = titles.get('tt0167261')
  assert.ok(!film.watchedAt)
  assert.equal(film.resume.position, 165 * MIN)
  assert.equal(film.resume.duration, FILE)
})

test('the end of a longer cut, and of a shorter one, still counts as finished', async () => {
  for (const length of [FILE, 150 * MIN]) {
    const item = stoppedAt(length * 0.95, length)
    assert.equal(finished(await libraryState(item)), true)
    const { state: titles } = await withServer(item, null, (p) => ADAPTERS.jellyfin.read(p, null))
    assert.ok(titles.get('tt0167261').watchedAt > 0)
  }
})

test('while a longer cut plays, its saved place gives the length', async () => {
  const { UserData, ...playing } = movie()
  const session = { UserId: 'u1', LastActivityDate: new Date().toISOString(), PlayState: { PositionTicks: ticks(166 * MIN), IsPaused: false }, NowPlayingItem: playing }
  const state = await libraryState(stoppedAt(165 * MIN), session)
  assert.equal(state.timeOffset, 166 * MIN)
  assert.equal(state.duration, FILE)
  assert.equal(finished(state), false)
  // Nothing saved yet: the listed runtime is all there is.
  assert.equal((await libraryState(null, session)).duration, LISTED)
})

test('v4.3.2 and older scale the place to the listed runtime: that runtime stays', async () => {
  const percent = (165 / 235) * 100
  const item = movie({ PlaybackPositionTicks: Math.round((ticks(LISTED) * percent) / 100), PlayedPercentage: percent })
  assert.equal((await libraryState(item)).duration, LISTED)
})

test('no usable percentage, or another kind of server: the listed runtime stays', async () => {
  for (const PlayedPercentage of [undefined, null, 0, 100, 'x']) {
    assert.equal((await libraryState(movie({ PlaybackPositionTicks: ticks(60 * MIN), PlayedPercentage }))).duration, LISTED)
  }
  // The next episode put in Continue Watching sits one second in.
  assert.equal(await withServer(stoppedAt(1000, LISTED), null, async (p) => (await p.watchState())[0].durationMs), LISTED)
  for (const kind of ['jellyfin', 'aiostreams']) assert.equal((await libraryState(stoppedAt(165 * MIN), null, kind)).duration, LISTED)
})
