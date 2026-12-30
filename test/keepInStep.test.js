// Keep in step (server/utils/watchCopy/keepInStep.js): what moves, what
// doesn't, and who sends.
const test = require('node:test')
const assert = require('node:assert/strict')
const kis = require('../server/utils/watchCopy/keepInStep')
const { forgetForTests } = require('../server/utils/watchCopy/adapters')

const ON = Date.parse('2026-10-20T12:00:00Z')
const LATER = Date.parse('2026-10-20T13:00:00Z')
const OLD = Date.parse('2026-09-01T12:00:00Z')

function world({ members = [], enabled = true } = {}) {
  const setting = { userId: 'u1', accountId: 'acc', enabled, members: JSON.stringify(members), enabledAt: new Date(ON), lastPassAt: null }
  const moves = []
  const prisma = {
    user: { findFirst: async () => ({ id: 'u1', accountId: 'acc', username: 'Chris', email: 'c@example.com', providerType: 'stremio', stremioAuthKey: 'k' }) },
    userProviderCredential: { findMany: async () => [{ id: 'c1', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n' }] },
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
  // Stremio: empty library. Nuvio profile 1 (Chris) and 2 (Kids).
  const library = []
  const pushed = { 1: [], 2: [] }
  const nuvioData = {
    1: { watched: [
      { content_id: 'tt1', content_type: 'movie', title: 'New Film', watched_at: LATER },
      { content_id: 'tt2', content_type: 'movie', title: 'Old Film', watched_at: OLD },
    ], progress: [], library: [] },
    2: { watched: [{ content_id: 'tt3', content_type: 'movie', title: 'Cartoon', watched_at: LATER }], progress: [], library: [] },
  }
  const stremio = { getLibrary: async () => library, addLibraryItem: async (c) => { for (const i of c) { const k = library.findIndex((x) => x._id === i._id); if (k >= 0) library[k] = i; else library.push(i) } } }
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }, { profile_index: 2, name: 'Kids' }],
    getProfileAvatars: async () => new Map(),
    getWatchState: async (p) => nuvioData[p],
    pushWatchedItems: async (p, items) => { pushed[p].push(...items); nuvioData[p].watched.push(...items) },
    pushWatchProgress: async () => {}, pushLibraryItems: async () => {},
  }
  const deps = { createProvider: (row) => (row.providerType === 'nuvio' ? nuvio : stremio), decrypt: (t) => t }
  return { prisma, deps, setting, library, pushed, moves }
}

test('out of the box: each sign-in\'s own profile sends and receives, a second profile is left out', async () => {
  const w = world()
  const d = await kis.describe(w.prisma, w.deps, 'acc', 'u1')
  assert.deepEqual(d.places.map((p) => [p.side, p.mode]), [['stremio', 'both'], ['nuvio:1', 'both'], ['nuvio:2', 'off']])
})

test('what is finished after switching on moves; what came before stays put', async () => {
  forgetForTests()
  const w = world({ members: [{ side: 'nuvio:2', mode: 'off' }] })
  const moved = await kis.runPerson(w.prisma, w.deps, w.setting, LATER + 60000)
  assert.deepEqual(moved.map((m) => [m.title, [...m.to]]), [['New Film', ['Stremio']]])
  assert.equal(w.library.find((i) => i._id === 'tt1')?.state.flaggedWatched, 1)
  assert.equal(w.library.find((i) => i._id === 'tt2'), undefined, 'older than switching on: not moved')
  assert.equal(w.pushed[2].length, 0, 'a left-out profile is untouched')
  assert.equal(w.moves[0].title, 'New Film')
  assert.deepEqual(JSON.parse(w.moves[0].toLabels), ['Stremio'])
})

test('a receive-only profile gets everything but never sends', async () => {
  forgetForTests()
  const w = world({ members: [{ side: 'nuvio:2', mode: 'receive' }] })
  await kis.runPerson(w.prisma, w.deps, w.setting, LATER + 60000)
  assert.deepEqual(w.pushed[2].map((i) => i.content_id), ['tt1'], 'Kids receives the new film')
  assert.equal(w.library.find((i) => i._id === 'tt3'), undefined, 'the cartoon never leaves Kids')
})

test('a second pass moves nothing new (no echo back and forth)', async () => {
  forgetForTests()
  const w = world({ members: [{ side: 'nuvio:2', mode: 'receive' }] })
  await kis.runPerson(w.prisma, w.deps, w.setting, LATER + 60000)
  w.setting.lastPassAt = new Date(LATER + 60000)
  const again = await kis.runPerson(w.prisma, w.deps, w.setting, LATER + 5 * 60000)
  assert.deepEqual(again, [])
})

test('merge keeps each title at its furthest', () => {
  const a = new Map([['tt9', { id: 'tt9', type: 'series', episodes: new Map([['1:1', 1]]), resume: { season: 1, episode: 2, position: 5, at: 10 }, lastActivity: 10, watchedAt: null }]])
  const b = new Map([['tt9', { id: 'tt9', type: 'series', episodes: new Map([['1:2', 2]]), resume: { season: 1, episode: 3, position: 9, at: 20 }, lastActivity: 20, watchedAt: null }]])
  const m = kis.merge([{ label: 'A', state: a }, { label: 'B', state: b }]).get('tt9')
  assert.deepEqual([...m.episodes.keys()].sort(), ['1:1', '1:2'])
  assert.equal(m.resume.episode, 3)
  assert.equal(m.from, 'B')
})

test('switching on starts the clock; modes are saved', async () => {
  const w = world({ enabled: false })
  w.setting.enabledAt = null
  const d = await kis.save(w.prisma, w.deps, 'acc', 'u1', { enabled: true, members: [{ side: 'nuvio:2', mode: 'receive' }, { side: 'x', mode: 'bogus' }], now: LATER })
  assert.equal(w.setting.enabled, true)
  assert.equal(new Date(w.setting.enabledAt).getTime(), LATER)
  assert.deepEqual(JSON.parse(w.setting.members), [{ side: 'nuvio:2', mode: 'receive' }])
  assert.equal(d.places.find((p) => p.side === 'nuvio:2').mode, 'receive')
})

test('a pass that could not read a place does not move the clock, so the next pass catches up', async () => {
  forgetForTests()
  const w = world()
  w.deps.createProvider = (row) => { if (row.providerType === 'stremio') return { getLibrary: async () => { throw new Error('offline') } }; return w.deps.__nuvio }
  const nuvio = w.deps.__nuvio = { getProfiles: async () => [{ profile_index: 1, name: 'Chris' }], getProfileAvatars: async () => new Map(), getWatchState: async () => ({ watched: [], progress: [], library: [] }) }
  await kis.runAll(w.prisma, () => w.deps, LATER + 60000)
  assert.equal(w.setting.lastPassAt, null, 'not counted as done')
  assert.match(w.setting.lastError, /Stremio/)
  assert.ok(nuvio)
})

test('a household profile that is no longer signed in is never read as the main one: the pass says so and writes nothing', async () => {
  forgetForTests()
  const { createJellyfinProvider } = require('../server/providers/jellyfin')
  const T = Date.parse('2026-12-23T20:00:00Z')
  // Chris (Nuvio) is kept in step with Sam, a household profile on Jo's AIOMetadata.
  const people = [
    { id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 },
    { id: 'J', accountId: 'acc', username: 'Jo', providerType: 'jellyfin', jellyfinToken: 'jo-token', jellyfinServerUrl: 'https://aiom.test/jellyfin', jellyfinUserId: 'jo', jellyfinServerKind: 'aiometadata' },
  ]
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, members: JSON.stringify([{ side: 'J|jellyfin:Sam', mode: 'both', label: 'Sam' }]), enabledAt: new Date(T - 3600000), lastPassAt: null, lastError: null, missed: null }
  const moves = []
  const prisma = {
    user: { findFirst: async ({ where }) => people.find((u) => u.id === where.id) || null, findMany: async ({ where }) => people.filter((u) => where.id.in.includes(u.id)) },
    userProviderCredential: { findMany: async () => [] },
    jellyfinProfile: { findMany: async () => [] },
    watchSyncSetting: { findUnique: async () => setting, findMany: async () => [{ ...setting }], update: async ({ data }) => Object.assign(setting, data), upsert: async ({ update }) => Object.assign(setting, update) },
    watchSyncMove: { findMany: async () => moves.slice().reverse(), createMany: async ({ data }) => { moves.push(...data) }, deleteMany: async () => ({ count: 0 }) },
  }
  const pushed = []
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }], getProfileAvatars: async () => new Map(),
    getWatchState: async () => ({ watched: [{ content_id: 'tt9', content_type: 'movie', title: 'Chris Film', watched_at: T - 60000 }], progress: [], library: [] }),
    pushWatchedItems: async (_p, items) => { pushed.push(...items) }, pushWatchProgress: async () => {}, pushLibraryItems: async () => {}, deleteWatchProgress: async () => {},
  }
  // Jo's own profile has just finished a film; Sam's has nothing.
  const original = global.fetch
  const asked = []
  global.fetch = async (url, opts) => {
    const { pathname, searchParams } = new URL(url)
    const token = /Token="([^"]+)"/.exec(String(opts?.headers?.Authorization || ''))?.[1]
    asked.push(`${token} ${opts?.method || 'GET'} ${pathname}`)
    if (token === refused) return { ok: false, status: 401, statusText: 'Unauthorized', headers: { get: () => null }, text: async () => '' }
    const mine = token === 'jo-token' && pathname.endsWith('/Items') && searchParams.get('Filters') === 'IsPlayed'
    const body = mine ? { Items: [{ Type: 'Movie', Id: 'j1', Name: 'Jo Film', RunTimeTicks: 60000000000, ProviderIds: { Imdb: 'tt1' }, UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: new Date(T - 120000).toISOString() } }] } : { Items: [] }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  let tracked = []
  let refused = null
  const deps = {
    decrypt: (t) => t,
    createProvider: (row) => (row.providerType === 'nuvio' ? nuvio : createJellyfinProvider({ serverUrl: row.jellyfinServerUrl, token: row.jellyfinToken, userId: row.jellyfinUserId, serverKind: 'aiometadata', serverId: 'srv-kis', slicksyncUserId: row.id, resolveProfiles: async () => tracked })),
  }
  try {
    // Sam's sign-in was dropped.
    await kis.runAll(prisma, () => deps, T)
    assert.match(setting.lastError, /^Sam’s AIOMetadata sign-in needs reconnecting/)
    assert.equal(setting.lastPassAt, null, 'not counted as done')
    assert.deepEqual(pushed, [], 'Jo’s own viewing went nowhere')
    assert.deepEqual(moves, [])
    assert.deepEqual(asked.filter((a) => / (POST|DELETE) /.test(a)), [], 'and nothing of Chris’s was written to Jo')
    assert.deepEqual(asked.filter((a) => a.startsWith('jo-token') && a.endsWith('/Items')), [], 'Jo’s viewing was not even read')
    // Signed in again: read and written as Sam.
    tracked = [{ id: 'p1', jellyfinUserId: 'sam', name: 'Sam', token: 'sam-token' }]
    asked.length = 0
    await kis.runAll(prisma, () => deps, T + 240000)
    assert.equal(setting.lastError, null)
    assert.ok(asked.some((a) => a.startsWith('sam-token GET') && a.endsWith('/Items')), 'read with Sam’s own sign-in')
    assert.deepEqual(pushed, [])
    assert.deepEqual(asked.filter((a) => a.startsWith('jo-token') && / (POST|DELETE) /.test(a) && /UserPlayedItems|UserData/.test(a)), [], 'nothing marked as Jo')
    // The server stops taking Sam's sign-in: Sam's is the one named, not Jo's.
    refused = 'sam-token'
    await kis.runAll(prisma, () => deps, T + 480000)
    assert.match(setting.lastError, /^Sam’s AIOMetadata sign-in needs reconnecting/)
  } finally {
    global.fetch = original
  }
})

test('a household profile renamed on its server: the places that name it follow', async () => {
  const settings = [
    { userId: 'u1', accountId: 'acc', members: JSON.stringify([{ side: 'J|jellyfin:Sam', mode: 'both', label: 'Sam' }, { side: 'J|jellyfin', mode: 'off' }, { side: 'nuvio:1', mode: 'both' }]) },
    { userId: 'J', accountId: 'acc', members: JSON.stringify([{ side: 'jellyfin:Sam', mode: 'receive' }, { side: 'jellyfin:Sam%20Jr', mode: 'both' }]) },
    { userId: 'u3', accountId: 'acc', members: JSON.stringify([{ side: 'K|jellyfin:Sam', mode: 'both', label: 'Sam' }]) },
    // Already has a place under the new name: one place, not two.
    { userId: 'u4', accountId: 'acc', members: JSON.stringify([{ side: 'J|jellyfin:Sam%20%26%20Co', mode: 'receive' }, { side: 'J|jellyfin:Sam', mode: 'both' }]) },
    // Another household altogether.
    { userId: 'u5', accountId: 'other', members: JSON.stringify([{ side: 'J|jellyfin:Sam', mode: 'both' }]) },
  ]
  const writes = []
  const prisma = {
    watchSyncSetting: {
      findMany: async ({ where }) => settings.filter((s) => s.accountId === where.accountId).map((s) => ({ ...s })),
      update: async ({ where, data }) => { writes.push(where.userId); return Object.assign(settings.find((s) => s.userId === where.userId), data) },
    },
  }
  await kis.renameProfiles(prisma, 'acc', 'J', new Map([['Sam', 'Sam & Co'], ['Same', 'Same']]))
  assert.deepEqual(JSON.parse(settings[0].members), [{ side: 'J|jellyfin:Sam%20%26%20Co', mode: 'both', label: 'Sam & Co' }, { side: 'J|jellyfin', mode: 'off' }, { side: 'nuvio:1', mode: 'both' }])
  assert.deepEqual(JSON.parse(settings[1].members), [{ side: 'jellyfin:Sam%20%26%20Co', mode: 'receive' }, { side: 'jellyfin:Sam%20Jr', mode: 'both' }])
  assert.deepEqual(JSON.parse(settings[2].members), [{ side: 'K|jellyfin:Sam', mode: 'both', label: 'Sam' }], 'someone else’s Sam is left alone')
  assert.deepEqual(JSON.parse(settings[3].members), [{ side: 'J|jellyfin:Sam%20%26%20Co', mode: 'both' }])
  assert.deepEqual(JSON.parse(settings[4].members), [{ side: 'J|jellyfin:Sam', mode: 'both' }])
  assert.deepEqual(writes, ['u1', 'J', 'u4'])

  // Through the household's own save: the row and the place change together, and only on a rename.
  const profiles = require('../server/utils/jellyfinProfiles')
  const rows = [{ id: 'p1', accountId: 'acc', ownerUserId: 'J', jellyfinUserId: 'sam', name: 'Sam & Co', loginName: 'Sam', token: 'x', ownUserId: null }]
  prisma.jellyfinProfile = {
    findMany: async () => rows.map((r) => ({ ...r })),
    findUnique: async ({ where }) => { const r = rows.find((x) => x.jellyfinUserId === where.ownerUserId_jellyfinUserId.jellyfinUserId); return r ? { ...r } : null },
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
  }
  prisma.$transaction = (fn) => fn(prisma)
  writes.length = 0
  await profiles.saveHousehold(prisma, (t) => t, { id: 'J', accountId: 'acc' }, [{ jellyfinUserId: 'sam', name: 'Sam & Co', loginName: 'Sam', token: null, needsPin: false }])
  assert.deepEqual(writes, [], 'the same name: nothing to follow')
  await profiles.saveHousehold(prisma, (t) => t, { id: 'J', accountId: 'acc' }, [{ jellyfinUserId: 'sam', name: 'Samuel', loginName: 'Samuel', token: null, needsPin: false }])
  assert.equal(rows[0].name, 'Samuel')
  assert.deepEqual(JSON.parse(settings[0].members)[0], { side: 'J|jellyfin:Samuel', mode: 'both', label: 'Samuel' })
  assert.deepEqual(JSON.parse(settings[1].members)[0], { side: 'jellyfin:Samuel', mode: 'receive' })
})

test('profiles renamed onto each other’s names each keep their own place', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  // Ana is kept in step with Baby, Bob (who only receives) with Kid, and Jo with both of their own profiles.
  const START = [['J|jellyfin:Baby both Baby'], ['J|jellyfin:Kid receive Kid'], ['jellyfin:Kid both', 'jellyfin:Baby receive']]
  const run = async (names, order, failOn = null) => {
    const rows = [{ id: 'p-kid', accountId: 'acc', ownerUserId: 'J', jellyfinUserId: 'kid', name: 'Kid', loginName: 'Kid', ownUserId: null }, { id: 'p-baby', accountId: 'acc', ownerUserId: 'J', jellyfinUserId: 'baby', name: 'Baby', loginName: 'Baby', ownUserId: null }]
    const settings = [
      { userId: 'ana', accountId: 'acc', members: JSON.stringify([{ side: 'J|jellyfin:Baby', mode: 'both', label: 'Baby' }]) },
      { userId: 'bob', accountId: 'acc', members: JSON.stringify([{ side: 'J|jellyfin:Kid', mode: 'receive', label: 'Kid' }]) },
      { userId: 'J', accountId: 'acc', members: JSON.stringify([{ side: 'jellyfin:Kid', mode: 'both' }, { side: 'jellyfin:Baby', mode: 'receive' }]) },
    ]
    const prisma = {
      jellyfinProfile: {
        findMany: async () => rows.map((r) => ({ ...r })),
        findUnique: async ({ where }) => { const r = rows.find((x) => x.jellyfinUserId === where.ownerUserId_jellyfinUserId.jellyfinUserId); return r ? { ...r } : null },
        update: async ({ where, data }) => { if (where.id === failOn && 'name' in data) throw new Error('database is away'); return Object.assign(rows.find((r) => r.id === where.id), data) },
      },
      watchSyncSetting: {
        findMany: async ({ where }) => settings.filter((s) => s.accountId === where.accountId).map((s) => ({ ...s })),
        update: async ({ where, data }) => { if (failOn === 'places') throw new Error('database is away'); return Object.assign(settings.find((s) => s.userId === where.userId), data) },
      },
      // All of it, or none of it.
      $transaction: async (fn) => {
        const kept = [rows.map((r) => ({ ...r })), settings.map((s) => ({ ...s }))]
        try { return await fn(prisma) } catch (e) { rows.splice(0, rows.length, ...kept[0]); settings.splice(0, settings.length, ...kept[1]); throw e }
      },
    }
    await profiles.saveHousehold(prisma, (t) => t, { id: 'J', accountId: 'acc' }, order.map((id) => ({ jellyfinUserId: id, name: names[id], loginName: `${names[id]}-login`, token: null, needsPin: false })))
    return { names: rows.map((r) => r.name), logins: rows.map((r) => r.loginName), places: settings.map((s) => JSON.parse(s.members).map((m) => [m.side, m.mode, m.label].filter(Boolean).join(' '))) }
  }
  // Kid is now Teen, and Baby took the name Kid: in either order the server lists them.
  for (const order of [['baby', 'kid'], ['kid', 'baby']]) {
    const r = await run({ kid: 'Teen', baby: 'Kid' }, order)
    assert.deepEqual([r.names, r.places], [['Teen', 'Kid'], [['J|jellyfin:Kid both Kid'], ['J|jellyfin:Teen receive Teen'], ['jellyfin:Teen both', 'jellyfin:Kid receive']]], order.join())
  }
  // The two trade names.
  for (const order of [['baby', 'kid'], ['kid', 'baby']]) {
    const r = await run({ kid: 'Baby', baby: 'Kid' }, order)
    assert.deepEqual([r.names, r.places], [['Baby', 'Kid'], [['J|jellyfin:Kid both Kid'], ['J|jellyfin:Baby receive Baby'], ['jellyfin:Baby both', 'jellyfin:Kid receive']]], order.join())
  }
  // A name another profile still holds here (one this save doesn't list: a PIN
  // change, or a user gone from the server) is not taken. The rename waits,
  // and Kid's place is never handed to Baby.
  const held = await run({ baby: 'Kid' }, ['baby'])
  assert.deepEqual([held.names, held.places, held.logins], [['Kid', 'Baby'], START, ['Kid', 'Kid-login']])
  // A free name is taken, in a save of that one profile too.
  const free = await run({ baby: 'Tot' }, ['baby'])
  assert.deepEqual([free.names, free.places], [['Kid', 'Tot'], [['J|jellyfin:Tot both Tot'], ['J|jellyfin:Kid receive Kid'], ['jellyfin:Kid both', 'jellyfin:Tot receive']]])
  // Two never end up under one name.
  const one = await run({ kid: 'Tot', baby: 'Tot' }, ['kid', 'baby'])
  assert.equal(new Set(one.names).size, 2)
  assert.deepEqual([one.names, one.places], [['Kid', 'Tot'], [['J|jellyfin:Tot both Tot'], ['J|jellyfin:Kid receive Kid'], ['jellyfin:Kid both', 'jellyfin:Tot receive']]])
  // Names and places change together or not at all; the rest of the save still happens.
  for (const failOn of ['p-baby', 'places']) {
    const r = await run({ kid: 'Teen', baby: 'Tot' }, ['kid', 'baby'], failOn)
    assert.deepEqual([r.names, r.places, r.logins], [['Kid', 'Baby'], START, ['Teen-login', 'Tot-login']], failOn)
  }
})

test('a person who was deleted has their Keep in step removed', async () => {
  const w = world()
  w.prisma.user.findFirst = async () => null
  let deleted = null
  w.prisma.watchSyncSetting.deleteMany = async ({ where }) => { deleted = where.userId; return { count: 1 } }
  await kis.runAll(w.prisma, () => w.deps, LATER + 60000)
  assert.equal(deleted, 'u1')
})
