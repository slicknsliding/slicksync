// One viewing is one alert. Play a film, pause it, come back: whoever notices
// (the proxy, Stremio's player events, AIOStreams' Watch State, a Jellyfin
// server's sessions, the library read), only the first says so. A viewing
// nobody has seen for an hour is over, and the next one is news again
// (utils/startNotifyDedupe.js).
//
// The real functions run against a small in-memory database and a clock the
// test moves; only the network and the sending are stood in for.
const test = require('node:test')
const { mock } = require('node:test')
const assert = require('node:assert/strict')

const U = '../server/utils/'
const stub = (name, exports) => {
  const p = require.resolve(U + name)
  require.cache[p] = { id: p, filename: p, loaded: true, exports }
}
const alerts = []
stub('pushNotifications', { notifyPushForType: async (_p, _a, type, m) => { if (type === 'notifyOnActivity') alerts.push(`${m.title}: ${m.body}`) } })
stub('automation/engine', { emitAutomationEvent: async () => {} })
stub('notify', { fetchMetadata: async () => null, postDiscord: async () => {}, getUserAvatarUrl: async () => null })
// Stands in for the household check: addresses listed here are strangers'.
const strangers = new Set()
require(U + 'unknownDevices').unknownAddresses = async (_p, _a, ips) => new Map(ips.filter((ip) => strangers.has(ip)).map((ip) => [ip, { ip }]))
require(U + 'discreteWatch').describeTitle = async () => ({ title: 'Heat', poster: null })

const dedupe = require(U + 'startNotifyDedupe')
const jellyfin = require(U + 'jellyfinLive')
const watchState = require(U + 'watchState')
const stremio = require(U + 'stremioAddonEvents')
const proxy = require(U + 'proxyStreamMonitor')._test
const metrics = require(U + 'metricsProcessor')

const MIN = 60 * 1000
const HOME = '198.51.100.10'
const STRANGER = '203.0.113.30'
let streams = []
let t0 = Date.parse('2026-12-01T18:00:00Z')
const at = (m) => mock.timers.setTime(t0 + m * MIN)

const FILM = { metadataItemId: 'tt1', metadataItemType: 'movie', metadataName: 'Heat' }
const SHOW = { metadataItemId: 'tt5', metadataItemType: 'series', metadataName: 'Some Show' }

// `matched`: file name -> the title the proxy matched it to.
function world({ cfg = { notifyOnActivity: true }, people = [{}], matched = { 'Heat.1995.mkv': FILM } } = {}) {
  const users = people.map((u, i) => ({ id: `u${i + 1}`, accountId: 'default', username: ['Mia', 'Leo'][i], email: `p${i}@example.invalid`, ...u }))
  const account = { sync: JSON.stringify(cfg) }
  const cursors = new Map()
  const rows = []
  const history = new Map()
  const cursorKey = (w) => `${w.accountId_userId_videoId.userId}|${w.accountId_userId_videoId.videoId}`
  const historyTable = {
    findUnique: async ({ where }) => history.get(JSON.stringify(where)) || null,
    upsert: async ({ where, create }) => { history.set(JSON.stringify(where), create) },
    findFirst: async () => null,
    findMany: async () => [],
  }
  const tables = {
    appAccount: { findFirst: async () => account, findUnique: async () => account },
    user: { findMany: async () => users },
    watchStateCursor: {
      findUnique: async ({ where }) => cursors.get(cursorKey(where)) || null,
      upsert: async ({ where, create, update }) => {
        const k = cursorKey(where)
        const old = cursors.get(k)
        cursors.set(k, old ? { ...old, ...update, updatedAt: new Date() } : { accumulatedSeconds: 0, createdAt: new Date(), updatedAt: new Date(), ...create })
      },
      update: async ({ where, data }) => { cursors.set(cursorKey(where), { ...cursors.get(cursorKey(where)), ...data, updatedAt: new Date() }) },
      delete: async ({ where }) => { cursors.delete(cursorKey(where)) },
      deleteMany: async () => ({}),
    },
    proxyStreamSession: {
      findUnique: async ({ where }) => {
        const c = where.accountId_aiostreamsUser_clientIp_url
        const r = rows.find((x) => (c ? x.url === c.url && x.clientIp === c.clientIp && x.aiostreamsUser === c.aiostreamsUser : x.id === where.id))
        return r ? { ...r } : null
      },
      upsert: async ({ where, create, update }) => {
        const c = where.accountId_aiostreamsUser_clientIp_url
        let r = rows.find((x) => x.url === c.url && x.clientIp === c.clientIp && x.aiostreamsUser === c.aiostreamsUser)
        if (r) Object.assign(r, update)
        else {
          r = { id: `row-${t0}-${rows.length}`, endTime: null, metadataMatchedAt: new Date(), posterUrl: null, metadataItemId: null, metadataItemType: null, metadataName: null, ...create, ...matched[create.filename] }
          rows.push(r)
        }
        return { ...r }
      },
      findMany: async ({ where }) => (where.isActive === true && !where.OR
        ? rows.filter((r) => r.isActive && (!where.aiostreamsUser || r.aiostreamsUser === where.aiostreamsUser) && r.id !== where.NOT?.id).map((r) => ({ ...r }))
        : []),
      updateMany: async ({ where, data }) => {
        for (const r of rows) if (where.id?.in?.includes(r.id)) Object.assign(r, data)
        return { count: 1 }
      },
    },
    movieWatchHistory: historyTable,
    episodeWatchHistory: historyTable,
    $transaction: async (a) => (Array.isArray(a) ? Promise.all(a) : a(prisma)),
  }
  const empty = new Proxy({}, { get: (_t, method) => async () => (String(method) === 'findMany' ? [] : null) })
  const prisma = new Proxy(tables, { get: (target, name) => (name in target ? target[name] : empty) })
  return { prisma, users }
}

const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)) }

function scene(name, opts, fn) {
  test(name, async () => {
    mock.timers.enable({ apis: ['Date'], now: t0 })
    const real = { fetch: global.fetch, log: console.log, warn: console.warn }
    console.log = () => {}
    console.warn = () => {}
    global.fetch = async (url) => {
      if (String(url).endsWith('/auth/login')) return new Response('{}', { status: 200, headers: { 'set-cookie': 's=1' } })
      if (String(url).includes('/streams/live')) return new Response(JSON.stringify({ data: { streams } }), { status: 200, headers: { 'content-type': 'application/json' } })
      throw new Error('no network')
    }
    try {
      dedupe.forgetClaimsForTests()
      stremio._resetForTests()
      proxy.reset()
      for (const id of ['u1', 'u2']) jellyfin.forgetUser(id)
      jellyfin.drainStarts()
      strangers.clear()
      streams = []
      alerts.length = 0
      const w = world(opts)
      const said = async (expected, why) => { await settle(); assert.deepEqual(alerts, expected, why) }
      await fn({ ...w, said })
    } finally {
      Object.assign(console, { log: real.log, warn: real.warn })
      global.fetch = real.fetch
      mock.timers.reset()
      t0 += 5 * 24 * 60 * MIN
    }
  })
}

const poll = (prisma) => proxy.pollOnce(prisma, 'default', { baseUrl: 'http://aiostreams.example', username: 'a', password: 'b' })
/** What AIOStreams lists for a stream opened at minute `from` with data up to minute `to`. */
const stream = (key, from, to, extra = {}) => ({ username: 'Mia', clientIp: HOME, targetKey: key, filename: 'Heat.1995.mkv', requests: 3, startedAt: t0 + from * MIN, lastSeenAt: t0 + to * MIN, activeReads: 1, idleMs: 0, ...extra })
/** Polls at these minutes while a stream opened at `from` plays. */
async function plays(prisma, key, from, minutes, extra) {
  for (const m of minutes) { at(m); streams = [stream(key, from, m, extra)]; await poll(prisma) }
}
/** The stream is let go of: polled until its row is closed. */
async function gone(prisma, m) {
  at(m); streams = []
  await poll(prisma)
}
/** The library as saved at minute `savedAt`, `position` minutes in, read now. */
const libraryRead = (prisma, users, position, savedAt, item = {}) => {
  const when = new Date(t0 + savedAt * MIN).toISOString()
  return metrics.processUserLibrary(prisma, 'default', users[0].id, [{
    _id: 'tt1', type: 'movie', name: 'Heat', poster: 'https://p.example/x.jpg', _mtime: when, ...item,
    state: { video_id: item.videoId || 'tt1', timeOffset: position * MIN, duration: 120 * MIN, lastWatched: when },
  }], new Date(), users)
}
const session = (extra = {}) => ({ itemId: 'tt1', itemType: 'movie', itemName: 'Heat', positionMs: 1000, durationMs: 120 * MIN, paused: false, ...extra })
async function sessionsPass(prisma, users, list) {
  jellyfin.recordLive('u1', list)
  await jellyfin.announceStarts(prisma, 'default', users)
}
const player = async (prisma, user, action, positionMin, video = 'tt0113277', type = 'movie') => {
  await stremio.applyPlayerEvent(prisma, user, type, video, `action=${action}&currentTime=${positionMin * MIN}&duration=${120 * MIN}`)
  await settle()
}
let eventId = 0
const push = async (prisma, user, event, positionMin, extra = {}) => {
  await watchState.handlePush(prisma, user, 'movie', 'tt1', { id: `once-${++eventId}`, metaId: 'tt1', event, positionMs: positionMin * MIN, durationMs: 120 * MIN, at: Date.now() / 1000, ...extra })
  await settle()
}
const STARTED = 'Mia started watching: Heat'
const PROXY_STARTED = 'Mia started watching: Heat (1995)'

// --- One viewing, one alert -------------------------------------------------

scene('proxy start, then the first library save at a pause 30 minutes in', {}, async ({ prisma, users, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 10, 20, 30])
  at(31)
  await libraryRead(prisma, users, 30, 30)
  await said([PROXY_STARTED])
})

for (const [what, key] of [['the same stream key', 'k'], ['a new stream key', 'k2']]) {
  scene(`proxy resume after a 15 minute pause, ${what}`, {}, async ({ prisma, said }) => {
    await plays(prisma, 'k', 0, [0, 1, 5])
    await gone(prisma, 12)
    // First polled 20 seconds in, so it only shows it is playing a poll later.
    await plays(prisma, key, 20, [20.33, 20.83, 21.33])
    await said([PROXY_STARTED])
  })
}

scene('a stream with no matched title, resumed after 3 minutes', { matched: {} }, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 5])
  await gone(prisma, 7)
  await plays(prisma, 'k2', 8, [8.33, 8.83])
  await said([PROXY_STARTED])
})

scene('a film running past the hour, paused and resumed', {}, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 30, 60, 90])
  await gone(prisma, 95)
  await plays(prisma, 'k2', 100, [100.33, 101])
  await said([PROXY_STARTED])
})

scene('SlickTrax: paused for 25 minutes', {}, async ({ prisma, users, said }) => {
  await player(prisma, users[0], 'start', 0)
  at(30); await player(prisma, users[0], 'pause', 30)
  at(55); await player(prisma, users[0], 'start', 30)
  await said([STARTED])
})

scene('SlickTrax: stopped and opened again', {}, async ({ prisma, users, said }) => {
  await player(prisma, users[0], 'start', 0)
  at(30); await player(prisma, users[0], 'stop', 30)
  at(32); await player(prisma, users[0], 'start', 30)
  await said([STARTED])
})

scene('Jellyfin: the session leaves the list for 5 minutes', {}, async ({ prisma, users, said }) => {
  for (let m = 0; m < 30; m++) { at(m); await sessionsPass(prisma, users, [session()]) }
  for (let m = 30; m < 35; m++) { at(m); await sessionsPass(prisma, users, []) }
  at(35); await sessionsPass(prisma, users, [session()])
  await said([STARTED])
})

scene('Jellyfin: one empty read', {}, async ({ prisma, users, said }) => {
  for (let m = 0; m < 30; m++) { at(m); await sessionsPass(prisma, users, [session()]) }
  at(30); await sessionsPass(prisma, users, [])
  at(31); await sessionsPass(prisma, users, [session()])
  await said([STARTED])
})

scene('Watch State: stopped and started again', {}, async ({ prisma, users, said }) => {
  await push(prisma, users[0], 'start', 0)
  at(30); await push(prisma, users[0], 'stop', 30)
  at(35); await push(prisma, users[0], 'start', 30)
  await said([STARTED])
})

scene('the library read gets there before the proxy', {}, async ({ prisma, users, said }) => {
  at(0.8); await libraryRead(prisma, users, 30, 0.7)
  await settle()
  await plays(prisma, 'k', 0, [1, 1.5])
  await said(['Mia watched: Heat'])
})

scene('Jellyfin: a title resumed partway is only "started watching", from the same pass', {}, async ({ prisma, users, said }) => {
  jellyfin.recordLive('u1', [session({ positionMs: 40 * MIN })])
  await libraryRead(prisma, users, 40, 0)
  await settle()
  await jellyfin.announceStarts(prisma, 'default', users)
  await said([STARTED])
})

// --- What is still news -----------------------------------------------------

scene('the same title an hour after it was last seen', {}, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 30])
  await gone(prisma, 32)
  await plays(prisma, 'k2', 90, [90.33, 91])
  await said([PROXY_STARTED, PROXY_STARTED])
})

scene('a different title', { matched: { 'Heat.1995.mkv': FILM, 'Ronin.1998.mkv': { metadataItemId: 'tt2', metadataItemType: 'movie', metadataName: 'Ronin' } } }, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1])
  await gone(prisma, 3)
  await plays(prisma, 'k2', 4, [4, 5], { filename: 'Ronin.1998.mkv' })
  await said([PROXY_STARTED, 'Mia started watching: Ronin (1998)'])
})

scene('two films with the same name', { matched: { 'Heat.1995.mkv': FILM, 'Heat.1986.mkv': { ...FILM, metadataItemId: 'tt3' } } }, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1])
  await gone(prisma, 3)
  await plays(prisma, 'k2', 4, [4, 5], { filename: 'Heat.1986.mkv' })
  await said([PROXY_STARTED, 'Mia started watching: Heat (1986)'])
})

scene('the next episode, whoever sees it', { matched: { 'Some.Show.S01E01.mkv': SHOW, 'Some.Show.S01E02.mkv': SHOW } }, async ({ prisma, users, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 40], { filename: 'Some.Show.S01E01.mkv' })
  at(41); await libraryRead(prisma, users, 40, 40, { _id: 'tt5', type: 'series', name: 'Some Show', videoId: 'tt5:1:1' })
  await settle()
  await gone(prisma, 43)
  await plays(prisma, 'k2', 44, [44, 45], { filename: 'Some.Show.S01E02.mkv' })
  at(46); await libraryRead(prisma, users, 60, 45, { _id: 'tt5', type: 'series', name: 'Some Show', videoId: 'tt5:1:2' })
  await settle()
  at(90); await libraryRead(prisma, users, 60, 89, { _id: 'tt5', type: 'series', name: 'Some Show', videoId: 'tt5:1:3' })
  await said(['Mia started watching: Some Show S1E1', 'Mia started watching: Some Show S1E2', 'Mia watched: Some Show S01E03'])
})

scene('the next episode, in streams that carry no episode number', { matched: { 'Some.Show.101.mkv': SHOW, 'Some.Show.102.mkv': SHOW } }, async ({ prisma, users, said }) => {
  await plays(prisma, 'k', 0, [0, 1, 20], { filename: 'Some.Show.101.mkv' })
  at(21); await libraryRead(prisma, users, 20, 20, { _id: 'tt5', type: 'series', name: 'Some Show', videoId: 'tt5:1:1' })
  await settle()
  await gone(prisma, 23)
  await plays(prisma, 'k2', 24, [24, 25], { filename: 'Some.Show.102.mkv' })
  await settle()
  assert.equal(alerts.length, 2, alerts.join(' | '))
})

scene('the next episode on SlickTrax', {}, async ({ prisma, users, said }) => {
  await player(prisma, users[0], 'start', 0, 'tt0903747:1:1', 'series')
  at(40); await player(prisma, users[0], 'stop', 40, 'tt0903747:1:1', 'series')
  await player(prisma, users[0], 'start', 0, 'tt0903747:1:2', 'series')
  await said(['Mia started watching: Heat S1E1', 'Mia started watching: Heat S1E2'])
})

scene('a different person', { people: [{}, {}] }, async ({ prisma, said }) => {
  await plays(prisma, 'k', 0, [0, 1])
  at(2); streams = [stream('k', 0, 2), stream('k2', 1, 2, { username: 'Leo' })]
  await poll(prisma)
  await said([PROXY_STARTED, 'Leo started watching: Heat (1995)'])
})

scene('an unknown device is its own viewer, once per address', {}, async ({ prisma, said }) => {
  strangers.add(STRANGER)
  const OTHER = '203.0.113.31'
  strangers.add(OTHER)
  await plays(prisma, 'k', 0, [0, 1])
  await gone(prisma, 3)
  await plays(prisma, 'k', 4, [4, 5, 20], { clientIp: STRANGER })
  await gone(prisma, 22)
  await plays(prisma, 'k2', 35, [35.33, 36], { clientIp: STRANGER })
  await gone(prisma, 38)
  await plays(prisma, 'k', 39, [39, 40], { clientIp: OTHER })
  const unknown = 'Unknown device started watching: Heat (1995) · on your AIOStreams login'
  await said([PROXY_STARTED, unknown, unknown])
})

// --- Settings apply as before -----------------------------------------------

async function everyPipeline({ prisma, users }) {
  await plays(prisma, 'k', 0, [0, 1])
  await sessionsPass(prisma, users, [session({ itemId: 'tt7' })])
  await player(prisma, users[0], 'start', 0)
  await push(prisma, users[0], 'start', 0, { metaId: 'tt8' })
  await libraryRead(prisma, users, 30, 0, { _id: 'tt9', videoId: 'tt9' })
}

scene('alerts off for the household: nothing from anywhere', { cfg: { notifyOnActivity: false } }, async (w) => {
  await everyPipeline(w)
  await w.said([])
})

scene('a person who opted out: nothing about them', { people: [{ notifyOnWatch: false }] }, async (w) => {
  await everyPipeline(w)
  await w.said([])
})

scene('the same with alerts on: all five are heard', {}, async (w) => {
  await everyPipeline(w)
  await settle()
  assert.equal(alerts.length, 5, alerts.join(' | '))
})

scene('a library read that could not be announced leaves the start to the others', { cfg: { notifyOnActivity: false } }, async ({ prisma, users, said }) => {
  await libraryRead(prisma, users, 30, 0)
  await settle()
  assert.equal(dedupe.claimStart('default', 'u1', 'tt1'), true)
  await said([])
})

// A session first seen paused is never announced as started, so it must not
// silence the library's "watched" either.
scene('Jellyfin: a session first seen paused leaves the library read its alert', {}, async ({ prisma, users, said }) => {
  await sessionsPass(prisma, users, [session({ paused: true })])
  at(1); await sessionsPass(prisma, users, [session()])
  await libraryRead(prisma, users, 40, 1)
  await said(['Mia watched: Heat'])
})

// --- The claims themselves --------------------------------------------------

scene('a claim lasts an hour from when it was last seen', {}, async () => {
  const claim = (v) => dedupe.claimStart('a', 'u', 'tt1', v)
  assert.equal(claim(), true)
  at(59); dedupe.touchClaim('a', 'u', 'tt1')
  at(118); assert.equal(claim(), false, 'renewed by the touch')
  at(179); assert.equal(claim(), true, 'an hour after the last look')
  at(300); dedupe.touchClaim('a', 'u', 'tt1', {}, { create: false })
  assert.equal(claim(), true, 'a touch that may not create leaves nothing')
  at(400); dedupe.touchClaim('a', 'u', 'tt1')
  assert.equal(claim(), false, 'one that may makes the claim')
})

scene('an episode is matched by what both sides know', {}, async () => {
  const claim = (v) => dedupe.claimStart('a', 'u', 'tt5', v)
  assert.equal(claim({}), true)
  assert.equal(claim({ season: 1, episode: 1 }), false, 'the same viewing, now with its episode')
  assert.equal(claim({ season: 1, episode: 2 }), true)
  assert.equal(claim({ season: null, episode: 2 }), false, 'no season to compare')
  assert.equal(claim({ season: 2, episode: 2 }), true)
})

scene('the claims stay bounded', {}, async () => {
  for (let i = 0; i < dedupe.MAX_TITLES + 50; i++) dedupe.claimStart('a', 'u', `tt${i}`)
  assert.equal(dedupe.claimCountForTests(), dedupe.MAX_TITLES)
  assert.equal(dedupe.claimStart('a', 'u', `tt${dedupe.MAX_TITLES + 49}`), false, 'the newest are kept')
  at(61); dedupe.claimStart('a', 'u', 'other')
  assert.equal(dedupe.claimCountForTests(), 1, 'the expired are dropped')
})
