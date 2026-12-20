const test = require('node:test')
const assert = require('node:assert/strict')
const { processLibraryItem } = require('../server/utils/metricsProcessor')

global.fetch = async () => { throw new Error('offline in tests') }

// The history rows only; everything else answers null.
function makeDb(rows = []) {
  const models = {
    episodeWatchHistory: {
      findUnique: async ({ where }) => rows.find((r) => r.videoId === where.accountId_userId_videoId.videoId) || null,
      findFirst: async ({ where }) => rows.find((r) => r.showId === where.showId && r.userId === where.userId) || null,
      upsert: async ({ create }) => { if (!rows.some((r) => r.videoId === create.videoId)) rows.push(create) },
    },
    $transaction: async () => {},
  }
  const prisma = new Proxy(models, { get: (t, name) => t[name] || new Proxy({}, { get: () => async () => null }) })
  return { prisma, rows, ids: () => rows.map((r) => r.videoId) }
}

const SHOW = 'tt0096697'
const at = (episode, state) => ({
  _id: SHOW, type: 'series', name: 'The Simpsons', _mtime: new Date().toISOString(),
  state: { lastWatched: new Date().toISOString(), duration: 1400000, timeWatched: 0, overallTimeWatched: 0, timeOffset: 0, video_id: `${SHOW}:1:${episode}`, ...state },
})
const pass = (db, item) => processLibraryItem(db.prisma, 'acct', 'u1', item, new Date())

test('the next episode Stremio moves on to is not history until it is played', async () => {
  const db = makeDb()
  await pass(db, at(1, { timeWatched: 1300000, timeOffset: 1300000 }))
  await pass(db, at(2, { overallTimeWatched: 1300000, timeOffset: 1 }))
  assert.deepEqual(db.ids(), [`${SHOW}:1:1`])
  await pass(db, at(2, { overallTimeWatched: 1300000, timeWatched: 90000, timeOffset: 90000 }))
  assert.deepEqual(db.ids(), [`${SHOW}:1:1`, `${SHOW}:1:2`])
})

test('a show first seen at its next episode still gets a row', async () => {
  const db = makeDb()
  await pass(db, at(5, { overallTimeWatched: 5000000, timeOffset: 1 }))
  assert.deepEqual(db.ids(), [`${SHOW}:1:5`])
})
