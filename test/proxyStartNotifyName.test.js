// The "started watching" alert for a stream named only by an opaque id says
// what Now Playing says: the same file's earlier name, or the title they were
// partway through as a guess - never "a title SlickSync couldn't name yet"
// while the card shows the title.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

// Catch the push instead of sending it (stubbed before the monitor loads it).
const sent = []
const pushPath = path.join(__dirname, '../server/utils/pushNotifications.js')
require.cache[pushPath] = { id: pushPath, filename: pushPath, loaded: true, exports: { notifyPushForType: async (_p, _a, _type, msg) => { sent.push(msg) } } }
// The episode's name comes from a metadata lookup: answered here, never fetched.
const episodeNames = { 'tt33043892:2:6': 'Panic Attack' }
let metadataLookups = 0
const notifyPath = path.join(__dirname, '../server/utils/notify.js')
require.cache[notifyPath] = { id: notifyPath, filename: notifyPath, loaded: true, exports: { fetchMetadata: async (_id, _type, videoId) => { metadataLookups++; return episodeNames[videoId] ? { episode: { title: episodeNames[videoId] } } : null } } }
const { maybeNotifyStart, episodeOfStream } = require('../server/utils/proxyStreamMonitor')._test

const MIN = 60 * 1000
const START = new Date('2026-11-08T20:25:12Z')
const users = [{ id: 'user-1', username: 'NuvioSLICK', email: 'nuvio@example.invalid' }]

function fakePrisma({ row, earlier = [], sessions = [] }) {
  return {
    proxyStreamSession: {
      findMany: async ({ where }) => (where.url ? earlier.filter((e) => where.url.in.includes(e.url)) : []),
      findUnique: async () => row,
    },
    watchSession: { findMany: async () => sessions },
    dismissedContinueWatching: { findFirst: async () => null },
  }
}
const opaqueRow = (o = {}) => ({
  id: 'row-1', url: 'usenet:abc:1:', filename: 'gaIT5CXKja0GUpsv3FEiKwOk3ie7wQHg.mkv', displayName: 'gaIT5CXKja0GUpsv3FEiKwOk3ie7wQHg',
  posterUrl: null, metadataItemId: null, metadataItemType: null, metadataName: null, startTime: START, ...o,
})
const run = async (db, n) => {
  sent.length = 0
  await maybeNotifyStart(fakePrisma(db), 'acct-' + n, null, users, 'NuvioSLICK', 'row-1', db.row.displayName)
  return sent[0]
}

test('an unnamed stream: the title they were partway through, said as a guess', async () => {
  const msg = await run({
    row: opaqueRow(),
    sessions: [{ userId: 'user-1', itemId: 'tt35538033', itemName: 'Resident Evil', itemType: 'movie', poster: 'https://posters/re.jpg', lastPosition: 46 * MIN, totalDuration: 93 * MIN, updatedAt: new Date(START.getTime() - 10 * MIN) }],
  }, 1)
  assert.equal(msg.title, 'NuvioSLICK started watching')
  assert.equal(msg.body, 'Probably Resident Evil - resumed from Continue Watching')
  assert.equal(msg.icon, 'https://posters/re.jpg')
})

test('an unnamed stream of a file played before under its name: that name, for certain', async () => {
  const msg = await run({
    row: opaqueRow(),
    earlier: [{ id: 'old', url: 'usenet:abc:1:', filename: 'Resident.Evil.2026.mkv', displayName: 'Resident Evil (2026)', posterUrl: 'https://posters/p.jpg', metadataItemId: 'tt35538033', metadataItemType: 'movie', metadataName: 'Resident Evil' }],
  }, 2)
  assert.match(msg.body, /^Resident Evil/)
  assert.doesNotMatch(msg.body, /Probably/)
})

test('nothing to go on: it still says the title is not known yet', async () => {
  const msg = await run({ row: opaqueRow() }, 3)
  assert.equal(msg.body, 'a title SlickSync couldn’t name yet')
})

test('a named stream is unchanged', async () => {
  const msg = await run({ row: opaqueRow({ filename: 'Some.Film.2020.mkv', displayName: 'Some Film (2020)' }) }, 4)
  assert.equal(msg.body, 'Some Film (2020)')
})

// A show matched under its own name: the matched name replaces the whole
// stream name, SxxExx included, so the episode is read back from the stream
// name and said the way every other "started watching" says it.
const dexterRow = (o = {}) => opaqueRow({
  filename: 'Dexter.Vzkriseni.S02E06.mkv', displayName: 'Dexter  Vzkříšení S02E06 Panický záchvat',
  posterUrl: 'https://posters/dexter.jpg', metadataItemId: 'tt33043892', metadataItemType: 'series', metadataName: 'Dexter: Resurrection', ...o,
})

test('a matched show says which episode, with its name', async () => {
  const msg = await run({ row: dexterRow() }, 5)
  assert.equal(msg.body, 'Dexter: Resurrection S2E6 - Panic Attack')
  assert.equal(msg.icon, 'https://posters/dexter.jpg')
})

test('a matched show whose episode name is not found still says which episode', async () => {
  const msg = await run({ row: dexterRow({ displayName: 'Dexter  Vzkříšení S02E09 Neco', filename: 'x.S02E09.mkv' }) }, 6)
  assert.equal(msg.body, 'Dexter: Resurrection S2E9')
})

test('a matched film is unchanged, and no episode is looked up for it', async () => {
  const before = metadataLookups
  const msg = await run({ row: opaqueRow({ filename: 'Steps.2026.mkv', displayName: 'Neségry (2026)', metadataItemId: 'tt14413964', metadataItemType: 'movie', metadataName: 'Steps' }) }, 7)
  assert.equal(msg.body, 'Steps (2026)')
  assert.equal(metadataLookups, before)
})

test('a show matched before its name was kept shows the stream name, marker and all, once', async () => {
  const msg = await run({ row: dexterRow({ metadataName: null }) }, 8)
  assert.equal(msg.body, 'Dexter  Vzkříšení S02E06 Panický záchvat')
})

test('episodeOfStream: a show without SxxExx in its name, or unmatched, has no episode', async () => {
  assert.equal(await episodeOfStream(dexterRow({ displayName: 'Dexter  Vzkříšení' , filename: 'Dexter.mkv' })), null)
  assert.equal(await episodeOfStream(dexterRow({ metadataItemId: null })), null)
  assert.deepEqual(await episodeOfStream(dexterRow()), { season: 2, episode: 6, videoId: 'tt33043892:2:6', episodeName: 'Panic Attack' })
})
