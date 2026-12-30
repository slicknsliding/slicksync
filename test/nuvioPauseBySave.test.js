// A Nuvio app says nothing while it plays and saves the spot at a pause. With a
// stream open, the card used to read "playing" and count on through the pause.
const test = require('node:test')
const assert = require('node:assert/strict')
const { mergeProxyNowPlaying } = require('../server/utils/proxyNowPlaying')

const MIN = 60 * 1000
const START = new Date(Date.now() - 30 * MIN)
const SHOW = { id: 'tt13918446', name: 'A show', type: 'series', season: 1, episode: 1 }
const person = { id: 'nuvio-1', username: 'Nuvio person', providerType: 'nuvio', email: 'household@example.invalid' }

const stream = (lastSeenAfterStart) => ({
  id: 'p1', aiostreamsUser: 'household', url: 'https://example.com/a', filename: 'A.Show.S01E01.mkv',
  displayName: 'A show S01E01', metadataItemId: SHOW.id, metadataName: SHOW.name, metadataItemType: 'series',
  isActive: true, startTime: START, lastSeenAt: new Date(START.getTime() + lastSeenAfterStart), updatedAt: new Date(Date.now() - 5000), requestCount: 4,
})
const prisma = (row) => ({
  proxyStreamSession: { findMany: async ({ where }) => (where.isActive ? [row] : []) },
  watchSession: { findMany: async () => [] },
})
const own = (extra = {}) => ({
  user: { id: person.id, username: person.username }, item: { ...SHOW }, videoId: 'tt13918446:1:1',
  lastPosition: 66000, totalDuration: 3690000, reportedAtTimestamp: START.getTime() + MIN, nuvioSavedAt: START.getTime() + MIN, ...extra,
})
const merge = (row, card) => mergeProxyNowPlaying(prisma(row), 'acc', [person], [card], { isConfirming: () => true })

const ORIGINAL = process.env.AIOSTREAMS_FALLBACK_USER_IDS
process.env.AIOSTREAMS_FALLBACK_USER_IDS = 'nuvio-1'
test.after(() => { if (ORIGINAL === undefined) delete process.env.AIOSTREAMS_FALLBACK_USER_IDS; else process.env.AIOSTREAMS_FALLBACK_USER_IDS = ORIGINAL })

test('a save during the stream, with no reading since, is a pause at that spot', async () => {
  const savedAt = START.getTime() + MIN
  const [card] = await merge(stream(MIN + 20000), own({ nuvioCheckpointAt: savedAt }))
  assert.equal(card.user.id, person.id)
  assert.equal(card.paused, true)
  assert.equal(card.pausedAtTimestamp, savedAt)
  assert.equal(card.reportedAtTimestamp, savedAt)
  assert.equal(card.lastPosition, 66000)
  assert.equal(card.positionAt, null, 'nothing counts on from a pause')
})

test('the stream reading on well after the save is playing again', async () => {
  const [card] = await merge(stream(10 * MIN), own({ nuvioCheckpointAt: START.getTime() + MIN }))
  assert.notEqual(card.paused, true)
  assert.equal(card.pausedAtTimestamp, undefined)
  assert.equal(typeof card.positionAt, 'number')
})

test('a save from the first seconds is the app opening the title, not a pause', async () => {
  const [card] = await merge(stream(20 * MIN), own({ nuvioCheckpointAt: START.getTime() + 5000 }))
  assert.notEqual(card.paused, true)
})

test('a save from before the stream is an earlier viewing', async () => {
  const [card] = await merge(stream(2000), own({ nuvioCheckpointAt: START.getTime() - 60 * MIN }))
  assert.notEqual(card.paused, true)
})

test('no save time from Nuvio itself: never called paused', async () => {
  const [card] = await merge(stream(MIN), own())
  assert.notEqual(card.paused, true)
})
