// "Also mark it unwatched in <app>" on Remove from Activity
// (server/utils/removeViewingMarks.js): Stremio, Nuvio, Jellyfin and
// AIOStreams keep one watched mark per film or episode, so the switch marks
// it unwatched there, and the Trash marks it watched again.
const test = require('node:test')
const assert = require('node:assert/strict')
const marks = require('../server/utils/removeViewingMarks')
const { removeViewing, restoreViewing } = require('../server/utils/removeViewing')
const { forgetForTests: forgetVideos } = require('../server/utils/watchCopy/adapters')
const { writeWatched, readWatched } = require('../server/utils/watchCopy/stremioWatched')

function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k])
      if ('not' in v) return v.not === null ? row[k] != null : row[k] !== v.not
      if ('gt' in v) return row[k] > v.gt
      const x = new Date(row[k]).getTime()
      return (!v.gte || x >= new Date(v.gte).getTime()) && (!v.lt || x < new Date(v.lt).getTime())
    }
    return row[k] === v
  })
}

const { plainId, userIdOf } = require('../server/utils/profileKeys')

const SHOW = 'tt0903747'
const EPISODES = [1, 2, 3].map((e) => `${SHOW}:1:${e}`)
const day = (d) => new Date(`${d}T00:00:00Z`)

// Sam on Stremio (with a Nuvio sign-in a merge gave them), Ana on Nuvio
// profile 2, Jo on an AIOStreams with a household profile Kid, Lee on a real
// Jellyfin, Max on AIOMetadata, and Pat on Stremio with no sign-in kept.
function world() {
  const t = {
    users: [
      { id: 'sam', accountId: 'a', username: 'Sam', providerType: 'stremio', stremioAuthKey: 'k-sam' },
      { id: 'ana', accountId: 'a', username: 'Ana', providerType: 'nuvio', nuvioRefreshToken: 'r-ana', nuvioProfileId: 2 },
      { id: 'jo', accountId: 'a', username: 'Jo', providerType: 'jellyfin', jellyfinServerKind: 'aiostreams', jellyfinToken: 't-jo', jellyfinUserId: 'jo1' },
      { id: 'lee', accountId: 'a', username: 'Lee', providerType: 'jellyfin', jellyfinServerKind: 'jellyfin', jellyfinToken: 't-lee', jellyfinUserId: 'lee1' },
      { id: 'max', accountId: 'a', username: 'Max', providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', jellyfinToken: 't-max', jellyfinUserId: 'max1' },
      { id: 'pat', accountId: 'a', username: 'Pat', providerType: 'stremio', stremioAuthKey: null },
    ],
    userProviderCredential: [
      { id: 'c1', userId: 'sam', providerType: 'nuvio', nuvioRefreshToken: 'r-sam', nuvioUserId: 'n-sam' },
    ],
    jellyfinProfile: [
      { id: 'p1', accountId: 'a', ownerUserId: 'jo', jellyfinUserId: 'kid1', name: 'Kid', token: 't-kid', skip: false, ownUserId: null },
    ],
    movieWatchHistory: [
      { id: 'm1', accountId: 'a', userId: 'sam', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z') },
      { id: 'm2', accountId: 'a', userId: 'ana', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z'), profileLabel: 'Ana' },
      { id: 'm3', accountId: 'a', userId: 'jo', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z'), profileLabel: 'Kid' },
    ],
    episodeWatchHistory: [
      { id: 'e1', accountId: 'a', userId: 'sam', itemId: SHOW, videoId: `${SHOW}:1:2`, showName: 'Breaking Bad', season: 1, episode: 2, watchedAt: new Date('2026-12-13T20:00:00Z') },
    ],
    watchActivity: [
      { id: 'w1', accountId: 'a', userId: 'sam', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 8160 },
      { id: 'w2', accountId: 'a', userId: 'sam', itemId: 'tt0133093', videoId: null, date: day('2026-11-20'), watchTimeSeconds: 8100 },
      { id: 'w3', accountId: 'a', userId: 'sam', itemId: 'tt0133093', videoId: null, date: day('2026-10-02'), watchTimeSeconds: 600 },
      { id: 'w4', accountId: 'a', userId: 'sam', itemId: SHOW, videoId: `${SHOW}:1:2`, date: day('2026-12-13'), watchTimeSeconds: 2800 },
      { id: 'w5', accountId: 'a', userId: 'sam', itemId: SHOW, videoId: `${SHOW}:1:1`, date: day('2026-12-01'), watchTimeSeconds: 2800 },
      { id: 'w6', accountId: 'a', userId: 'ana', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 8160 },
      { id: 'w7', accountId: 'a', userId: 'jo', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 8160 },
    ],
    watchSession: [],
    trash: [],
  }
  const model = (rows) => ({
    findFirst: async ({ where }) => t[rows].find((r) => matches(r, where)) || null,
    findMany: async ({ where = {}, orderBy, take } = {}) => {
      let out = t[rows].filter((r) => matches(r, where))
      if (orderBy?.date === 'desc') out = [...out].sort((a, b) => b.date - a.date)
      return take ? out.slice(0, take) : out
    },
    deleteMany: async ({ where }) => { const before = t[rows].length; t[rows] = t[rows].filter((r) => !matches(r, where)); return { count: before - t[rows].length } },
    create: async ({ data }) => { if (t[rows].some((r) => r.id === data.id)) throw new Error('exists'); t[rows].push(data); return data },
  })
  const prisma = {
    user: model('users'),
    userProviderCredential: model('userProviderCredential'),
    jellyfinProfile: model('jellyfinProfile'),
    movieWatchHistory: model('movieWatchHistory'),
    episodeWatchHistory: model('episodeWatchHistory'),
    watchActivity: model('watchActivity'),
    watchSession: model('watchSession'),
    trashItem: {
      create: async ({ data }) => { const r = { id: `tr${t.trash.length + 1}`, ...data }; t.trash.push(r); return r },
      update: async ({ where, data }) => { const r = t.trash.find((x) => x.id === where.id); Object.assign(r, data); return r },
    },
    $transaction: async (ops) => Promise.all(ops),
  }

  // Stremio: Sam's library - The Matrix watched twice, Breaking Bad S1 E1-E2 ticked.
  const stremioLib = new Map([
    ['tt0133093', { _id: 'tt0133093', type: 'movie', name: 'The Matrix', _mtime: '2026-12-13T21:30:00.000Z', state: { timesWatched: 2, flaggedWatched: 1, lastWatched: '2026-12-13T21:30:00.000Z', timeOffset: 0 } }],
    [SHOW, { _id: SHOW, type: 'series', name: 'Breaking Bad', _mtime: '2026-12-13T20:00:00.000Z', state: { watched: writeWatched(new Set(EPISODES.slice(0, 2)), EPISODES), video_id: `${SHOW}:1:2`, timeOffset: 0 } }],
  ])
  const stremio = {
    getLibrary: async () => [...stremioLib.values()].map((x) => JSON.parse(JSON.stringify(x))),
    addLibraryItem: async (items) => { for (const it of items) stremioLib.set(it._id, JSON.parse(JSON.stringify(it))) },
  }
  global.fetch = async (url) => {
    if (String(url).includes(`/meta/series/${SHOW}.json`)) {
      return { ok: true, json: async () => ({ meta: { videos: EPISODES.map((id, i) => ({ id, season: 1, episode: i + 1, released: `2008-01-${10 + i}T00:00:00Z` })) } }) }
    }
    return { ok: false, json: async () => ({}) }
  }

  // Nuvio: Ana watches on profile 2 ("Ana"); profile 1 is someone else.
  const nuvioWatched = { 1: [{ content_id: 'tt0133093', content_type: 'movie', title: 'The Matrix', season: null, episode: null, watched_at: '2026-11-01T20:00:00Z' }], 2: [{ content_id: 'tt0133093', content_type: 'movie', title: 'The Matrix', season: null, episode: null, watched_at: '2026-12-13T21:30:00Z' }] }
  const nuvioCalls = []
  let nuvioRefuses = false
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Dad' }, { profile_index: 2, name: 'Ana' }],
    getWatchState: async (p) => ({ watched: (nuvioWatched[p] || []).map((w) => ({ ...w })), progress: [], library: [] }),
    deleteWatchedItems: async (p, keys) => {
      nuvioCalls.push({ delete: p, keys })
      nuvioWatched[p] = (nuvioWatched[p] || []).filter((w) => !keys.some((k) => k.content_id === w.content_id && (k.season ?? null) === w.season && (k.episode ?? null) === w.episode))
    },
    pushWatchedItems: async (p, items) => {
      nuvioCalls.push({ push: p, items })
      if (nuvioRefuses) { nuvioRefuses = false; return }
      nuvioWatched[p] = [...(nuvioWatched[p] || []), ...items.map((i) => ({ ...i, watched_at: new Date(i.watched_at).toISOString() }))]
    },
  }

  // AIOStreams / Jellyfin: one played mark per (item, profile).
  const played = new Map([['jf:tt0133093|Kid', { played: true, playedAt: Date.parse('2026-12-13T21:30:00Z'), playCount: 1 }]])
  const jfCalls = []
  // As the real provider: a profile named by its name, or by its id on the
  // server ("id:<user id>"), is that profile, signed in, or nobody
  // (jellyfinProvider.test.js, profileKeys.test.js).
  const viewer = (profile) => {
    const id = userIdOf(profile)
    const signedIn = (p) => p.token && !p.skip && !p.ownUserId && (id ? plainId(p.jellyfinUserId) === id : p.name === profile)
    if (profile && !t.jellyfinProfile.some(signedIn)) {
      throw Object.assign(new Error(`${id ? 'That profile' : profile} is not signed in on this server`), { code: 'PROFILE_NOT_SIGNED_IN', status: 409 })
    }
  }
  const jellyfinLike = (serverKind) => ({
    serverKind,
    findItem: async (id, type) => (type === 'movie' && id === 'tt0133093' ? 'jf:tt0133093' : null),
    playedState: async (itemId, profile) => { viewer(profile); return played.get(`${itemId}|${profile || ''}`) || { played: false, playedAt: 0, playCount: 0 } },
    setPlayed: async (itemId, on, profile) => { viewer(profile); jfCalls.push({ setPlayed: on, itemId, profile }); played.set(`${itemId}|${profile || ''}`, { played: on, playedAt: on ? Date.now() : 0, playCount: on ? 1 : 0 }) },
    setPlayedAt: async (itemId, at, profile) => { jfCalls.push({ setPlayedAt: at, itemId, profile }); played.set(`${itemId}|${profile || ''}`, { played: true, playedAt: at || Date.now(), playCount: 1 }) },
    runtimeMs: async () => 8160000,
    setPosition: async (itemId, pos, profile, at) => { jfCalls.push({ setPosition: pos, at, itemId, profile }); played.set(`${itemId}|${profile || ''}`, { played: true, playedAt: at, playCount: 1 }) },
  })
  let broken = false
  const deps = {
    decrypt: (text) => text,
    createProvider: (row) => {
      if (broken) return { getLibrary: async () => { throw Object.assign(new Error('Unauthorized: invalid auth'), { status: 401 }) } }
      if (row.providerType === 'stremio') return stremio
      if (row.providerType === 'nuvio') return nuvio
      return jellyfinLike(row.jellyfinServerKind)
    },
  }
  return { t, prisma, deps, stremioLib, nuvioWatched, nuvioCalls, played, jfCalls, refuseNextPush: () => { nuvioRefuses = true }, breakSignIns: () => { broken = true } }
}

const viewing = (over = {}) => ({ itemId: 'tt0133093', day: '2026-12-13', from: '2026-12-13T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z', ...over })

test.beforeEach(() => forgetVideos())

test('offered for each app the person is signed in to, never for AIOMetadata or without a sign-in', async () => {
  const { prisma } = world()
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'sam'), [{ key: 'stremio', name: 'Stremio' }, { key: 'nuvio', name: 'Nuvio' }], 'their own Stremio and the Nuvio a merge gave them')
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'ana'), [{ key: 'nuvio', name: 'Nuvio' }])
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'jo'), [{ key: 'aiostreams', name: 'AIOStreams' }])
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'lee'), [{ key: 'jellyfin', name: 'Jellyfin' }])
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'max'), [], 'AIOMetadata has its own switch')
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'pat'), [], 'no Stremio sign-in kept')
  assert.deepEqual(await marks.marksFor(prisma, 'a', 'nobody'), [])
})

test('another day they watched it: the latest, never the day being removed; an episode by its own id', async () => {
  const { prisma } = world()
  assert.equal(await marks.otherDay(prisma, 'a', 'sam', { itemId: 'tt0133093', day: '2026-12-13' }), '2026-11-20')
  assert.equal(await marks.otherDay(prisma, 'a', 'sam', { itemId: 'tt0133093', day: '2026-11-20' }), '2026-12-13', 'a later watch counts too')
  assert.equal(await marks.otherDay(prisma, 'a', 'sam', { itemId: SHOW, videoId: `${SHOW}:1:2`, day: '2026-12-13' }), null, 'E1 on another day is another episode')
  assert.equal(await marks.otherDay(prisma, 'a', 'ana', { itemId: 'tt0133093', day: '2026-12-13' }), null)
  assert.equal(await marks.otherDay(prisma, 'a', 'sam', { itemId: 'tt0133093', day: 'today' }), null)
})

test('Stremio film: watched flags cleared, and the Trash puts the item back exactly', async () => {
  const w = world()
  const before = JSON.parse(JSON.stringify(w.stremioLib.get('tt0133093')))
  const r = await removeViewing(w.prisma, 'a', 'sam', viewing({ apps: ['stremio'] }), w.deps)
  assert.deepEqual(r.apps, [{ key: 'stremio', name: 'Stremio', outcome: 'unwatched' }])
  const now = w.stremioLib.get('tt0133093').state
  assert.equal(now.timesWatched, 0)
  assert.equal(now.flaggedWatched, 0)
  assert.equal(now.lastWatched, before.state.lastWatched, 'only the watched mark changes')
  const payload = JSON.parse(w.t.trash[0].payload)
  assert.equal(payload.apps[0].key, 'stremio')
  const { restored, inApps } = await restoreViewing(w.prisma, payload, 'a', w.deps)
  assert.ok(restored > 0)
  assert.equal(inApps, 1)
  const back = w.stremioLib.get('tt0133093')
  assert.deepEqual(back.state, before.state, 'earlier watches included')
})

test('Stremio: an item changed since gets only the mark back; one never marked watched is left alone', async () => {
  const w = world()
  await removeViewing(w.prisma, 'a', 'sam', viewing({ apps: ['stremio'] }), w.deps)
  const item = w.stremioLib.get('tt0133093')
  item._mtime = '2026-12-14T10:00:00.000Z'
  item.state.timeOffset = 600000 // they started it again since
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  const st = w.stremioLib.get('tt0133093').state
  assert.equal(st.flaggedWatched, 1)
  assert.equal(st.timesWatched, 1)
  assert.equal(st.timeOffset, 600000, 'what they did since is kept')

  const fresh = world()
  fresh.stremioLib.get('tt0133093').state = { timesWatched: 0, flaggedWatched: 0 }
  const r = await removeViewing(fresh.prisma, 'a', 'sam', viewing({ apps: ['stremio'] }), fresh.deps)
  assert.equal(r.apps[0].outcome, 'none')
  assert.equal(JSON.parse(fresh.t.trash[0].payload).apps, undefined, 'nothing to put back')
})

test('Stremio episode: only that episode’s tick goes, and comes back', async () => {
  const w = world()
  const r = await removeViewing(w.prisma, 'a', 'sam', viewing({ itemId: SHOW, videoId: `${SHOW}:1:2`, apps: ['stremio'] }), w.deps)
  assert.equal(r.apps[0].outcome, 'unwatched')
  assert.deepEqual([...readWatched(w.stremioLib.get(SHOW).state.watched, EPISODES)], [`${SHOW}:1:1`])
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.deepEqual([...readWatched(w.stremioLib.get(SHOW).state.watched, EPISODES)].sort(), EPISODES.slice(0, 2))
})

test('Nuvio: the watched entry on the profile it was watched on goes, and comes back with its date', async () => {
  const w = world()
  const r = await removeViewing(w.prisma, 'a', 'ana', viewing({ apps: ['nuvio'] }), w.deps)
  assert.equal(r.apps[0].outcome, 'unwatched')
  assert.deepEqual(w.nuvioCalls[0], { delete: 2, keys: [{ content_id: 'tt0133093' }] })
  assert.equal(w.nuvioWatched[2].length, 0)
  assert.equal(w.nuvioWatched[1].length, 1, 'another profile’s entry stays')
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.equal(w.nuvioWatched[2][0].watched_at, '2026-12-13T21:30:00.000Z')
  // Finished on their own profile, while another profile of that login only has watch time that day: their own entry is the one.
  const own = world()
  own.t.movieWatchHistory.find((m) => m.id === 'm2').profileLabel = null
  own.t.watchActivity.push({ id: 'w9', accountId: 'a', userId: 'ana', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Dad' })
  await removeViewing(own.prisma, 'a', 'ana', viewing({ apps: ['nuvio'] }), own.deps)
  assert.deepEqual([own.nuvioWatched[1].length, own.nuvioWatched[2].length], [1, 0])
  // Nothing finished that day, and two other profiles of that login have watch time: never their own entry.
  for (const add of ['push', 'unshift']) {
    const two = world()
    const nuvio = two.deps.createProvider({ providerType: 'nuvio' })
    nuvio.getProfiles = async () => [{ profile_index: 1, name: 'Dad' }, { profile_index: 2, name: 'Ana' }, { profile_index: 3, name: 'Mum' }]
    two.nuvioWatched[3] = [{ ...two.nuvioWatched[1][0] }]
    two.t.movieWatchHistory = two.t.movieWatchHistory.filter((m) => m.id !== 'm2')
    two.t.watchActivity.find((a) => a.id === 'w6').profileLabel = 'Dad'
    two.t.watchActivity[add]({ id: 'w9', accountId: 'a', userId: 'ana', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Mum' })
    await removeViewing(two.prisma, 'a', 'ana', viewing({ apps: ['nuvio'] }), two.deps)
    assert.equal(two.nuvioWatched[2].length, 1, add)
    assert.deepEqual(two.nuvioCalls.map((c) => c.delete), [add === 'push' ? 1 : 3], add)
  }
  // Nothing finished that day, and their own profile has watch time beside another's: their own entry, whichever row comes first.
  for (const add of ['push', 'unshift']) {
    const mine = world()
    mine.t.movieWatchHistory = mine.t.movieWatchHistory.filter((m) => m.id !== 'm2')
    mine.t.watchActivity[add]({ id: 'w9', accountId: 'a', userId: 'ana', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Dad' })
    await removeViewing(mine.prisma, 'a', 'ana', viewing({ apps: ['nuvio'] }), mine.deps)
    assert.deepEqual([mine.nuvioCalls.map((c) => c.delete), mine.nuvioWatched[1].length], [[2], 1], add)
  }
})

test('Nuvio: a viewing on a household profile still finds the Nuvio profile of that name', async () => {
  // Jo has a Nuvio sign-in too, with a profile called Kid like the household
  // profile. The viewing names the household profile by its id on the server;
  // Nuvio knows its profiles by name only.
  const w = world()
  w.t.userProviderCredential.push({ id: 'c2', userId: 'jo', providerType: 'nuvio', nuvioRefreshToken: 'r-jo', nuvioUserId: 'n-jo' })
  w.deps.createProvider({ providerType: 'nuvio' }).getProfiles = async () => [{ profile_index: 1, name: 'Dad' }, { profile_index: 2, name: 'Kid' }]
  w.t.movieWatchHistory.find((m) => m.id === 'm3').profileKey = 'jellyfin:id:kid1'
  w.played.set('jf:tt0133093|id:kid1', { played: true, playedAt: Date.parse('2026-12-13T21:30:00Z'), playCount: 1 })
  const r = await removeViewing(w.prisma, 'a', 'jo', viewing({ apps: ['nuvio', 'aiostreams'] }), w.deps)
  assert.deepEqual(r.apps.map((a) => [a.key, a.outcome]), [['nuvio', 'unwatched'], ['aiostreams', 'unwatched']])
  assert.deepEqual(w.nuvioCalls, [{ delete: 2, keys: [{ content_id: 'tt0133093' }] }], 'the profile called Kid, not the main one')
  assert.equal(w.nuvioWatched[1].length, 1, 'the main profile’s entry stays')
  assert.deepEqual(w.jfCalls, [{ setPlayed: false, itemId: 'jf:tt0133093', profile: 'id:kid1' }], 'the household profile is still found by its id')
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.equal(w.nuvioWatched[2][0].watched_at, '2026-12-13T21:30:00.000Z')
  // No Nuvio profile of that name: their own, as for any name Nuvio doesn't have.
  const none = world()
  none.t.userProviderCredential.push({ id: 'c2', userId: 'jo', providerType: 'nuvio', nuvioRefreshToken: 'r-jo', nuvioUserId: 'n-jo' })
  none.t.movieWatchHistory.find((m) => m.id === 'm3').profileKey = 'jellyfin:id:kid1'
  await removeViewing(none.prisma, 'a', 'jo', viewing({ apps: ['nuvio'] }), none.deps)
  assert.deepEqual(none.nuvioCalls.map((c) => c.delete), [1])
})

test('Nuvio: a restore it refuses is sent again, dated now; an entry under a bare tmdb id is left', async () => {
  const w = world()
  await removeViewing(w.prisma, 'a', 'ana', viewing({ apps: ['nuvio'] }), w.deps)
  w.refuseNextPush()
  const t0 = Date.now()
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  assert.equal(w.nuvioWatched[2].length, 1)
  assert.ok(Date.parse(w.nuvioWatched[2][0].watched_at) >= t0 - 1000)

  const odd = world()
  odd.nuvioWatched[2] = [{ content_id: 'tmdb', video_id: '603', content_type: 'movie', season: null, episode: null, watched_at: '2026-12-13T21:30:00Z' }]
  odd.t.movieWatchHistory.find((m) => m.id === 'm2').itemId = 'tmdb:603'
  odd.t.watchActivity.find((a) => a.id === 'w6').itemId = 'tmdb:603'
  const r = await removeViewing(odd.prisma, 'a', 'ana', viewing({ itemId: 'tmdb:603', apps: ['nuvio'] }), odd.deps)
  assert.equal(r.apps[0].outcome, 'failed')
  assert.equal(odd.nuvioCalls.length, 0, 'nothing deleted')
  assert.equal(odd.t.movieWatchHistory.some((m) => m.id === 'm2'), false, 'SlickSync’s own removal stands')
})

test('AIOStreams: marked unplayed on the household profile it was watched on; the Trash marks it played on its date', async () => {
  const w = world()
  const r = await removeViewing(w.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), w.deps)
  assert.deepEqual(r.apps, [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'unwatched' }])
  assert.deepEqual(w.jfCalls[0], { setPlayed: false, itemId: 'jf:tt0133093', profile: 'Kid' })
  await restoreViewing(w.prisma, JSON.parse(w.t.trash[0].payload), 'a', w.deps)
  // AIOStreams keeps a date only on a playback stop: a stop at the very end.
  assert.deepEqual(w.jfCalls[1], { setPosition: 8160000, at: Date.parse('2026-12-13T21:30:00Z'), itemId: 'jf:tt0133093', profile: 'Kid' })
  assert.equal(w.played.get('jf:tt0133093|Kid').played, true)
})

test('AIOStreams: a household profile that is no longer signed in is refused, and the main profile is never marked instead', async () => {
  const mainHasIt = (w) => w.played.set('jf:tt0133093|', { played: true, playedAt: Date.parse('2026-12-01T20:00:00Z'), playCount: 1 })
  for (const gone of [{ token: null }, { skip: true }, { ownUserId: 'someone' }]) {
    const w = world()
    Object.assign(w.t.jellyfinProfile[0], gone)
    mainHasIt(w)
    const r = await removeViewing(w.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), w.deps)
    assert.deepEqual(r.apps, [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'failed', message: 'that sign-in needs reconnecting' }], JSON.stringify(gone))
    assert.deepEqual(w.jfCalls, [])
    assert.equal(w.played.get('jf:tt0133093|').played, true)
    assert.equal(w.t.movieWatchHistory.some((m) => m.id === 'm3'), false, 'SlickSync’s own removal stands')
  }
  // A list that can't be read is not taken for "no such profile".
  const down = world()
  mainHasIt(down)
  down.prisma.jellyfinProfile = { findMany: async () => { throw new Error('database is away') }, findFirst: async () => { throw new Error('database is away') } }
  const d = await removeViewing(down.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), down.deps)
  assert.deepEqual([d.apps[0].outcome, down.jfCalls], ['failed', []])
  // A label that is no profile of theirs (where it came from, say) is the main sign-in, as ever.
  const w = world()
  w.t.movieWatchHistory.find((m) => m.id === 'm3').profileLabel = 'Imported'
  // Somebody else has a profile of that name: it is not theirs.
  w.t.jellyfinProfile.push({ id: 'p9', accountId: 'a', ownerUserId: 'max', jellyfinUserId: 'x1', name: 'Imported', token: null, skip: false, ownUserId: null })
  mainHasIt(w)
  const r = await removeViewing(w.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), w.deps)
  assert.deepEqual(r.apps, [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'unwatched' }])
  assert.deepEqual(w.jfCalls[0], { setPlayed: false, itemId: 'jf:tt0133093', profile: null })
  // Finished on the main sign-in, while Kid only has watch time that day: the main mark is the one.
  const own = world()
  own.t.movieWatchHistory.find((m) => m.id === 'm3').profileLabel = null
  own.t.watchActivity.push({ id: 'w8', accountId: 'a', userId: 'jo', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Kid' })
  mainHasIt(own)
  const o = await removeViewing(own.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), own.deps)
  assert.deepEqual(o.apps, [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'unwatched' }])
  assert.deepEqual(own.jfCalls[0], { setPlayed: false, itemId: 'jf:tt0133093', profile: null })
  // Nothing finished that day, and two household profiles have watch time: one of theirs, never the main mark.
  for (const add of ['push', 'unshift']) {
    const two = world()
    two.t.jellyfinProfile.push({ id: 'p2', accountId: 'a', ownerUserId: 'jo', jellyfinUserId: 'baby1', name: 'Baby', token: 't-baby', skip: false, ownUserId: null })
    two.played.set('jf:tt0133093|Baby', { played: true, playedAt: Date.parse('2026-12-13T19:00:00Z'), playCount: 1 })
    two.t.movieWatchHistory = two.t.movieWatchHistory.filter((m) => m.id !== 'm3')
    two.t.watchActivity.find((a) => a.id === 'w7').profileLabel = 'Kid'
    two.t.watchActivity[add]({ id: 'w8', accountId: 'a', userId: 'jo', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Baby' })
    mainHasIt(two)
    const t = await removeViewing(two.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), two.deps)
    assert.deepEqual(t.apps, [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'unwatched' }], add)
    assert.deepEqual(two.jfCalls, [{ setPlayed: false, itemId: 'jf:tt0133093', profile: add === 'push' ? 'Kid' : 'Baby' }], add)
    assert.equal(two.played.get('jf:tt0133093|').played, true, add)
  }
  // Nothing finished that day, and the main sign-in has watch time beside Kid's: the main mark, whichever row comes first.
  for (const add of ['push', 'unshift']) {
    const mine = world()
    mine.t.movieWatchHistory = mine.t.movieWatchHistory.filter((m) => m.id !== 'm3')
    mine.t.watchActivity[add]({ id: 'w8', accountId: 'a', userId: 'jo', itemId: 'tt0133093', videoId: null, date: day('2026-12-13'), watchTimeSeconds: 600, profileLabel: 'Kid' })
    mainHasIt(mine)
    await removeViewing(mine.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), mine.deps)
    assert.deepEqual(mine.jfCalls, [{ setPlayed: false, itemId: 'jf:tt0133093', profile: null }], add)
    assert.equal(mine.played.get('jf:tt0133093|Kid').played, true, add)
  }
})

test('Jellyfin: not played there is "none"; a broken sign-in fails in plain words and SlickSync’s removal stands', async () => {
  const w = world()
  w.t.movieWatchHistory.push({ id: 'm4', accountId: 'a', userId: 'lee', itemId: 'tt0133093', itemName: 'The Matrix', watchedAt: new Date('2026-12-13T21:30:00Z') })
  const r = await removeViewing(w.prisma, 'a', 'lee', viewing({ apps: ['jellyfin'] }), w.deps)
  assert.deepEqual(r.apps, [{ key: 'jellyfin', name: 'Jellyfin', outcome: 'none' }])

  const b = world()
  b.breakSignIns()
  const r2 = await removeViewing(b.prisma, 'a', 'sam', viewing({ apps: ['stremio'] }), b.deps)
  assert.deepEqual(r2.apps, [{ key: 'stremio', name: 'Stremio', outcome: 'failed', message: 'that sign-in needs reconnecting' }])
  assert.equal(b.t.movieWatchHistory.some((m) => m.id === 'm1'), false)
})

test('two switches on at once: both apps change, and the Trash puts both back', async () => {
  const w = world()
  w.nuvioWatched[1] = [{ content_id: 'tt0133093', content_type: 'movie', title: 'The Matrix', season: null, episode: null, watched_at: '2026-12-13T21:30:00Z' }]
  const r = await removeViewing(w.prisma, 'a', 'sam', viewing({ apps: ['nuvio', 'stremio'] }), w.deps)
  assert.deepEqual(r.apps.map((x) => `${x.key}:${x.outcome}`), ['stremio:unwatched', 'nuvio:unwatched'])
  const payload = JSON.parse(w.t.trash[0].payload)
  assert.deepEqual(payload.apps.map((x) => x.key), ['stremio', 'nuvio'])
  const { inApps } = await restoreViewing(w.prisma, payload, 'a', w.deps)
  assert.equal(inApps, 2)
  assert.equal(w.stremioLib.get('tt0133093').state.flaggedWatched, 1)
  assert.equal(w.nuvioWatched[1].length, 1)
})

test('switches off: nothing is sent to any app', async () => {
  const w = world()
  const r = await removeViewing(w.prisma, 'a', 'sam', viewing(), w.deps)
  assert.deepEqual(r.apps, [])
  assert.equal(w.stremioLib.get('tt0133093').state.flaggedWatched, 1)
  assert.equal(w.nuvioCalls.length, 0)
})

// From here on the viewing has its profile's key, as every viewing recorded
// on a household profile does (server/utils/profileKeys.js).
test('AIOStreams: a viewing that has its profile’s key is marked on that user, whatever the profile is called now', async () => {
  const KID = 'id:kid1'
  const at = Date.parse('2026-12-13T21:30:00Z')
  const keyed = (w, key = 'jellyfin:id:kid1') => Object.assign(w.t.movieWatchHistory.find((m) => m.id === 'm3'), { profileLabel: 'Kid', profileKey: key })
  const has = (w, profile) => w.played.set(`jf:tt0133093|${profile}`, { played: true, playedAt: at, playCount: 1 })
  const remove = async (w) => (await removeViewing(w.prisma, 'a', 'jo', viewing({ apps: ['aiostreams'] }), w.deps)).apps

  // Renamed since it was watched: the row still says Kid.
  const w = world()
  keyed(w)
  has(w, KID)
  w.t.jellyfinProfile[0].name = 'Kiddo'
  assert.deepEqual(await remove(w), [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'unwatched' }])
  assert.deepEqual(w.jfCalls[0], { setPlayed: false, itemId: 'jf:tt0133093', profile: KID })
  const payload = JSON.parse(w.t.trash[0].payload)
  assert.equal(payload.apps[0].profile, KID, 'the Trash keeps the user, not a name')
  // Renamed again before the restore: it is still put back on that user.
  w.t.jellyfinProfile[0].name = 'Kit'
  await restoreViewing(w.prisma, payload, 'a', w.deps)
  assert.deepEqual(w.jfCalls[1], { setPosition: 8160000, at, itemId: 'jf:tt0133093', profile: KID })

  // Two household users traded names: the one it was watched on is called
  // Baby now, and the other one, who watched it too, is called Kid.
  const traded = world()
  keyed(traded)
  has(traded, KID)
  has(traded, 'id:baby1')
  traded.t.jellyfinProfile[0].name = 'Baby'
  traded.t.jellyfinProfile.push({ id: 'p2', accountId: 'a', ownerUserId: 'jo', jellyfinUserId: 'baby1', name: 'Kid', token: 't-baby', skip: false, ownUserId: null })
  assert.equal((await remove(traded))[0].outcome, 'unwatched')
  assert.deepEqual(traded.jfCalls, [{ setPlayed: false, itemId: 'jf:tt0133093', profile: KID }])
  assert.equal(traded.played.get('jf:tt0133093|id:baby1').played, true, 'the one called Kid now keeps theirs')

  // Not signed in any more, or no longer one of theirs: refused, and the
  // main profile is never marked instead.
  for (const gone of [{ token: null }, { skip: true }, { jellyfinUserId: 'elsewhere' }]) {
    const g = world()
    keyed(g)
    has(g, KID)
    has(g, '')
    Object.assign(g.t.jellyfinProfile[0], gone)
    assert.deepEqual(await remove(g), [{ key: 'aiostreams', name: 'AIOStreams', outcome: 'failed', message: 'that sign-in needs reconnecting' }], JSON.stringify(gone))
    assert.deepEqual(g.jfCalls, [])
    assert.equal(g.played.get('jf:tt0133093|').played, true)
  }

  // The key is the sign-in's own user (they were that profile before they
  // became a person of their own): their own mark.
  const own = world()
  keyed(own, 'jellyfin:id:jo1')
  has(own, '')
  assert.equal((await remove(own))[0].outcome, 'unwatched')
  assert.deepEqual(own.jfCalls, [{ setPlayed: false, itemId: 'jf:tt0133093', profile: null }])

  // A Trash record made before keys names the profile: it is still put back.
  const old = world()
  const { putBack } = require('../server/utils/removeViewingMarks')
  assert.equal(await putBack(old.prisma, 'a', { key: 'aiostreams', userId: 'jo', itemId: 'jf:tt0133093', at, profile: 'Kid' }, old.deps), 1)
  assert.deepEqual(old.jfCalls[0], { setPosition: 8160000, at, itemId: 'jf:tt0133093', profile: 'Kid' })
})
