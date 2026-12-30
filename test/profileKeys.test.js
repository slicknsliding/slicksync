// Household profiles named by their server user id (server/utils/profileKeys.js):
// the readers take a name or an id, a viewing's history carries the id beside
// the name, and viewings from before are given theirs.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const keys = require('../server/utils/profileKeys')
const watchCopy = require('../server/utils/watchCopy')
const { createJellyfinProvider } = require('../server/providers/jellyfin')
const { processLibraryItem } = require('../server/utils/metricsProcessor')
const { removeViewing, restoreViewing } = require('../server/utils/removeViewing')
const { migrateTable } = require('../server/utils/userMerge')
const { moveProfileHistory } = require('../server/utils/nuvioProfiles')
const screenTime = require('../server/utils/screenTime')

const SAM = '5a1e0c9d-77B2-4f10-9a3e-0c1d2e3f4a5b'
const SAM_PLAIN = '5a1e0c9d77b24f109a3e0c1d2e3f4a5b'

test('a server user is written one way, whatever its dashes and case', () => {
  assert.equal(keys.refOf(SAM), `id:${SAM_PLAIN}`)
  assert.equal(keys.sideOf(SAM), `jellyfin:id:${SAM_PLAIN}`)
  assert.equal(keys.sideOf(SAM_PLAIN.toUpperCase()), keys.sideOf(SAM))
  assert.equal(keys.userIdOf(`id:${SAM}`), SAM_PLAIN)
  assert.equal(keys.userIdOf(`id:${SAM_PLAIN.toUpperCase()}`), SAM_PLAIN)
  for (const name of ['Sam', 'id', 'id:', 'kid:1', 'Sam id:5a', null, '']) assert.equal(keys.userIdOf(name), null, `${name} is a name`)
})

test('a side by id and a side by name both parse, and can\'t be taken for each other', () => {
  const byId = watchCopy.parseSide(keys.sideOf(SAM), 'me')
  assert.deepEqual(byId, { provider: 'jellyfin', profile: `id:${SAM_PLAIN}`, personId: 'me' })
  assert.deepEqual(watchCopy.parseSide(`owner|${keys.sideOf(SAM)}`, 'me'), { provider: 'jellyfin', profile: `id:${SAM_PLAIN}`, personId: 'owner' })
  assert.deepEqual(watchCopy.parseSide('jellyfin:Sam%20Jr', 'me'), { provider: 'jellyfin', profile: 'Sam Jr', personId: 'me' })
  assert.deepEqual(watchCopy.parseSide('jellyfin', 'me'), { provider: 'jellyfin', profile: null, personId: 'me' })
  // A name is encoded into its side, so it never holds a colon of its own.
  for (const name of ['id:abc', `id:${SAM_PLAIN}`, 'a:b']) {
    const side = `jellyfin:${encodeURIComponent(name)}`
    assert.equal(side.split(':').length, 2)
    assert.notEqual(side, keys.sideOf(name.slice(3)))
  }
})

function household(tracked) {
  const seen = []
  const original = global.fetch
  global.fetch = async (url, opts) => {
    const { pathname, searchParams } = new URL(url)
    const token = /Token="([^"]+)"/.exec(String(opts?.headers?.Authorization || ''))?.[1]
    seen.push(`${token} ${opts?.method || 'GET'} ${pathname}`)
    let body = { Items: [] }
    if (pathname.endsWith('/Items') && searchParams.get('Filters') === 'IsPlayed') {
      body = token === 'sam-token'
        ? { Items: [{ Type: 'Movie', Id: 'k1', Name: 'Paddington', RunTimeTicks: 57000000000, ProviderIds: { Imdb: 'tt1109624' }, UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: '2026-10-02T18:00:00Z' } }] }
        : { Items: [{ Type: 'Movie', Id: 'o1', Name: 'Heat', RunTimeTicks: 102000000000, ProviderIds: { Imdb: 'tt0113277' }, UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: '2026-10-01T21:00:00Z' } }] }
    }
    if (pathname.endsWith('/Sessions')) body = []
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  const make = (serverId, slicksyncUserId = `person-${serverId}`) => createJellyfinProvider({
    serverUrl: 'https://aio.test/jellyfin', token: 'owner-token', userId: '0WNER-00', serverKind: 'aiostreams', serverId, slicksyncUserId,
    resolveProfiles: async () => tracked(),
  })
  return { seen, make, restore: () => { global.fetch = original } }
}

test('provider: a profile is found by its id, renamed or not; the sign-in\'s own id is the sign-in; an id nobody has is nobody', async () => {
  let rows = [{ id: 'p1', jellyfinUserId: SAM, name: 'Sam', token: 'sam-token' }]
  const h = household(() => rows)
  try {
    const provider = h.make('srv-keys-1')
    await provider.setPlayed('i1', true, `id:${SAM_PLAIN}`)
    await provider.setPlayed('i1', true, `id:${SAM.toUpperCase()}`)
    await provider.setPlayed('i1', true, 'Sam')
    await provider.setPlayed('i1', true, 'id:0wner00')
    await provider.setPlayed('i1', true)
    assert.deepEqual(h.seen, [
      'sam-token POST /jellyfin/UserPlayedItems/i1', 'sam-token POST /jellyfin/UserPlayedItems/i1', 'sam-token POST /jellyfin/UserPlayedItems/i1',
      'owner-token POST /jellyfin/UserPlayedItems/i1', 'owner-token POST /jellyfin/UserPlayedItems/i1',
    ])
    h.seen.length = 0
    const gone = (e) => e.code === 'PROFILE_NOT_SIGNED_IN' && e.status === 409
    await assert.rejects(() => provider.setPlayed('i1', true, 'id:0123456789abcdef0123456789abcdef'), (e) => gone(e) && /^That profile is not signed in/.test(e.message))
    assert.deepEqual(h.seen, [], 'never the main sign-in instead')

    // Renamed on the server: the id still finds it, the old name no longer does.
    rows = [{ id: 'p1', jellyfinUserId: SAM, name: 'Samuel', token: 'sam-token' }]
    const renamed = h.make('srv-keys-2')
    await renamed.setPlayed('i1', true, `id:${SAM_PLAIN}`)
    assert.deepEqual(h.seen, ['sam-token POST /jellyfin/UserPlayedItems/i1'])
    await assert.rejects(() => renamed.setPlayed('i1', true, 'Sam'), (e) => gone(e) && /^Sam is not signed in/.test(e.message))

    // A profile whose name reads like an id is still found by that name.
    rows = [{ id: 'p2', jellyfinUserId: 'aa11', name: 'id:kid', token: 'sam-token' }]
    h.seen.length = 0
    await h.make('srv-keys-3').setPlayed('i1', true, 'id:kid')
    assert.deepEqual(h.seen, ['sam-token POST /jellyfin/UserPlayedItems/i1'])
  } finally {
    h.restore()
  }
})

test('provider: a household profile\'s viewing carries its id beside its name; the person\'s own carries neither', async () => {
  const h = household(() => [{ id: 'p1', jellyfinUserId: SAM, name: 'Sam', token: 'sam-token' }])
  try {
    const library = await h.make('srv-keys-4', 'person-keys-4').getLibrary()
    const byId = Object.fromEntries(library.map((i) => [i._id, i]))
    assert.equal(byId.tt1109624.state.profileLabel, 'Sam')
    assert.equal(byId.tt1109624.state.profileKey, `jellyfin:id:${SAM_PLAIN}`)
    assert.equal(byId.tt0113277.state.profileLabel, undefined)
    assert.equal(byId.tt0113277.state.profileKey, undefined)
  } finally {
    h.restore()
    require('../server/utils/jellyfinLive').forgetUser('person-keys-4')
  }
})

test('copy page: a place named by id is read with that profile\'s sign-in, and a signed-out one is called by the name it has now', async () => {
  let tracked = [{ id: 'p1', jellyfinUserId: SAM, name: 'Samuel', token: 'sam-token' }]
  let listed = [{ jellyfinUserId: SAM, name: 'Samuel' }]
  const h = household(() => tracked)
  const prisma = {
    user: { findFirst: async () => ({ id: 'J', accountId: 'acc', username: 'Jo', providerType: 'jellyfin', jellyfinToken: 'owner-token', jellyfinServerUrl: 'https://aio.test/jellyfin', jellyfinUserId: '0WNER-00', jellyfinServerKind: 'aiostreams' }) },
    userProviderCredential: { findMany: async () => [] },
    jellyfinProfile: { findMany: async () => listed },
  }
  const deps = { decrypt: (t) => t, createProvider: () => h.make('srv-keys-5') }
  try {
    const read = await watchCopy.readSide(prisma, deps, 'acc', 'J', keys.sideOf(SAM))
    assert.equal(read.profile, `id:${SAM_PLAIN}`)
    assert.ok(read.read.state.has('tt1109624'), 'Sam\'s viewing')
    assert.ok(h.seen.length && h.seen.every((s) => s.startsWith('sam-token ')), h.seen.join(' | '))

    tracked = []
    h.seen.length = 0
    await assert.rejects(watchCopy.readSide(prisma, deps, 'acc', 'J', keys.sideOf(SAM)), (e) => e.status === 409 && /^Samuel’s AIOStreams sign-in needs reconnecting/.test(e.message))
    listed = []
    await assert.rejects(watchCopy.readSide(prisma, deps, 'acc', 'J', keys.sideOf(SAM)), (e) => e.status === 409 && /^That profile’s AIOStreams sign-in needs reconnecting/.test(e.message))
    assert.deepEqual(h.seen, [], 'nothing was read as the main sign-in')
  } finally {
    h.restore()
  }
})

// Tests read the two tracked schema files, never the generated schema.prisma.
const SCHEMAS = ['schema.sqlite.prisma', 'schema.postgres.prisma']
const TABLES = { MovieWatchHistory: 'movie_watch_history', EpisodeWatchHistory: 'episode_watch_history', WatchActivity: 'watch_activity' }

test('schema: the three history tables hold the key in both schemas, and the Postgres migration adds it to each', () => {
  for (const file of SCHEMAS) {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', file), 'utf8')
    for (const [model, table] of Object.entries(TABLES)) {
      const start = schema.indexOf(`\nmodel ${model} {`)
      assert.ok(start >= 0, `${model} is in ${file}`)
      const body = schema.slice(start, schema.indexOf('\n}', start))
      assert.match(body, /\n\s+profileKey\s+String\?/, `${model}.profileKey in ${file}`)
      assert.match(body, /\n\s+profileLabel\s+String\?/, `${model} keeps the name`)
      assert.ok(body.includes(`@@map("${table}")`), `${model} is ${table}`)
    }
  }
  const dir = path.join(__dirname, '..', 'prisma', 'migrations')
  const sql = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'migration.sql'))).sort()
    .map((d) => fs.readFileSync(path.join(dir, d, 'migration.sql'), 'utf8')).join('\n')
  for (const table of Object.values(TABLES)) {
    assert.ok(sql.includes(`ALTER TABLE IF EXISTS "${table}" ADD COLUMN IF NOT EXISTS "profileKey" TEXT;`), `${table} gets the column, and a second run changes nothing`)
  }
})

test('watch time: a household profile\'s carries its key, and a name that isn\'t a household profile\'s never does', async () => {
  const record = async (state) => {
    const transactions = []
    const prisma = {
      appAccount: { findFirst: async () => ({ sync: { accountTimezone: 'America/Los_Angeles' } }) },
      watchSnapshot: {
        findFirst: async (args) => (args.where.date && typeof args.where.date === 'object' && 'lte' in args.where.date ? { overallTimeWatched: '1000000', timeOffset: null } : null),
        upsert: (args) => ({ __op: 'watchSnapshot.upsert', args }),
      },
      watchActivity: { findFirst: async () => null, create: (args) => ({ __op: 'watchActivity.create', args }) },
      $transaction: async (ops) => { transactions.push(ops); return ops },
    }
    const item = { _id: 'tt1234567', type: 'movie', name: 'Test Item', poster: 'https://img.example.com/p.jpg', state: { overallTimeWatched: String(1000000 + 120000), lastWatched: new Date().toISOString(), ...state } }
    await processLibraryItem(prisma, 'acct-1', 'user-1', item, new Date())
    return transactions.flat().find((o) => o.__op === 'watchActivity.create').args.data
  }
  const sam = await record({ profileLabel: 'Sam', profileKey: keys.sideOf(SAM) })
  assert.equal(sam.profileLabel, 'Sam')
  assert.equal(sam.profileKey, `jellyfin:id:${SAM_PLAIN}`)
  const nuvio = await record({ nuvioProfile: 'Kids', profileKey: keys.sideOf(SAM) })
  assert.equal(nuvio.profileLabel, 'Kids')
  assert.equal(nuvio.profileKey, null)
  assert.equal((await record({})).profileKey, null)
})

test('records: rows are kept without their key, and get it back', () => {
  const kept = {}
  const rows = keys.forRecord([{ id: 'r1', itemId: 'tt1', profileLabel: 'Sam', profileKey: 'jellyfin:id:aa' }, { id: 'r2', itemId: 'tt2', profileLabel: null, profileKey: null }, { id: 'r3', itemId: 'tt3' }], kept)
  assert.deepEqual(rows, [{ id: 'r1', itemId: 'tt1', profileLabel: 'Sam' }, { id: 'r2', itemId: 'tt2', profileLabel: null }, { id: 'r3', itemId: 'tt3' }])
  assert.deepEqual(kept, { r1: 'jellyfin:id:aa' })
  assert.deepEqual(rows.map((r) => keys.fromRecord(r, kept)), [{ id: 'r1', itemId: 'tt1', profileLabel: 'Sam', profileKey: 'jellyfin:id:aa' }, { id: 'r2', itemId: 'tt2', profileLabel: null }, { id: 'r3', itemId: 'tt3' }])
  // A record from before the key has no keys beside its rows.
  assert.deepEqual(keys.fromRecord({ id: 'r1', itemId: 'tt1' }, undefined), { id: 'r1', itemId: 'tt1' })
  assert.deepEqual(keys.forRecord(null, kept), [])
})

// `others`: sign-ins and Stremio profiles beside the household -
// { users, credentials, stremioProfiles }, each a list of rows.
function store(tables, profiles = null, others = {}) {
  const t = { movieWatchHistory: [], episodeWatchHistory: [], watchActivity: [], watchSession: [], trash: [], ...tables }
  const match = (row, where) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k])
      const x = new Date(row[k]).getTime()
      return (!v.gte || x >= new Date(v.gte).getTime()) && (!v.lt || x < new Date(v.lt).getTime())
    }
    return (row[k] ?? null) === v
  })
  const model = (name) => ({
    findMany: async ({ where }) => t[name].filter((r) => match(r, where)),
    deleteMany: async ({ where }) => { const before = t[name].length; t[name] = t[name].filter((r) => !match(r, where)); return { count: before - t[name].length } },
    create: async ({ data }) => { if (t[name].some((r) => r.id === data.id)) throw new Error('exists'); t[name].push(data); return data },
    updateMany: async ({ where, data }) => { const rows = t[name].filter((r) => match(r, where)); for (const r of rows) Object.assign(r, data); return { count: rows.length } },
  })
  const prisma = {
    user: {
      findFirst: async ({ where }) => (where.accountId === 'a' ? { id: where.id, username: 'Gary' } : null),
      findMany: async ({ where }) => (others.users || []).filter((r) => match(r, where)),
    },
    userProviderCredential: { findMany: async ({ where }) => (others.credentials || []).filter((r) => match(r, where)) },
    stremioProfile: { findMany: async ({ where }) => (others.stremioProfiles || []).filter((r) => match(r, where)) },
    movieWatchHistory: model('movieWatchHistory'), episodeWatchHistory: model('episodeWatchHistory'),
    watchActivity: model('watchActivity'), watchSession: model('watchSession'),
    trashItem: { create: async ({ data }) => { const r = { id: 'tr1', ...data }; t.trash.push(r); return r } },
    $transaction: async (ops) => Promise.all(ops),
  }
  if (profiles) {
    prisma.jellyfinProfile = {
      findMany: async ({ where }) => profiles.filter((p) => !where.OR || where.OR.some((c) => (c.ownerUserId?.in || []).includes(p.ownerUserId) || (c.ownUserId?.in || []).includes(p.ownUserId))),
    }
  }
  return { t, prisma }
}

const DAY = { day: '2026-10-21', from: '2026-10-21T00:00:00.000Z', to: '2026-10-22T00:00:00.000Z' }
const viewing = (key) => ({
  episodeWatchHistory: [{ id: 'e1', accountId: 'a', userId: 'u1', videoId: 'tt9:1:2', showName: 'Show', season: 1, episode: 2, profileLabel: 'Sam', ...(key ? { profileKey: key } : {}), watchedAt: new Date('2026-10-21T15:18:00Z') }],
  watchActivity: [{ id: 'w1', accountId: 'a', userId: 'u1', itemId: 'tt9', videoId: 'tt9:1:2', profileLabel: 'Sam', ...(key ? { profileKey: key } : {}), date: new Date('2026-10-21T00:00:00Z'), watchTimeSeconds: 2820 }],
})

test('Remove from Activity: the Trash record holds no key on its rows, and putting it back gives each row its own again', async () => {
  // Sam was renamed since, and another profile is called Sam now.
  const profiles = [{ accountId: 'a', ownerUserId: 'u1', ownUserId: null, jellyfinUserId: 'bb', name: 'Sam', token: 't', skip: false }]
  const { t, prisma } = store(viewing('jellyfin:id:aa'), profiles)
  await removeViewing(prisma, 'a', 'u1', { itemId: 'tt9', videoId: 'tt9:1:2', ...DAY })
  const payload = JSON.parse(t.trash[0].payload)
  for (const row of [...payload.episodes, ...payload.activity]) assert.equal('profileKey' in row, false, 'a version from before the key can put this row back')
  assert.deepEqual(payload.profileKeys, { e1: 'jellyfin:id:aa', w1: 'jellyfin:id:aa' })
  assert.equal(t.episodeWatchHistory.length + t.watchActivity.length, 0)
  const { restored } = await restoreViewing(prisma, payload)
  assert.equal(restored, 2)
  assert.equal(t.episodeWatchHistory[0].profileKey, 'jellyfin:id:aa', 'the profile it was watched on, not whoever has the name now')
  assert.equal(t.watchActivity[0].profileKey, 'jellyfin:id:aa')
})

test('Remove from Activity: a record from before the key is put back and keyed by the profile that has its name', async () => {
  const profiles = [{ accountId: 'a', ownerUserId: 'u1', ownUserId: null, jellyfinUserId: 'BB-11', name: 'Sam', token: 't', skip: false }]
  const { t, prisma } = store(viewing(null), profiles)
  await removeViewing(prisma, 'a', 'u1', { itemId: 'tt9', videoId: 'tt9:1:2', ...DAY })
  const payload = JSON.parse(t.trash[0].payload)
  assert.equal('profileKeys' in payload, false, 'nothing to keep beside the rows')
  await restoreViewing(prisma, payload)
  assert.equal(t.episodeWatchHistory[0].profileKey, 'jellyfin:id:bb11')
  assert.equal(t.watchActivity[0].profileKey, 'jellyfin:id:bb11')
})

test('a merge\'s record keeps the rows it moved and the rows it replaced without their key, and the keys beside them', async () => {
  const rows = [
    { id: 'd1', accountId: 'a', userId: 'donor', itemId: 'tt1', watchedAt: new Date('2026-10-02'), profileLabel: 'Sam', profileKey: 'jellyfin:id:aa' },
    { id: 'd2', accountId: 'a', userId: 'donor', itemId: 'tt2', watchedAt: new Date('2026-10-02'), profileLabel: null, profileKey: null },
    { id: 's1', accountId: 'a', userId: 'keeper', itemId: 'tt1', watchedAt: new Date('2026-10-01'), profileLabel: 'Kim', profileKey: 'jellyfin:id:cc' },
  ]
  const tx = {
    movieWatchHistory: {
      findMany: async ({ where }) => rows.filter((r) => r.userId === where.userId).map((r) => ({ ...r })),
      findFirst: async ({ where }) => rows.find((r) => r.userId === where.userId && r.itemId === where.itemId) || null,
      update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
      delete: async ({ where }) => { rows.splice(rows.findIndex((r) => r.id === where.id), 1) },
    },
  }
  const archive = { donorRows: {}, overwrittenSurvivorRows: {} }
  await migrateTable(tx, 'movieWatchHistory', 'keeper', 'donor', 'watchedAt', (row) => ({ userId: 'keeper', itemId: row.itemId }), { archive })
  const recorded = [...archive.donorRows.movieWatchHistory, ...archive.overwrittenSurvivorRows.movieWatchHistory]
  assert.deepEqual(recorded.map((r) => r.id), ['d1', 'd2', 's1'])
  for (const row of recorded) assert.equal('profileKey' in row, false)
  assert.deepEqual(archive.profileKeys, { d1: 'jellyfin:id:aa', s1: 'jellyfin:id:cc' })
  // The rows that moved keep theirs where they are.
  assert.deepEqual(rows.map((r) => [r.id, r.userId, r.profileKey]), [['d1', 'keeper', 'jellyfin:id:aa'], ['d2', 'keeper', null]])
  assert.deepEqual(keys.fromRecord(archive.overwrittenSurvivorRows.movieWatchHistory[0], archive.profileKeys).profileKey, 'jellyfin:id:cc')
})

const profile = (over) => ({ accountId: 'a', ownerUserId: 'owner', ownUserId: null, jellyfinUserId: 'aa', name: 'Sam', token: 'tok', skip: false, ...over })
const seen = (id, userId, profileLabel, profileKey = null) => ({ id, accountId: 'a', userId, itemId: `tt-${id}`, profileLabel, profileKey })

test('older viewings: each household profile\'s rows get its key, in all three tables, once', async () => {
  const { t, prisma } = store({
    movieWatchHistory: [seen('m1', 'owner', 'Sam'), seen('m2', 'owner', null), seen('m3', 'other', 'Sam')],
    episodeWatchHistory: [seen('e1', 'owner', 'Sam'), seen('e2', 'owner', 'Kim')],
    watchActivity: [seen('w1', 'owner', 'Sam'), seen('w2', 'owner', 'Kim', 'jellyfin:id:old')],
  }, [profile({ jellyfinUserId: SAM }), profile({ jellyfinUserId: 'CC-22', name: 'Kim', token: null })])
  assert.deepEqual(await keys.keyHistory(prisma), { keyed: 4, unsure: 0 })
  const key = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.profileKey]))
  assert.deepEqual(key(t.movieWatchHistory), { m1: `jellyfin:id:${SAM_PLAIN}`, m2: null, m3: null }, 'the main sign-in\'s own, and someone else\'s Sam, are left')
  assert.deepEqual(key(t.episodeWatchHistory), { e1: `jellyfin:id:${SAM_PLAIN}`, e2: 'jellyfin:id:cc22' }, 'a profile that isn\'t signed in still has its viewing keyed')
  assert.deepEqual(key(t.watchActivity), { w1: `jellyfin:id:${SAM_PLAIN}`, w2: 'jellyfin:id:old' }, 'a row that has a key is never touched')
  assert.deepEqual(await keys.keyHistory(prisma), { keyed: 0, unsure: 0 }, 'a second run changes nothing')
})

test('older viewings: a name two profiles have goes to the one being read; with no way to tell, it is left alone', async () => {
  // The row of an earlier configuration is still there under the same name.
  const told = store({ movieWatchHistory: [seen('m1', 'owner', 'Sam')] }, [profile({ jellyfinUserId: 'old1', token: null }), profile({ jellyfinUserId: 'new1' })])
  assert.deepEqual(await keys.keyHistory(told.prisma), { keyed: 1, unsure: 0 })
  assert.equal(told.t.movieWatchHistory[0].profileKey, 'jellyfin:id:new1')

  for (const pair of [[{ jellyfinUserId: 'old1' }, { jellyfinUserId: 'new1' }], [{ jellyfinUserId: 'old1', token: null }, { jellyfinUserId: 'new1', skip: true }]]) {
    const both = store({ movieWatchHistory: [seen('m1', 'owner', 'Sam')], watchActivity: [seen('w1', 'owner', 'Kim')] }, [...pair.map(profile), profile({ jellyfinUserId: 'kk', name: 'Kim' })])
    assert.deepEqual(await keys.keyHistory(both.prisma), { keyed: 1, unsure: 1 })
    assert.equal(both.t.movieWatchHistory[0].profileKey, null, 'guessing would send a later look-up to the wrong profile')
    assert.equal(both.t.watchActivity[0].profileKey, 'jellyfin:id:kk', 'the household\'s other names are still keyed')
  }
})

test('older viewings: a profile that became its own person keeps the key on the viewing that went with them', async () => {
  const { t, prisma } = store({
    movieWatchHistory: [seen('m1', 'sam-person', 'Sam'), seen('m2', 'sam-person', null), seen('m3', 'owner', 'Sam')],
  }, [profile({ jellyfinUserId: SAM, ownUserId: 'sam-person' })])
  assert.deepEqual(await keys.keyHistory(prisma), { keyed: 2, unsure: 0 })
  assert.deepEqual(t.movieWatchHistory.map((r) => r.profileKey), [`jellyfin:id:${SAM_PLAIN}`, null, `jellyfin:id:${SAM_PLAIN}`])
})

test('older viewings: a source, a Nuvio profile and a name no profile has are left as they are', async () => {
  const { t, prisma } = store({
    movieWatchHistory: [seen('m1', 'owner', 'Imported'), seen('m2', 'owner', 'Scrobbled'), seen('m3', 'owner', 'Kids'), seen('m4', 'owner', 'Sammy'), seen('m5', 'owner', 'Sam')],
  }, [profile({ jellyfinUserId: 'aa' }), profile({ jellyfinUserId: 'ii', name: 'Imported' })])
  assert.deepEqual(await keys.keyHistory(prisma), { keyed: 1, unsure: 0 })
  assert.deepEqual(t.movieWatchHistory.map((r) => r.profileKey), [null, null, null, null, 'jellyfin:id:aa'], 'not even for a profile called Imported')
})

test('older viewings: a name alone is not enough for someone on Nuvio as well, or for a name a Stremio profile has', async () => {
  // Nuvio names every viewing after the Nuvio profile it was watched on, and
  // a Stremio profile read beside its person names its own: a row called Kids
  // can be theirs, and SlickSync doesn't keep Nuvio's names to check.
  const rows = () => ({ movieWatchHistory: [seen('m1', 'owner', 'Kids'), seen('m2', 'owner', 'Sam'), seen('m3', 'owner2', 'Kids')], watchActivity: [seen('w1', 'owner', 'Kids')] })
  const household = [profile({ jellyfinUserId: 'kk', name: 'Kids' }), profile({ jellyfinUserId: 'aa' }), profile({ ownerUserId: 'owner2', jellyfinUserId: 'k2', name: 'Kids' })]
  const keyOf = (t) => Object.fromEntries([...t.movieWatchHistory, ...t.watchActivity].map((r) => [r.id, r.profileKey]))

  // Their own sign-in is Nuvio, or a merge gave them one: none of theirs is keyed by name.
  for (const others of [{ users: [{ id: 'owner', providerType: 'nuvio' }, { id: 'owner2', providerType: 'jellyfin' }] }, { credentials: [{ userId: 'owner', providerType: 'nuvio' }, { userId: 'owner2', providerType: 'stremio' }] }]) {
    const { t, prisma } = store(rows(), household, others)
    assert.deepEqual(await keys.keyHistory(prisma), { keyed: 1, unsure: 2 })
    assert.deepEqual(keyOf(t), { m1: null, m2: null, m3: 'jellyfin:id:k2', w1: null }, 'someone else in the household is keyed as before')
    // After a Trash restore or an undone merge, the same.
    assert.deepEqual(await keys.keyHistory(prisma, { userIds: ['owner'] }), { keyed: 0, unsure: 2 })
    assert.equal(t.movieWatchHistory[0].profileKey, null)
  }

  // A Stremio profile of the account is called Kids: that name is left, the rest are keyed.
  const stremio = store(rows(), household, { stremioProfiles: [{ accountId: 'a', name: 'Kids', slot: 2 }, { accountId: 'elsewhere', name: 'Sam', slot: 2 }] })
  assert.deepEqual(await keys.keyHistory(stremio.prisma), { keyed: 1, unsure: 2 })
  assert.deepEqual(keyOf(stremio.t), { m1: null, m2: 'jellyfin:id:aa', m3: null, w1: null })

  // A Stremio profile without a name is labelled by its number.
  const numbered = store({ movieWatchHistory: [seen('m1', 'owner', 'Profile 3')] }, [profile({ jellyfinUserId: 'p3', name: 'Profile 3' })], { stremioProfiles: [{ accountId: 'a', name: null, slot: 3 }] })
  assert.deepEqual(await keys.keyHistory(numbered.prisma), { keyed: 0, unsure: 1 })
  assert.equal(numbered.t.movieWatchHistory[0].profileKey, null)
})

test('older viewings: asked for some people, only theirs are touched; with no household table, nothing is', async () => {
  const { t, prisma } = store({
    movieWatchHistory: [seen('m1', 'owner', 'Sam'), seen('m2', 'owner2', 'Sam'), seen('m3', 'kim-person', 'Kim')],
  }, [profile({ jellyfinUserId: 'aa' }), profile({ ownerUserId: 'owner2', jellyfinUserId: 'bb' }), profile({ ownerUserId: 'owner2', ownUserId: 'kim-person', jellyfinUserId: 'kk', name: 'Kim' })])
  assert.deepEqual(await keys.keyHistory(prisma, { userIds: ['owner'] }), { keyed: 1, unsure: 0 })
  assert.deepEqual(t.movieWatchHistory.map((r) => r.profileKey), ['jellyfin:id:aa', null, null])
  assert.deepEqual(await keys.keyHistory(prisma, { userIds: ['kim-person'] }), { keyed: 1, unsure: 0 })
  assert.deepEqual(t.movieWatchHistory.map((r) => r.profileKey), ['jellyfin:id:aa', null, 'jellyfin:id:kk'])
  assert.deepEqual(await keys.keyHistory(store({}).prisma), { keyed: 0, unsure: 0 })
})

test('a profile is called by the name it has now', async () => {
  const prisma = { jellyfinProfile: { findMany: async ({ where }) => (where.ownerUserId === 'owner' ? [{ jellyfinUserId: SAM, name: 'Samuel' }, { jellyfinUserId: 'kk', name: 'id:kid' }] : []) } }
  assert.equal(await keys.nameOf(prisma, 'owner', 'Sam'), 'Sam', 'a name is itself')
  assert.equal(await keys.nameOf(prisma, 'owner', `id:${SAM_PLAIN}`), 'Samuel')
  assert.equal(await keys.nameOf(prisma, 'owner', 'id:kid'), 'id:kid')
  assert.equal(await keys.nameOf(prisma, 'owner', 'id:ffff'), null)
  assert.equal(await keys.nameOf(prisma, 'someone-else', `id:${SAM_PLAIN}`), null)
})

// ---- what looks a viewing's profile up goes by the key

test('a row hands on its profile by id when it has a key, else by the name it carries', () => {
  assert.equal(keys.refFromKey(keys.sideOf(SAM)), `id:${SAM_PLAIN}`)
  for (const none of [null, '', 'Sam', 'jellyfin', 'jellyfin:Sam', 'nuvio:2', `id:${SAM_PLAIN}`]) assert.equal(keys.refFromKey(none), null, String(none))
  assert.equal(keys.profileOf({ profileLabel: 'Sam', profileKey: keys.sideOf(SAM) }), `id:${SAM_PLAIN}`)
  assert.equal(keys.profileOf({ profileLabel: 'Kids' }), 'Kids')
  assert.equal(keys.profileOf({ profileLabel: null, profileKey: null }), null)
})

// A table that reads the where clauses moveProfileHistory uses.
function table(rows) {
  const one = (row, where) => Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return v.some((w) => one(row, w))
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k])
      return (!v.gte || new Date(row[k]).getTime() >= new Date(v.gte).getTime())
    }
    return (row[k] ?? null) === v
  })
  return {
    rows,
    findMany: async ({ where }) => rows.filter((r) => one(r, where)),
    findFirst: async ({ where }) => rows.find((r) => one(r, where)) || null,
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
    delete: async ({ where }) => { rows.splice(rows.findIndex((r) => r.id === where.id), 1) },
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => one(r, where)); for (const r of hit) Object.assign(r, data); return { count: hit.length } },
  }
}

test('Separate: a profile takes what it recorded under its key, an earlier name included, and leaves another profile\'s rows of the same name', async () => {
  const K = keys.sideOf('aa')
  const OTHER = keys.sideOf('bb')
  const world = () => {
    const movie = (id, profileLabel, profileKey = null) => ({ id, accountId: 'a', userId: 'owner', itemId: `tt-${id}`, profileLabel, profileKey, watchedAt: new Date('2026-12-01') })
    const time = (id, itemId, profileLabel, profileKey = null) => ({ id, accountId: 'a', userId: 'owner', itemId, itemType: 'movie', videoId: null, profileLabel, profileKey, createdAt: new Date('2026-12-01') })
    return {
      movieWatchHistory: table([
        movie('now', 'Sam', K), // recorded under the name it has now
        movie('then', 'Sammy', K), // recorded before it was renamed
        movie('theirs', 'Sam', OTHER), // another household user, called Sam at the time
        movie('older', 'Sam'), // from before keys
        movie('own', null),
      ]),
      episodeWatchHistory: table([]),
      watchActivity: table([
        time('w-now', 'tt-now', 'Sam', K), time('w-then', 'tt-then', 'Sammy', K), time('w-theirs', 'tt-theirs', 'Sam', OTHER),
        time('w-older', 'tt-older', 'Sam'), time('w-unnamed', 'tt-now', null), time('w-own', 'tt-own', null),
      ]),
    }
  }
  const whose = (t) => Object.fromEntries([...t.movieWatchHistory.rows, ...t.watchActivity.rows].map((r) => [r.id, r.userId]))

  const tx = world()
  const moved = await moveProfileHistory(tx, { accountId: 'a', fromUserId: 'owner', toUserId: 'sam', profileLabel: 'Sam', profileKey: K })
  assert.deepEqual(moved, { movies: 3, episodes: 0, activity: 4 })
  assert.deepEqual(whose(tx), {
    now: 'sam', then: 'sam', theirs: 'owner', older: 'sam', own: 'owner',
    'w-now': 'sam', 'w-then': 'sam', 'w-theirs': 'owner', 'w-older': 'sam', 'w-unnamed': 'sam', 'w-own': 'owner',
  })
  const unnamed = tx.watchActivity.rows.find((r) => r.id === 'w-unnamed')
  assert.deepEqual([unnamed.profileLabel, unnamed.profileKey], ['Sam', K], 'watch time from before it carried a name goes with its title, named and keyed')

  // A Nuvio or Stremio profile has no key: it goes by its name, as before.
  const byName = world()
  await moveProfileHistory(byName, { accountId: 'a', fromUserId: 'owner', toUserId: 'sam', profileLabel: 'Sam' })
  assert.deepEqual(whose(byName), {
    now: 'sam', then: 'owner', theirs: 'sam', older: 'sam', own: 'owner',
    'w-now': 'sam', 'w-then': 'owner', 'w-theirs': 'sam', 'w-older': 'sam', 'w-unnamed': 'sam', 'w-own': 'owner',
  })
})

test('a household user\'s daily limit counts what carries its key, whatever name is on the row', async () => {
  const TZ = 'America/Los_Angeles'
  const KID = 'hh-p1'
  const K = keys.sideOf('c0ffee01')
  const OTHER = keys.sideOf('c0ffee02')
  const activity = [
    { label: 'Kid', key: K, minutes: 30 },
    { label: 'Kiddo', key: K, minutes: 20 }, // recorded under another name of the same user
    { label: 'Kid', key: OTHER, minutes: 15 }, // another household user, called Kid at the time
    { label: 'Kid', key: null, minutes: 5 }, // from before keys: by the name
    { label: 'Imported', key: null, minutes: 7 },
    { label: null, key: null, minutes: 40 },
  ]
  const limits = { dad: { minutes: 600, days: [] }, [KID]: { minutes: 60, days: [] } }
  const sync = { accountTimezone: TZ, screenTime: limits }
  const dad = { id: 'dad', username: 'Dad', email: 'dad@example.invalid', providerType: 'jellyfin', jellyfinServerKind: 'aiostreams', isActive: true, accountId: 'acc', createdAt: new Date(0) }
  const kid = { id: 'p1', accountId: 'acc', name: 'Kid', ownerUserId: 'dad', jellyfinUserId: 'C0FFEE-01', ownUserId: null, skip: false }
  const prisma = {
    appAccount: { findMany: async () => [{ id: 'acc', sync: JSON.stringify(sync) }], findUnique: async () => ({ sync: JSON.stringify(sync) }), findFirst: async () => ({ sync: JSON.stringify(sync) }) },
    user: { findMany: async ({ where }) => (where.id?.in?.includes('dad') ? [dad] : []), findFirst: async ({ where }) => (where.id === 'dad' ? dad : null), findUnique: async ({ where }) => (where.id === 'dad' ? dad : null) },
    jellyfinProfile: { findFirst: async ({ where }) => (where.id === 'p1' ? kid : null), findMany: async () => [kid] },
    nuvioProfileRoute: { findMany: async () => [] },
    group: { count: async () => 1, findMany: async () => [] },
    watchActivity: {
      groupBy: async ({ by, where }) => {
        const rows = activity.filter((a) => !where.profileLabel || a.label)
        const cut = (a) => by.map((c) => ({ userId: 'dad', profileLabel: a.label, profileKey: a.key }[c])).join('|')
        const sums = new Map()
        for (const a of rows) sums.set(cut(a), { userId: 'dad', ...(by.includes('profileLabel') ? { profileLabel: a.label } : {}), ...(by.includes('profileKey') ? { profileKey: a.key } : {}), s: (sums.get(cut(a))?.s || 0) + a.minutes * 60 })
        return [...sums.values()].map(({ s, ...r }) => ({ ...r, _sum: { watchTimeSeconds: s } }))
      },
    },
  }
  const gate = { gateUsable: async () => ({ ok: true }) }
  assert.equal((await screenTime.getLimit(prisma, 'acc', KID, gate)).todayMinutes, 55, 'its key, and the row from before keys that has its name')
  assert.equal((await screenTime.getLimit(prisma, 'acc', 'dad', gate)).todayMinutes, 62, 'everything recorded on Dad, less what is Kid\'s')
  // Renamed: the keyed rows still count; the one from before keys had only the name.
  kid.name = 'Kit'
  assert.equal((await screenTime.getLimit(prisma, 'acc', KID, gate)).todayMinutes, 50)
})
