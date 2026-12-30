// GET /activity: a person's own Now Playing rows carry what the admin page's
// do (position, length, pause, device), and nothing about anyone else.
const test = require('node:test')
const assert = require('node:assert/strict')

const stremio = require('../server/utils/stremio')
stremio.validateStremioAuthKey = async (key) => ({ user: { email: String(key).slice('key-for-'.length) }, addons: [] })
// No lookups on the network: nothing here needs a runtime.
require('../server/utils/notify').fetchMetadata = async () => null

const express = require('express')
const jellyfinLive = require('../server/utils/jellyfinLive')
const makePublicLibraryRouter = require('../server/routes/publicLibrary')

const MIN = 60_000
const person = (id) => ({
  id, accountId: 'acc', username: id, email: `${id}@example.com`, isActive: true, providerType: 'stremio', colorIndex: 0,
  stremioAuthKey: `key-for-${id}@example.com`, nuvioRefreshToken: null, nuvioUserId: null, protectedAddons: null, expiresAt: null,
})

async function serve(t, cursors) {
  const people = [person('ann'), person('bob')]
  const household = { id: 'g', accountId: 'acc', isActive: true, userIds: JSON.stringify(['ann', 'bob']) }
  const empty = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, upsert: async () => null }
  const known = {
    user: {
      ...empty,
      findMany: async () => people,
      findFirst: async ({ where = {} } = {}) => people.find((p) => p.id === where.id) || null,
      findUnique: async ({ where = {} } = {}) => people.find((p) => p.id === where.id) || null,
    },
    group: { ...empty, findMany: async () => [household], findFirst: async () => household },
    watchStateCursor: { ...empty, findMany: async ({ where }) => cursors.filter((c) => !where.userId || where.userId.in.includes(c.userId)) },
  }
  const db = new Proxy(known, { get: (o, k) => o[k] || (typeof k === 'string' && k !== 'then' ? empty : undefined) })
  const app = express()
  app.use('/p', makePublicLibraryRouter({
    prisma: db, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v,
    getCachedLibrary: () => [], setCachedLibrary: () => {}, JWT_SECRET: 'x',
  }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/p/activity?userId=ann`, { headers: { 'x-stremio-auth': 'key-for-ann@example.com' } })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return body.nowPlaying
}

test('a server viewing keeps its position, length, pause and device, for its own person only', async (t) => {
  const viewing = (itemId, name) => ({ itemId, itemType: 'movie', videoId: null, itemName: name, poster: null, positionMs: 4 * MIN, durationMs: 7 * MIN, paused: true, device: { id: 'x', name: 'Living room', client: 'Web' } })
  jellyfinLive.recordLive('ann', [viewing('tt1', 'One')])
  jellyfinLive.recordLive('bob', [viewing('tt2', 'Two')])
  t.after(() => { jellyfinLive.forgetUser('ann'); jellyfinLive.forgetUser('bob') })
  const rows = await serve(t, [])
  assert.deepEqual(rows.map((r) => r.item.id), ['tt1'])
  const [row] = rows
  assert.equal(row.source, 'jellyfin')
  assert.equal(row.lastPosition, 4 * MIN)
  assert.equal(row.totalDuration, 7 * MIN)
  assert.equal(row.paused, true)
  assert.equal(typeof row.positionAt, 'number')
  assert.equal(typeof row.reportedAtTimestamp, 'number')
  assert.deepEqual(row.device, { name: 'Living room', client: 'Web' })
  assert.equal('user' in row, false)
})

test('an AIOStreams app viewing has its position and length too', async (t) => {
  const startAt = new Date(Date.now() - 5 * MIN)
  const rows = await serve(t, [{ userId: 'ann', itemId: 'tt3', itemType: 'movie', itemName: 'Three', startAt, createdAt: startAt, updatedAt: startAt, startPositionMs: 0, durationMs: 90 * MIN }])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].source, 'aiostreams')
  assert.equal(rows[0].totalDuration, 90 * MIN)
  assert.ok(Math.abs(rows[0].lastPosition - 5 * MIN) < 5000)
  assert.equal(typeof rows[0].positionAt, 'number')
  assert.ok(rows[0].playingUntilTimestamp > Date.now())
})
