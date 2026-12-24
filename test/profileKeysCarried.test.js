// The paths that write history rows or carry them elsewhere keep the household
// profile's key (server/utils/profileKeys.js): the record of a wiped title,
// a viewing recorded again under another profile, and the start of the server.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

// Recording an episode looks its title up; the tests use no network.
require('../server/utils/notify').fetchMetadata = async () => null
require('../server/utils/listImport').resolveOmdbKeyForAccount = async () => null
require('../server/utils/watchTogether').checkWatchAhead = async () => {}

const { processLibraryItem } = require('../server/utils/metricsProcessor')
const { archiveGraveyardWipe, restoreTrashItem } = require('../server/utils/trash')

const matches = (row, where) => Object.entries(where).every(([k, v]) => (row[k] ?? null) === v)

function trashStore(tables) {
  const t = { movieWatchHistory: [], episodeWatchHistory: [], watchActivity: [], trashItem: [], ...tables }
  const history = (name) => ({
    findMany: async ({ where }) => t[name].filter((r) => matches(r, where)),
    create: async ({ data }) => { t[name].push(data); return data },
    updateMany: async ({ where, data }) => { const hit = t[name].filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length } },
  })
  const none = { findMany: async () => [] }
  const prisma = {
    movieWatchHistory: history('movieWatchHistory'),
    episodeWatchHistory: history('episodeWatchHistory'),
    watchActivity: history('watchActivity'),
    dismissedContinueWatching: { findMany: async () => [], upsert: async () => {} },
    user: { findFirst: async () => ({ username: 'Kim' }), ...none },
    userProviderCredential: none,
    stremioProfile: none,
    jellyfinProfile: { findMany: async () => [{ accountId: 'a', ownerUserId: 'u1', ownUserId: null, jellyfinUserId: 'aa', name: 'Sam', token: 't', skip: false }] },
    trashItem: {
      create: async ({ data }) => { const r = { id: `tr${t.trashItem.length + 1}`, ...data }; t.trashItem.push(r); return r },
      findFirst: async ({ where }) => t.trashItem.find((r) => matches(r, where)) || null,
      delete: async ({ where }) => { t.trashItem = t.trashItem.filter((r) => r.id !== where.id) },
    },
  }
  return { t, prisma }
}

const row = (id, data) => ({ id, accountId: 'a', userId: 'u1', profileLabel: 'Sam', ...data })

test('the record of a wiped title keeps the keys beside its rows, and restoring puts them back', async () => {
  // Keys no profile is listed under, so only the record can give them back.
  const { t, prisma } = trashStore({
    episodeWatchHistory: [row('e1', { showId: 'tt9', videoId: 'tt9:1:1', profileKey: 'jellyfin:id:e1' }), row('e2', { showId: 'tt9', videoId: 'tt9:1:2', profileKey: 'jellyfin:id:e2' })],
    movieWatchHistory: [row('m1', { itemId: 'tt9', profileKey: 'jellyfin:id:m1' })],
  })
  const item = await archiveGraveyardWipe(prisma, 'a', 'u1', 'tt9')
  const record = JSON.parse(item.payload)
  for (const r of [...record.episodes, ...record.movies]) assert.equal('profileKey' in r, false, `${r.id} is kept without its key`)
  assert.deepEqual(record.profileKeys, { e1: 'jellyfin:id:e1', e2: 'jellyfin:id:e2', m1: 'jellyfin:id:m1' })

  t.episodeWatchHistory = []
  t.movieWatchHistory = []
  await restoreTrashItem(prisma, 'a', item.id)
  assert.deepEqual([...t.episodeWatchHistory, ...t.movieWatchHistory].map((r) => [r.id, r.profileKey]), [['e1', 'jellyfin:id:e1'], ['e2', 'jellyfin:id:e2'], ['m1', 'jellyfin:id:m1']])
})

test('a wiped title recorded before keys comes back keyed to the profile with the row\'s name', async () => {
  const { t, prisma } = trashStore({})
  t.trashItem.push({ id: 'old', accountId: 'a', kind: 'wipe', label: 'Show', payload: JSON.stringify({ userId: 'u1', showId: 'tt9', episodes: [row('e1', { showId: 'tt9' })], movies: [row('m1', { itemId: 'tt9' })], dismissals: [] }) })
  await restoreTrashItem(prisma, 'a', 'old')
  assert.deepEqual([...t.episodeWatchHistory, ...t.movieWatchHistory].map((r) => r.profileKey), ['jellyfin:id:aa', 'jellyfin:id:aa'])
})

test('a film and an episode watched again under another household profile take its name and its key', async () => {
  const rows = { movieWatchHistory: null, episodeWatchHistory: null }
  const history = (name) => ({
    findUnique: async () => rows[name],
    findFirst: async () => rows[name],
    upsert: async ({ create, update }) => { rows[name] = rows[name] ? { ...rows[name], ...update } : { ...create } },
  })
  const prisma = {
    appAccount: { findFirst: async () => ({ sync: {} }) },
    watchSnapshot: { findFirst: async () => null, findMany: async () => [], upsert: async () => {} },
    watchActivity: { findFirst: async () => null, findMany: async () => [], create: async () => {} },
    watchSession: { findUnique: async () => ({ durationSeconds: 600 }) },
    movieWatchHistory: history('movieWatchHistory'),
    episodeWatchHistory: history('episodeWatchHistory'),
    $transaction: async (ops) => Promise.all(ops),
  }
  const watch = async (profileLabel, profileKey) => {
    const state = { profileLabel, profileKey, timeWatched: 600000, timeOffset: 600000, duration: 3600000, lastWatched: '2026-10-21T15:00:00.000Z' }
    const poster = 'https://img.example.com/p.jpg'
    await processLibraryItem(prisma, 'a', 'u1', { _id: 'tt1', type: 'movie', name: 'Film', poster, state }, new Date())
    await processLibraryItem(prisma, 'a', 'u1', { _id: 'tt9', type: 'series', name: 'Show', poster, state: { ...state, video_id: 'tt9:1:1' } }, new Date())
  }
  const who = () => Object.values(rows).map((r) => [r?.profileLabel, r?.profileKey])
  await watch('Sam', 'jellyfin:id:aa')
  assert.deepEqual(who(), [['Sam', 'jellyfin:id:aa'], ['Sam', 'jellyfin:id:aa']])
  await watch('Kid', 'jellyfin:id:bb')
  assert.deepEqual(who(), [['Kid', 'jellyfin:id:bb'], ['Kid', 'jellyfin:id:bb']])
})

test('the server keys older viewings when it starts', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8')
  assert.match(source, /^\s*require\('\.\/utils\/profileKeys'\)\.keyHistory\(prisma\)/m)
})
