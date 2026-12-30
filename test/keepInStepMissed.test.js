// Keep in step: a title one of the places doesn't have is listed with what
// moved, and one a place fails to take is listed once the passes stop trying
// (server/utils/watchCopy/keepInStep.js, the writers in adapters.js).
const test = require('node:test')
const assert = require('node:assert/strict')
const kis = require('../server/utils/watchCopy/keepInStep')
const inStep = require('../server/utils/watchCopy/inStep')
const bits = require('../server/utils/watchCopy/stremioWatched')
const { ADAPTERS, showVideos, forgetForTests } = require('../server/utils/watchCopy/adapters')
const { createJellyfinProvider } = require('../server/providers/jellyfin')

const MIN = 60000
const NOW = Date.parse('2026-12-23T20:00:00Z')
const ON = NOW - 60 * MIN
const AT = NOW - 5 * MIN
const status = (code) => Object.assign(new Error(`HTTP ${code}`), { status: code })

const film = (id, title, at = AT) => ({ content_id: id, content_type: 'movie', title, watched_at: at })
const seen = (e, at = AT) => ({ content_id: 'tt5', content_type: 'series', title: 'T-Rex', season: 1, episode: e, watched_at: at })
const stopped = (e, position, at = AT) => ({ content_id: 'tt5', content_type: 'series', season: 1, episode: e, position: position * MIN, duration: 40 * MIN, last_watched: at, progress_key: `tt5_s1e${e}` })

// A Jellyfin-type server holding `has`: { title id: [episode numbers] or true for a film }.
function server(kind, has = {}) {
  const held = new Map()
  const s = { find: null, write: null, has, calls: [] }
  const write = (id, row) => { s.calls.push(id); if (s.write) throw s.write; held.set(id, row) }
  const parts = (itemId) => {
    const [id, e] = itemId.split('/')
    return e ? { type: 'episode', id, seriesName: 'T-Rex', season: 1, episode: Number(e) } : { type: 'movie', id, name: id }
  }
  s.provider = {
    serverKind: kind,
    titleIndex: async () => (kind === 'jellyfin' ? new Map(Object.keys(s.has).map((id) => [id, { itemId: id }])) : null),
    findItem: async (id, type, opts) => { assert.equal(opts.strict, true); if (s.find) throw s.find; return s.has[id] ? id : null },
    episodesOf: async (id) => s.has[id].map((e) => ({ itemId: `${id}/${e}`, season: 1, episode: e, aired: ON })),
    watchState: async () => [...held].map(([itemId, r]) => ({ itemId, ...parts(itemId), durationMs: 40 * MIN, ...r })),
    runtimeMs: async () => 0,
    setPlayedAt: async (id, at) => write(id, { played: true, playedAt: at || NOW, positionMs: 0 }),
    setPosition: async (id, pos, _profile, at) => write(id, { played: false, playedAt: at || NOW, positionMs: pos }),
  }
  return s
}

/** Chris on Nuvio (sends), in step with `others`: { name: server() | a Stremio library (array) }. */
function world(others) {
  forgetForTests()
  const nuvioData = { watched: [], progress: [], library: [] }
  const people = [{ id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 }]
  for (const [name, o] of Object.entries(others)) {
    people.push(Array.isArray(o)
      ? { id: name, accountId: 'acc', username: name, providerType: 'stremio', stremioAuthKey: 'k' }
      : { id: name, accountId: 'acc', username: name, providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: o.provider.serverKind })
  }
  const members = Object.entries(others).map(([name, o]) => ({ side: `${name}|${Array.isArray(o) ? 'stremio' : 'jellyfin'}`, mode: Array.isArray(o) ? 'both' : 'receive' }))
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, members: JSON.stringify(members), enabledAt: new Date(ON), lastPassAt: null, lastError: null, missed: null }
  const moves = []
  const saves = []
  const prisma = {
    user: {
      findFirst: async ({ where }) => people.find((p) => p.id === where.id) || null,
      findMany: async ({ where }) => people.filter((p) => where.id.in.includes(p.id)),
    },
    userProviderCredential: { findMany: async () => [] },
    jellyfinProfile: { findMany: async () => [] },
    watchSyncSetting: {
      findUnique: async () => setting,
      findMany: async () => [{ ...setting }],
      update: async ({ data }) => { if ('missed' in data) saves.push(data.missed); return Object.assign(setting, data) },
      upsert: async ({ update }) => Object.assign(setting, update),
    },
    watchSyncMove: {
      findMany: async ({ skip }) => (skip ? [] : moves.slice().reverse()),
      createMany: async ({ data }) => { moves.push(...data) },
      deleteMany: async () => ({ count: 0 }),
    },
  }
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }],
    getProfileAvatars: async () => new Map(),
    getWatchState: async () => nuvioData,
    pushWatchedItems: async (_p, items) => { nuvioData.watched.push(...items) },
    pushWatchProgress: async (_p, items) => { nuvioData.progress.push(...items) },
    pushLibraryItems: async () => {}, deleteWatchProgress: async () => {},
  }
  const stremio = (library) => ({
    getLibrary: async () => library,
    addLibraryItem: async (items) => { for (const i of items) { const k = library.findIndex((x) => x._id === i._id); if (k >= 0) library[k] = i; else library.push(i) } },
  })
  const deps = {
    decrypt: (t) => t,
    createProvider: (row) => (row.providerType === 'nuvio' ? nuvio : row.providerType === 'stremio' ? stremio(others[row.id]) : others[row.id].provider),
  }
  let at = NOW
  return {
    prisma, deps, setting, moves, saves, nuvioData,
    // As scheduled: the clock moves unless a place could not be read or written as a whole.
    pass: async () => { await kis.runAll(prisma, () => deps, at); at += 4 * MIN },
    list: async () => (await kis.describe(prisma, deps, 'acc', 'u1')).moves,
    stored: () => kis.readMissed(setting.missed),
  }
}
const rows = (list) => list.map((m) => [m.what, m.to, m.missed])
const moved = (w) => w.setting.lastPassAt && +w.setting.lastPassAt

test('a title the server does not have gets a row of its own, and the pass counts as done', async () => {
  const w = world({ Sam: server('aiometadata') })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.deepEqual(await w.list(), [{ at: new Date(AT), title: 'Film', what: 'Watched', from: '', to: [], missed: ['AIOMetadata · Sam'] }])
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW)
  assert.equal(w.moves.length, 0)
})

test('five places, one without the title: said on the row of what moved', async () => {
  const has = () => ({ tt5: [1, 2, 3] })
  const w = world({ Sam: server('aiometadata'), Mia: server('aiostreams', has()), Kim: server('aiometadata', has()), Lee: server('jellyfin', has()) })
  w.nuvioData.watched.push(seen(1))
  await w.pass()
  const list = await w.list()
  assert.equal(list.length, 1)
  assert.deepEqual(list[0].to, ['AIOStreams · Mia', 'AIOMetadata · Kim', 'Jellyfin · Lee'])
  assert.deepEqual(list[0].missed, ['AIOMetadata · Sam'])
  assert.equal('refused' in list[0], false)
})

test('the same miss again is the same entry; new progress refreshes it; a later success takes it off', async () => {
  const sam = server('aiometadata')
  const w = world({ Sam: sam })
  w.nuvioData.progress.push(stopped(1, 10))
  await w.pass()
  const first = w.stored()
  assert.deepEqual(first, [{ key: 'tt5', ep: '1:1', title: 'tt5', what: 'S1 E1 · 30 min left', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] }])
  await w.pass()
  assert.deepEqual(w.stored(), first)
  assert.equal(w.saves.length, 1, 'nothing changed, nothing written')
  w.nuvioData.progress[0] = stopped(1, 20, NOW)
  await w.pass()
  assert.equal(w.stored().length, 1)
  assert.equal(w.stored()[0].at, NOW)
  assert.equal(w.stored()[0].what, 'S1 E1 · 20 min left')
  sam.has.tt5 = [1]
  await w.pass()
  assert.equal(w.setting.missed, null)
  assert.deepEqual((await w.list()).map((m) => [m.to, m.missed]), [[['AIOMetadata · Sam'], undefined]])
})

test('one title that keeps failing never holds the clock: the next passes try it again, then it is said', async () => {
  // Never answering is "couldn’t update"; an error for a title it doesn't hold, "couldn’t find it".
  for (const [code, why] of [[504, 'refused'], [500, 'missing']]) {
    const sam = server('aiometadata', { tt1: true, tt2: true })
    const w = world({ Sam: sam })
    w.nuvioData.watched.push(film('tt1', 'Film'), film('tt2', 'Other'))
    // The server takes everything else.
    const find = sam.provider.findItem
    let tries = 0
    sam.provider.findItem = async (id, ...rest) => { if (id === 'tt1') { tries++; throw status(code) } return find(id, ...rest) }
    for (let i = 0; i < 3; i++) {
      await w.pass()
      assert.equal(w.setting.lastError, null)
      assert.equal(moved(w), NOW + i * 4 * MIN)
      assert.deepEqual(w.stored(), [])
      assert.deepEqual((await w.list()).map((m) => [m.title, m.to]), [['Other', ['AIOMetadata · Sam']]])
    }
    // The last pass that looks back that far: it won't be tried again, so it is said.
    await w.pass()
    assert.equal(tries, 4)
    assert.equal(w.setting.lastError, null)
    assert.deepEqual(w.stored().map((e) => [e.title, e.to]), [['Film', [{ label: 'AIOMetadata · Sam', why }]]])
    await w.pass()
    assert.equal(tries, 4)
    assert.equal(moved(w), NOW + 16 * MIN)
    assert.equal(w.stored().length, 1)
  }
})

test('one that failed and is already older than the next look-back is said at once', async () => {
  const sam = server('aiometadata', { tt1: true })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film', NOW - 30 * MIN))
  sam.write = status(503)
  await w.pass()
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW)
  assert.deepEqual(w.stored().map((e) => e.to), [[{ label: 'AIOMetadata · Sam', why: 'refused' }]])
})

test('a listed title is stored again when only its reason changes', async () => {
  const sam = server('aiometadata', { tt1: true })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  sam.write = status(500)
  for (let i = 0; i < 5; i++) await w.pass()
  assert.deepEqual(w.stored()[0].to, [{ label: 'AIOMetadata · Sam', why: 'refused' }])
  // The server no longer has it at all.
  delete sam.has.tt1
  sam.write = null
  w.setting.lastPassAt = null // or the title isn't planned again
  const saves = w.saves.length
  await w.pass()
  assert.deepEqual(w.stored()[0].to, [{ label: 'AIOMetadata · Sam', why: 'missing' }])
  assert.equal(w.saves.length, saves + 1)
  assert.deepEqual((await w.list()).map((m) => [m.missed, m.refused]), [[['AIOMetadata · Sam'], undefined]])
})

test('a server that is out for a title is not a miss: the next pass tries again, and it moves', async () => {
  const sam = server('aiometadata', { tt1: true })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  sam.find = status(503)
  for (let i = 0; i < 3; i++) await w.pass()
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW + 8 * MIN)
  assert.deepEqual(await w.list(), [])
  assert.deepEqual(w.stored(), [])
  sam.find = null
  await w.pass()
  assert.equal(w.setting.lastError, null)
  assert.deepEqual((await w.list()).map((m) => [m.to, m.missed, m.refused]), [[['AIOMetadata · Sam'], undefined, undefined]])
  assert.deepEqual(w.stored(), [])
})

test('a lookup or a write that keeps failing is said on the last pass that tries it, and the clock never stops', async () => {
  for (const [stage, field] of [['find', 'missed'], ['write', 'refused']]) {
    const sam = server('aiometadata', { tt1: true })
    const w = world({ Sam: sam })
    w.nuvioData.watched.push(film('tt1', 'Film'))
    sam[stage] = status(500)
    for (let i = 0; i < 3; i++) {
      await w.pass()
      assert.equal(w.setting.lastError, null)
      assert.equal(moved(w), NOW + i * 4 * MIN)
      assert.deepEqual(await w.list(), [])
    }
    await w.pass()
    assert.equal(w.setting.lastError, null)
    assert.equal(moved(w), NOW + 12 * MIN)
    const list = await w.list()
    assert.equal(list.length, 1)
    assert.deepEqual(list[0][field], ['AIOMetadata · Sam'])
    // Still failing while a pass looks back further (a place that was out held
    // the clock): tried once more, and it stays the one line.
    w.setting.lastPassAt = null
    const saves = w.saves.length
    await w.pass()
    assert.equal(w.setting.lastError, null)
    assert.equal(w.stored().length, 1)
    assert.equal(w.saves.length, saves)
    // The server out instead: never "couldn’t find it".
    sam[stage] = status(503)
    w.setting.lastPassAt = null
    await w.pass()
    assert.deepEqual(w.stored().map((e) => e.to), [[{ label: 'AIOMetadata · Sam', why: 'refused' }]])
  }
})

test('a listed title with new progress is tried again, and its line goes when it arrives', async () => {
  const sam = server('aiometadata', { tt1: true })
  const w = world({ Sam: sam })
  const at = (position, last_watched) => ({ content_id: 'tt1', content_type: 'movie', position: position * MIN, duration: 90 * MIN, last_watched, progress_key: 'tt1' })
  w.nuvioData.progress[0] = at(10, AT)
  sam.write = status(500)
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.what, e.to]), [['Stopped · 80 min left', [{ label: 'AIOMetadata · Sam', why: 'refused' }]]])
  w.nuvioData.progress[0] = at(20, NOW + 15 * MIN)
  const calls = sam.calls.length
  await w.pass()
  assert.equal(sam.calls.length, calls + 1, 'tried again')
  assert.equal(w.stored().length, 1)
  sam.write = null
  await w.pass()
  assert.deepEqual(w.stored(), [])
  assert.deepEqual((await w.list()).map((m) => [m.what, m.to, m.refused]), [['Stopped · 70 min left', ['AIOMetadata · Sam'], undefined]])
})

test('a show the server has but lists no episodes for is tried again first, then "couldn’t update"', async () => {
  // Listing none, or failing to list them: the show itself was found.
  for (const broken of [false, true]) {
    for (const kind of ['aiometadata', 'jellyfin']) {
      const sam = server(kind, { tt5: broken ? [1] : [] })
      if (broken) sam.provider.episodesOf = async () => { throw status(500) }
      const w = world({ Sam: sam })
      w.nuvioData.watched.push(seen(1))
      for (let i = 0; i < 3; i++) await w.pass()
      assert.equal(w.setting.lastError, null)
      assert.deepEqual(w.stored(), [])
      await w.pass()
      // A real Jellyfin lists none for files without episode numbers: nothing to say there.
      assert.deepEqual(w.stored().map((e) => [e.what, e.to.map((t) => t.why)]), kind === 'jellyfin' && !broken ? [] : [['S1 E1 finished', ['refused']]], `${kind} ${broken}`)
    }
  }
})

test('a failed title is said on its last try although the show got other activity that moves nothing', async () => {
  const sam = server('aiometadata', { tt5: [1, 3] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(3))
  sam.write = status(500)
  for (let i = 0; i < 3; i++) await w.pass()
  assert.deepEqual(w.stored(), [])
  // An older episode opened again: newer activity on the show, nothing new to bring.
  w.nuvioData.progress.push(stopped(1, 10, NOW + 11 * MIN))
  const calls = sam.calls.length
  await w.pass()
  assert.equal(sam.calls.length, calls + 1)
  assert.deepEqual(w.stored().map((e) => [e.ep, e.to]), [['1:3', [{ label: 'AIOMetadata · Sam', why: 'refused' }]]])
  await w.pass()
  assert.equal(sam.calls.length, calls + 1, 'and not tried again')
})

test('a line about one episode is stored under that episode, and goes when the place has it', async () => {
  // They finished E10 long ago; now E3, which the server lacks (as it does E10).
  const sam = server('aiometadata', { tt5: [1, 2] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(10, ON - 60 * MIN), seen(3))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.ep, e.what]), [['1:3', 'S1 E3 finished']])
  sam.has.tt5 = [1, 2, 3]
  await sam.provider.setPlayedAt('tt5/3', NOW + 20 * MIN)
  w.setting.lastPassAt = new Date(NOW + 30 * MIN) // well past it: nothing is planned
  await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('a line goes once the place has it, also when that place is the only one that sends', async () => {
  const sam = server('aiometadata', {})
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.equal(w.stored().length, 1)
  const nuvio = (await kis.describe(w.prisma, w.deps, 'acc', 'u1')).places.find((p) => p.kind === 'nuvio').side
  w.setting.members = JSON.stringify([{ side: nuvio, mode: 'receive' }, { side: 'Sam|jellyfin', mode: 'both' }])
  assert.deepEqual((await kis.describe(w.prisma, w.deps, 'acc', 'u1')).places.map((p) => p.mode).sort(), ['both', 'receive'])
  sam.has.tt1 = true
  await sam.provider.setPlayedAt('tt1', NOW + 2 * MIN)
  w.setting.lastPassAt = new Date(NOW + 30 * MIN) // nothing to bring to Nuvio either
  await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('switched off and on while a pass runs: nothing of that pass is kept', async () => {
  const sam = server('aiometadata', {})
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.equal(w.stored().length, 1)
  // Switched off and on in the middle of the next pass, which finds something new missing.
  w.nuvioData.watched.push(film('tt2', 'Other', NOW + 2 * MIN))
  const find = sam.provider.findItem
  sam.provider.findItem = async (...a) => { Object.assign(w.setting, { missed: null, enabledAt: new Date(NOW + 3 * MIN) }); return find(...a) }
  await w.pass()
  assert.deepEqual(w.stored(), [])
  // The pass after lists what is still so, from the new start on.
  sam.provider.findItem = find
  w.nuvioData.watched.push(film('tt3', 'Third', NOW + 6 * MIN))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.title), ['Third'])
})

test('a real Jellyfin that has the show but lists no episodes for it stays quiet, and the clock moves', async () => {
  const lee = server('jellyfin', { tt5: [] })
  const w = world({ Lee: lee })
  w.nuvioData.watched.push(seen(1))
  await w.pass()
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW)
  assert.equal(w.setting.missed, null)
  assert.deepEqual(await w.list(), [])
  // The one-time copy counts it as it always did.
  const r = await ADAPTERS.jellyfin.write(lee.provider, { state: new Map() }, [{ key: 'tt5', id: 'tt5', type: 'series', changes: { addEpisodes: [{ season: 1, episode: 1, at: AT }] } }], { now: NOW })
  assert.deepEqual([r.failed, r.written], [[], 1])
})

test('the writer says a server was unreachable, and that a film only added to the library is skipped', async () => {
  const s = server('aiometadata', { tt1: true })
  const w = (changes) => ADAPTERS.jellyfin.write(s.provider, { state: new Map() }, [{ key: 'tt1', id: 'tt1', type: 'movie', changes }], { now: NOW })
  assert.deepEqual((await w({ addLibrary: true })).skipped, ['tt1'])
  s.find = Object.assign(new Error('x'), { unreachable: true })
  assert.equal((await w({ markWatched: { at: AT } })).failed[0].unreachable, true)
})

test('a title they then watch on that very place is no longer listed as missed there', async () => {
  const sam = server('aiometadata', { tt5: [1] })
  const w = world({ Sam: sam })
  w.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'both' }])
  w.nuvioData.watched.push(seen(1))
  w.nuvioData.progress.push(stopped(2, 10))
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E2 · 30 min left', [], ['AIOMetadata · Sam']]])
  // The server gets the episode and they carry on there, past where Nuvio is.
  sam.has.tt5 = [1, 2]
  await sam.provider.setPosition('tt5/2', 20 * MIN, null, NOW + 2 * MIN)
  await w.pass()
  assert.deepEqual(w.stored(), [])
  assert.deepEqual((await w.list()).filter((m) => m.missed), [])
  assert.deepEqual((await w.list())[0].to, ['Nuvio · Chris'])
})

test('a real Jellyfin that lacks a title, or its episode, stays quiet; one that refuses a write does not', async () => {
  const lee = server('jellyfin', { tt5: [1] })
  const w = world({ Lee: lee })
  w.nuvioData.watched.push(film('tt1', 'Film'), seen(2))
  await w.pass()
  assert.equal(w.setting.missed, null)
  assert.equal(w.setting.lastError, null)
  assert.deepEqual(await w.list(), [])
  lee.has.tt1 = true
  lee.write = status(500)
  for (let i = 0; i < 5; i++) await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.title, m.refused]), [['Film', ['Jellyfin · Lee']]])
})

test('an episode the server does not have yet is said by name', async () => {
  const w = world({ Sam: server('aiostreams', { tt5: [1, 2] }) })
  w.nuvioData.watched.push(seen(1), seen(2), seen(3))
  await w.pass()
  await w.pass() // 1 and 2 arrived; 3 is what is left
  assert.deepEqual(w.stored().map((e) => [e.ep, e.what]), [['1:3', 'S1 E3 finished']])
  assert.deepEqual(rows(await w.list()), [['S1 E3 finished', [], ['AIOStreams · Sam']]])
})

test('the newest episode is not there but an older one is: a miss from the first pass, never a move', async () => {
  // Watched just now, or too long ago for the second pass to look at again.
  for (const [first, second] of [[AT, AT], [NOW - 40 * MIN, NOW - 30 * MIN]]) {
    const sam = server('aiometadata', { tt5: [1] })
    const w = world({ Sam: sam })
    w.nuvioData.watched.push(seen(1, first))
    w.nuvioData.progress.push(stopped(2, 10, second))
    for (let i = 0; i < 2; i++) {
      await w.pass()
      assert.deepEqual(sam.calls, ['tt5/1'])
      assert.deepEqual(rows(await w.list()), [['S1 E2 · 30 min left', [], ['AIOMetadata · Sam']]])
      assert.equal(w.moves.length, 0)
      assert.equal(w.setting.lastError, null)
    }
    assert.equal(w.saves.length, 1)
  }
})

test('the same on a real Jellyfin is a plain move, as it always was', async () => {
  const w = world({ Lee: server('jellyfin', { tt5: [1] }) })
  w.nuvioData.watched.push(seen(1))
  w.nuvioData.progress.push(stopped(2, 10))
  for (let i = 0; i < 2; i++) {
    await w.pass()
    assert.deepEqual(rows(await w.list()), [['S1 E2 · 30 min left', ['Jellyfin · Lee'], undefined]])
    assert.equal(w.setting.missed, null)
    assert.equal(w.setting.lastError, null)
  }
})

test('an older episode refused while the newest is missing is a failure, not a miss', async () => {
  const sam = server('aiometadata', { tt5: [1] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(1), seen(2))
  sam.write = status(503)
  await w.pass()
  assert.equal(w.setting.lastError, null)
  assert.deepEqual(w.stored(), [])
  assert.deepEqual(await w.list(), [])
  for (let i = 0; i < 3; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => e.to), [[{ label: 'AIOMetadata · Sam', why: 'refused' }]])
})

test('episodes that arrive together with a newer one are no longer listed as missed', async () => {
  // The newer one arrives too, or is missing itself.
  for (const [has, left] of [[[1, 2], []], [[1], [['1:2', 'S1 E2 finished']]]]) {
    const sam = server('aiometadata')
    const w = world({ Sam: sam })
    w.nuvioData.watched.push(seen(1))
    await w.pass()
    assert.deepEqual(w.stored().map((e) => e.ep), ['1:1'])
    sam.has.tt5 = has
    w.nuvioData.watched.push(seen(2, NOW))
    await w.pass()
    assert.deepEqual(sam.calls, has.map((e) => `tt5/${e}`))
    assert.deepEqual(w.stored().map((e) => [e.ep, e.what]), left)
  }
})

test('a miss stays on the row of what moved when a place names the title later', async () => {
  const w = world({ Mia: server('aiostreams', { tt5: [1] }), Sam: server('aiometadata') })
  w.setting.members = JSON.stringify(['Mia', 'Sam'].map((n) => ({ side: `${n}|jellyfin`, mode: 'both' })))
  w.nuvioData.progress.push(stopped(1, 10)) // Nuvio's progress has no name
  for (let i = 0; i < 2; i++) {
    await w.pass()
    assert.deepEqual((await w.list()).map((m) => [m.title, m.to, m.missed]), [['tt5', ['AIOStreams · Mia'], ['AIOMetadata · Sam']]])
  }
  // On a row of its own it takes the name once there is one.
  const alone = world({ Sam: server('aiometadata') })
  alone.nuvioData.progress.push(stopped(1, 10))
  await alone.pass()
  assert.equal(alone.stored()[0].title, 'tt5')
  alone.nuvioData.library.push({ content_id: 'tt5', content_type: 'series', name: 'T-Rex', added_at: ON })
  await alone.pass()
  assert.deepEqual(alone.stored().map((e) => e.title), ['T-Rex'])
})

test('old episodes of a Stremio sender the server lacks are no miss once the new one arrived', async () => {
  const videos = [1, 2, 3].map((e) => ({ id: `tt5:1:${e}`, season: 1, episode: e, released: '2026-01-01T00:00:00Z' }))
  const ids = bits.orderVideos(videos)
  const library = [{ _id: 'tt5', type: 'series', name: 'T-Rex', removed: false, temp: false, _mtime: new Date(AT).toISOString(), state: { lastWatched: new Date(AT).toISOString(), watched: bits.writeWatched(new Set(ids), ids) } }]
  const sam = server('aiometadata', { tt5: [3] })
  const w = world({ Tom: library, Sam: sam })
  w.deps.fetch = async () => ({ ok: true, json: async () => ({ meta: { videos } }) })
  await w.pass()
  assert.deepEqual(sam.calls, ['tt5/3'])
  await w.pass()
  assert.equal(w.setting.missed, null)
  assert.equal(w.moves.length, 1, 'and it is not listed as moved a second time')
  assert.equal(w.setting.lastError, null)
})

test('a whole-show mark on a Jellyfin-type server is not listed as moved', async () => {
  const w = world({ Sam: server('aiometadata', { tt5: [1] }) })
  w.nuvioData.watched.push({ content_id: 'tt5', content_type: 'series', title: 'T-Rex', season: null, episode: null, watched_at: AT })
  await w.pass()
  assert.deepEqual(await w.list(), [])
  assert.equal(w.setting.lastError, null)
})

test('a live channel, which such a server has no form for, is not listed as missed', async () => {
  const w = world({ Sam: server('aiometadata') })
  w.nuvioData.watched.push({ content_id: 'tvchan:abc', content_type: 'tv', title: 'News 24', season: null, episode: null, watched_at: AT })
  await w.pass()
  assert.deepEqual(await w.list(), [])
  assert.equal(w.setting.missed, null)
  assert.equal(w.setting.lastError, null)
})

test('putting right what an earlier version left behind never shows, even when it fails', async (t) => {
  // Nuvio received the film from Stremio, which holds it as finished.
  const DONE = AT - 10 * MIN
  const w = world({ Tom: [{ _id: 'tt1', type: 'movie', name: 'Film', _mtime: 'x', state: { flaggedWatched: 1, timesWatched: 1, lastWatched: new Date(DONE).toISOString() } }] })
  w.nuvioData.watched.push(film('tt1', 'Film', DONE))
  w.nuvioData.progress.push({ content_id: 'tt1', content_type: 'movie', position: 10 * MIN, duration: 90 * MIN, last_watched: DONE - MIN, progress_key: 'tt1' })
  w.moves.push({ at: new Date(DONE), title: 'Film', what: 'Watched', fromLabel: 'Stremio', toLabels: JSON.stringify(['Nuvio · Chris']) })
  let quiet = 0
  t.mock.method(ADAPTERS.nuvio, 'write', async (_p, _r, items) => {
    quiet += items.filter((i) => i.quiet).length
    return { undo: {}, written: 0, failed: [{ key: 'tt1', reason: 'x', stage: 'write', status: 500 }], missed: [{ key: 'tt1' }], skipped: [] }
  })
  for (let i = 0; i < 6; i++) await w.pass()
  assert.equal(quiet, 6)
  assert.equal(w.setting.missed, null)
  assert.equal(w.setting.lastError, null)
  assert.equal((await w.list()).length, 1)
})

test('a place that is taken off loses its misses; switching off and on clears them all', async () => {
  const w = world({ Sam: server('aiometadata'), Mia: server('aiostreams') })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.deepEqual(w.stored()[0].to.map((t) => t.label), ['AIOMetadata · Sam', 'AIOStreams · Mia'])
  w.setting.members = JSON.stringify([{ side: 'Mia|jellyfin', mode: 'receive' }])
  await w.pass()
  assert.deepEqual(w.stored()[0].to.map((t) => t.label), ['AIOStreams · Mia'])
  const missed = w.setting.missed
  await kis.save(w.prisma, w.deps, 'acc', 'u1', { nextUp: true })
  assert.equal(w.setting.missed, missed, 'another change keeps them')
  await kis.save(w.prisma, w.deps, 'acc', 'u1', { enabled: false })
  assert.equal(w.setting.missed, null)
  w.setting.missed = missed
  await kis.save(w.prisma, w.deps, 'acc', 'u1', { enabled: true })
  assert.equal(w.setting.missed, null)
})

test('bookkeeping that cannot be saved never fails the pass', async () => {
  const w = world({ Sam: server('aiometadata') })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  w.prisma.watchSyncSetting.update = async () => { throw new Error('locked') }
  const report = {}
  assert.deepEqual(await kis.runPerson(w.prisma, w.deps, w.setting, NOW, report), [])
  assert.deepEqual(report.problems, [])
})

test('at most ten are kept, newest first', async () => {
  const w = world({ Sam: server('aiometadata') })
  for (let i = 1; i <= 12; i++) w.nuvioData.watched.push(film(`tt${i}`, `Film ${i}`, AT + i * 1000))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.title), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => `Film ${i}`))
})

test('the stored list: nothing, or something unreadable, is an empty one', async () => {
  for (const bad of [null, undefined, '', '{', 'null', '{}', '"x"', '[null,{}]', '[{"key":"a","to":[null]}]']) assert.deepEqual(kis.readMissed(bad), [])
  const w = world({ Sam: server('aiometadata') })
  w.setting.missed = '{nope'
  assert.deepEqual(await w.list(), [])
  delete w.setting.missed
  assert.deepEqual(await w.list(), [])
})

test('a miss goes on the newest row of that episode, never on S1 E30 for S1 E3', () => {
  const row = (what, at, title = 'T-Rex') => ({ at: new Date(at), title, what, fromLabel: 'Nuvio', toLabels: '["Stremio"]' })
  const miss = (more = {}) => ({ key: 'tt5', ep: '1:3', title: 'T-Rex', what: 'S1 E3 finished', at: AT, to: [{ label: 'A', why: 'missing' }, { label: 'B', why: 'refused' }], ...more })
  const on = kis.movesWithMissed([row('S1 E3 finished', AT), row('3 episodes · up to S1 E3', AT + MIN), row('S1 E30 finished', AT + 2 * MIN)], [miss()])
  assert.deepEqual(on.map((m) => [m.what, m.missed, m.refused]), [['S1 E30 finished', undefined, undefined], ['3 episodes · up to S1 E3', ['A'], ['B']], ['S1 E3 finished', undefined, undefined]])
  // Another title, or a row from well before: a row of its own.
  assert.equal(kis.movesWithMissed([row('S1 E3 finished', AT, 'Other'), row('S1 E3 finished', AT - 2 * MIN)], [miss()]).length, 3)
  const film = kis.movesWithMissed([row('Watched', AT)], [miss({ ep: '', what: 'Watched' })])
  assert.deepEqual(film[0].missed, ['A'])
})

test('a film that was missed leaves the rows of a show with the same name alone', () => {
  const rowsIn = [{ at: new Date(NOW), title: 'Fargo', what: 'S1 E1 finished', fromLabel: 'Nuvio · Chris', toLabels: '["AIOMetadata · Sam"]' }]
  const entry = { key: 'tt9', ep: '', title: 'Fargo', what: 'Watched', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] }
  assert.deepEqual(kis.movesWithMissed(rowsIn, [entry]).map((m) => [m.what, m.to, m.missed]), [
    ['S1 E1 finished', ['AIOMetadata · Sam'], undefined],
    ['Watched', [], ['AIOMetadata · Sam']],
  ])
  // On a film's own row it still goes.
  const film2 = [{ at: new Date(NOW), title: 'Fargo', what: 'Watched', fromLabel: 'Nuvio · Chris', toLabels: '["Stremio · Tom"]' }]
  assert.deepEqual(kis.movesWithMissed(film2, [entry]).map((m) => [m.what, m.to, m.missed]), [['Watched', ['Stremio · Tom'], ['AIOMetadata · Sam']]])
})

test('a line never goes on a row that reached the place it names', () => {
  const row = (what, to) => ({ at: new Date(AT), title: 'T-Rex', what, fromLabel: 'Nuvio', toLabels: JSON.stringify(to) })
  const miss = (ep, what, why = 'missing') => ({ key: 'tt5', ep, title: 'T-Rex', what, at: AT, to: [{ label: 'A', why }] })
  const at = new Date(AT)
  // It reached B and not A: one row.
  assert.deepEqual(kis.movesWithMissed([row('S1 E4 · 20 min left', ['B'])], [miss('1:4', 'S1 E4 · 20 min left')]),
    [{ at, title: 'T-Rex', what: 'S1 E4 · 20 min left', from: 'Nuvio', to: ['B'], missed: ['A'] }])
  // A row that reached A is about something else of that name: both stay as they are.
  for (const why of ['missing', 'refused']) {
    assert.deepEqual(kis.movesWithMissed([row('S1 E3 finished', ['A', 'B'])], [miss('1:3', 'S1 E3 finished', why)]), [
      { at, title: 'T-Rex', what: 'S1 E3 finished', from: '', to: [], [why === 'refused' ? 'refused' : 'missed']: ['A'] },
      { at, title: 'T-Rex', what: 'S1 E3 finished', from: 'Nuvio', to: ['A', 'B'] },
    ])
  }
})

test('two titles of one name: the one that arrived is never said to be missing', async () => {
  const sam = server('aiometadata', { tt1: true })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt2', 'Dune'))
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.to, m.missed]), [[[], ['AIOMetadata · Sam']]])
  // The other film of that name, which the server has.
  w.nuvioData.watched.push(film('tt1', 'Dune', NOW + 2 * MIN))
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.title, m.to, m.missed]), [['Dune', ['AIOMetadata · Sam'], undefined], ['Dune', [], ['AIOMetadata · Sam']]])
  // Both go by an IMDb id: two films, however alike their names. The line stays.
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.key, e.to.map((t) => t.label)]), [['tt2', ['AIOMetadata · Sam']]])
})

test('Keep my apps in step: the row’s newest thing can be a miss, which goes first at equal times', async () => {
  inStep.forgetForTests()
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, members: '[]', missed: JSON.stringify([{ key: 'tt1', ep: '', title: 'Film', what: 'Watched', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] }]) }
  let taken = null
  const lastWith = async (rows) => {
    const prisma = {
      user: { findMany: async () => [
        { id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: 'jellyfin' },
      ] },
      userProviderCredential: { findMany: async () => [{ id: 'c1', userId: 'u1', providerType: 'stremio', stremioAuthKey: 'k' }] },
      watchSyncSetting: { findMany: async () => [setting] },
      watchSyncMove: { findMany: async ({ take }) => { taken = take; return rows } },
    }
    return (await inStep.state(prisma, { decrypt: (t) => t }, 'acc', { fresh: true })).rows[0].last
  }
  const other = (at) => ({ at: new Date(at), title: 'Other', what: 'Watched', fromLabel: 'Nuvio', toLabels: '["Stremio"]' })
  assert.deepEqual(await lastWith([other(AT)]), { at: new Date(AT), title: 'Film', what: 'Watched', from: '', to: [], missed: ['AIOMetadata · Sam'] })
  assert.equal(taken, 10)
  assert.equal((await lastWith([other(AT + 1)])).title, 'Other')
  setting.missed = null
  assert.equal(await lastWith([]), null)
})

test('the same episode missed again once another place is back is one line, not two', async () => {
  const mia = server('aiostreams', { tt5: [1, 2] })
  await mia.provider.setPosition('tt5/2', 10 * MIN, null, NOW - 5 * 60 * MIN)
  const w = world({ Sam: server('aiometadata', { tt5: [3] }), Mia: mia })
  w.setting.members = JSON.stringify(['Sam', 'Mia'].map((n) => ({ side: `${n}|jellyfin`, mode: 'both' })))
  w.nuvioData.watched.push(seen(1))
  const { watchState } = mia.provider
  mia.provider.watchState = async () => { throw status(503) }
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E1 finished', [], ['AIOMetadata · Sam']]])
  // Mia is further on, in E2: the show's newest episode is now another one.
  mia.provider.watchState = watchState
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E1 finished', ['AIOStreams · Mia'], ['AIOMetadata · Sam']]])
  assert.equal(w.stored().length, 1)
})

test('a row has the show’s name when any place knows it, not its id', async () => {
  // Nuvio's resume point has no name; only the receiving place does.
  const knows = async (kind, has) => {
    const s = server(kind, { tt5: has })
    await s.provider.setPlayedAt('tt5/1', ON - MIN)
    return s
  }
  const w = world({ Sam: server('aiometadata', { tt5: [1] }), Mia: await knows('jellyfin', [1, 2]) })
  w.nuvioData.progress.push(stopped(2, 10))
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.title, m.to, m.missed]), [['T-Rex', ['Jellyfin · Mia'], ['AIOMetadata · Sam']]])
  const alone = world({ Sam: await knows('aiometadata', [1]) })
  alone.nuvioData.progress.push(stopped(2, 10))
  await alone.pass()
  assert.deepEqual((await alone.list()).map((m) => [m.title, m.to, m.missed]), [['T-Rex', [], ['AIOMetadata · Sam']]])
})

test('a line goes once that place has the episode finished or the film watched, not for anything else played there', async () => {
  const position = (id, at) => (p) => p.setPosition(id, 10 * MIN, null, at)
  const played = (id, at) => (p) => p.setPlayedAt(id, at)
  const cases = [
    ['1:2', [position('tt5/2', ON), played('tt5/1', NOW)], true, 'E2 is still only partway; they replayed E1'],
    ['1:2', [played('tt5/2', AT - MIN)], false, 'E2 is finished there, by a clock that runs behind'],
    ['1:2', [position('tt5/2', NOW)], false, 'they carried on with E2 there'],
    ['', [(p) => p.setPosition('tt1', 0, null, NOW)], true, 'the film was only opened'],
    ['', [played('tt1', AT - MIN)], false, 'the film is watched there, by a clock that runs behind'],
    ['', [position('tt1', NOW)], false, 'they carried on with the film there'],
  ]
  for (const [ep, there, stays, why] of cases) {
    const sam = server('aiometadata', { tt5: [1, 2], tt1: true })
    const w = world({ Sam: sam })
    w.setting.missed = JSON.stringify([{ key: ep ? 'tt5' : 'tt1', ep, title: 'T-Rex', what: ep ? 'S1 E2 finished' : 'Watched', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'refused' }] }])
    for (const step of there) await step(sam.provider)
    await w.pass()
    assert.equal(w.stored().length, stays ? 1 : 0, why)
  }
})

test('a film that was missed leaves a show of the same name that was marked watched alone', () => {
  const row = (what) => ({ at: new Date(NOW), title: 'Fargo', what, fromLabel: 'Nuvio · Chris', toLabels: '["Stremio · Tom"]' })
  const entry = { key: 'tt9', ep: '', title: 'Fargo', what: 'Watched', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] }
  assert.deepEqual(rows(kis.movesWithMissed([row('Marked watched'), row('Watched')], [entry])).sort(), [
    ['Marked watched', ['Stremio · Tom'], undefined],
    ['Watched', ['Stremio · Tom'], ['AIOMetadata · Sam']],
  ])
})

test('a place set to Left out is no longer said to lack anything, from that moment on', async () => {
  // With only two places nothing runs anymore; with three the others stay listed.
  for (const [others, left] of [[{}, []], [{ Mia: server('aiostreams') }, [['Watched', [], ['AIOStreams · Mia']]]]]) {
    const w = world({ Sam: server('aiometadata'), ...others })
    w.nuvioData.watched.push(film('tt1', 'Film'))
    await w.pass()
    assert.deepEqual(rows(await w.list()), [['Watched', [], ['AIOMetadata · Sam', ...left.flatMap((r) => r[2])]]])
    const members = JSON.parse(w.setting.members).map((m) => (m.side === 'Sam|jellyfin' ? { ...m, mode: 'off' } : m))
    const after = await kis.save(w.prisma, w.deps, 'acc', 'u1', { members })
    assert.deepEqual(rows(after.moves), left)
    await w.pass()
    assert.deepEqual(rows(await w.list()), left)
  }
})

test('setting a place to Left out takes its line away for good, also when it is switched back on', async () => {
  for (const [others, left] of [[{}, []], [{ Mia: server('aiostreams') }, ['AIOStreams · Mia']]]) {
    const w = world({ Sam: server('aiometadata'), ...others })
    w.nuvioData.watched.push(film('tt1', 'Film'))
    await w.pass()
    assert.deepEqual(w.stored()[0].to.map((t) => t.label), ['AIOMetadata · Sam', ...left])
    const both = JSON.parse(w.setting.members)
    await kis.save(w.prisma, w.deps, 'acc', 'u1', { members: both.map((m) => (m.side === 'Sam|jellyfin' ? { ...m, mode: 'off' } : m)) })
    // Not only hidden on the card: the In step page reads the stored list.
    assert.deepEqual(w.stored().flatMap((e) => e.to.map((t) => t.label)), left)
    for (let i = 0; i < 10; i++) await w.pass()
    await kis.save(w.prisma, w.deps, 'acc', 'u1', { members: both })
    await w.pass()
    assert.deepEqual(w.stored().flatMap((e) => e.to.map((t) => t.label)), left)
  }
})

test('an episode missed again after a later one was missed keeps both lines, one each', async () => {
  const w = world({ Sam: server('aiometadata', { tt5: [1] }) })
  w.nuvioData.watched.push(seen(3))
  await w.pass()
  w.nuvioData.progress.push(stopped(4, 10, NOW + MIN))
  await w.pass()
  const both = [['S1 E3 finished', [], ['AIOMetadata · Sam']], ['S1 E4 · 30 min left', [], ['AIOMetadata · Sam']]]
  assert.deepEqual(rows(await w.list()), both.slice().reverse())
  // Half an hour on they finish E3 again.
  for (let i = 0; i < 6; i++) await w.pass()
  w.nuvioData.watched[0] = seen(3, NOW + 30 * MIN)
  await w.pass()
  assert.deepEqual(rows(await w.list()), both)
})

test('a show marked watched that one place took and another did not is one row', () => {
  const row = { at: new Date(NOW), title: 'News 24', what: 'Marked watched', fromLabel: 'Nuvio · Chris', toLabels: '["Stremio · Tom"]' }
  const entry = { key: 'tt9', ep: '', title: 'News 24', what: 'Marked watched', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] }
  assert.deepEqual(rows(kis.movesWithMissed([row], [entry])), [['Marked watched', ['Stremio · Tom'], ['AIOMetadata · Sam']]])
})

test('a line about a place never goes on a row of what came from that place', () => {
  const row = { at: new Date(NOW), title: 'T-Rex', what: 'S1 E2 · 35 min left', fromLabel: 'AIOMetadata · Sam', toLabels: '["Nuvio · Chris"]' }
  const entry = { key: 'tt5', ep: '1:2', title: 'T-Rex', what: 'S1 E2 finished', at: AT, to: [{ label: 'AIOMetadata · Sam', why: 'refused' }] }
  assert.deepEqual(kis.movesWithMissed([row], [entry]).map((m) => [m.what, m.from, m.to, m.refused]), [
    ['S1 E2 · 35 min left', 'AIOMetadata · Sam', ['Nuvio · Chris'], undefined],
    ['S1 E2 finished', '', [], ['AIOMetadata · Sam']],
  ])
})

test('an episode a server holds partway is never "couldn’t find it" when looking it up keeps failing', async () => {
  const sam = server('aiometadata', { tt5: [1] })
  const w = world({ Sam: sam })
  w.nuvioData.progress.push(stopped(1, 10))
  await w.pass()
  w.nuvioData.progress.length = 0
  w.nuvioData.watched.push(seen(1, NOW + MIN))
  sam.find = status(500)
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(w.stored(), [])
    await w.pass()
  }
  assert.equal(w.setting.lastError, null)
  assert.deepEqual(w.stored().map((e) => [e.what, e.to]), [['S1 E1 finished', [{ label: 'AIOMetadata · Sam', why: 'refused' }]]])
})

test('the same for a film it holds partway; one it does not hold is still "couldn’t find it"', async () => {
  for (const [held, why] of [[true, 'refused'], [false, 'missing']]) {
    const sam = server('aiometadata', { tt1: true })
    const w = world({ Sam: sam })
    if (held) {
      w.nuvioData.progress.push({ content_id: 'tt1', content_type: 'movie', position: 10 * MIN, duration: 90 * MIN, last_watched: AT - MIN, progress_key: 'tt1' })
      await w.pass()
      w.nuvioData.progress.length = 0
    }
    w.nuvioData.watched.push(film('tt1', 'Film'))
    sam.find = status(500)
    // Up to the last pass that still looks at it.
    for (let i = held ? 1 : 0; i < 4; i++) await w.pass()
    assert.equal(w.setting.lastError, null)
    assert.deepEqual(w.stored().map((e) => [e.what, e.to]), [['Watched', [{ label: 'AIOMetadata · Sam', why }]]])
  }
})

// ------------------------------------------------------------- Stremio

const show = (id, changes) => ({ key: id, id, type: 'series', name: 'Show', changes })
const add = { addEpisodes: [{ season: 1, episode: 1, at: AT }] }
const resume = { resume: { season: 1, episode: 2, position: 5 * MIN, duration: 40 * MIN, at: AT } }
async function toStremio(id, changes, fetch, raw = new Map()) {
  const puts = []
  const r = await ADAPTERS.stremio.write({ addLibraryItem: async (c) => { puts.push(...c) } }, { raw }, [show(id, changes)], { fetch, now: NOW })
  return { ...r, puts }
}
const noNetwork = async () => { throw new Error('nothing here asks for an episode list') }
/** A show Stremio holds, in their library and never started unless `state` or `extra` say otherwise. */
const held = (id, state = {}, extra = {}) => ({ _id: id, type: 'series', name: 'News 24', removed: false, temp: false, _mtime: new Date(ON - 600 * MIN).toISOString(), state: { lastWatched: new Date(ON - 600 * MIN).toISOString(), timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false, ...state }, ...extra })

test('Stremio has no episode list: a miss, unless a resume point reached it', async () => {
  const cases = [['kitsu:1', null], ['tt404', async () => ({ ok: false, status: 404 })], ['tt200', async () => ({ ok: true, json: async () => ({}) })]]
  for (const [id, fetch] of cases) {
    forgetForTests()
    const none = await toStremio(id, add, fetch)
    assert.deepEqual([none.failed, none.missed, none.skipped, none.written], [[{ key: id, reason: 'Stremio has no episode list for this show' }], [{ key: id }], [], 0])
    const some = await toStremio(id, { ...add, ...resume }, fetch)
    assert.deepEqual([some.failed, some.missed, some.skipped, some.written], [[], [], [], 1])
    assert.equal(some.puts[0].state.timeOffset, 5 * MIN)
  }
})

test('Stremio’s episode list could not be fetched: tried again, resume point or not', async () => {
  for (const fetch of [async () => { throw new Error('timeout') }, async () => ({ ok: false, status: 503 })]) {
    for (const [changes, written] of [[add, 0], [{ ...add, ...resume }, 1]]) {
      forgetForTests()
      const r = await toStremio('tt7', changes, fetch)
      // quiet: with a resume point written there is nothing to say if it never arrives.
      assert.deepEqual(r.failed, [{ key: 'tt7', reason: 'Stremio has no episode list for this show', stage: 'find', unreachable: true, held: false, quiet: written === 1 }])
      assert.deepEqual([r.missed, r.skipped, r.written], [[], [], written])
    }
  }
})

const listOf = (...eps) => async (url = 'tt7') => ({ ok: true, json: async () => ({ meta: { videos: eps.map((e) => ({ id: `${url.match(/tt\d+/)[0]}:1:${e}`, season: 1, episode: e })) } }) })
const ep = (e) => ({ season: 1, episode: e, at: AT })
const out = async () => ({ ok: false, status: 503 })
/** A show in a Stremio library with `eps` watched, of a show with episodes `all`; and what one has watched. */
const marked = (id, eps, all, at = AT) => ({ _id: id, type: 'series', name: 'T-Rex', removed: false, temp: false, _mtime: new Date(at).toISOString(), state: { lastWatched: new Date(at).toISOString(), watched: bits.writeWatched(eps.map((e) => `${id}:1:${e}`), all.map((e) => `${id}:1:${e}`)) } })
const watchedIn = (item, all) => [...bits.readWatched(item?.state.watched, all.map((e) => `${item?._id}:1:${e}`))].map((v) => Number(v.split(':')[2]))

test('Stremio: a finished episode its list does not have is a miss, alone or beside older ones that arrived', async () => {
  forgetForTests()
  const none = await toStremio('tt7', { addEpisodes: [ep(9)] }, listOf(1))
  assert.deepEqual([none.failed, none.missed, none.skipped, none.written], [[], [{ key: 'tt7', season: 1, episode: 9, partly: false }], [], 0])
  const some = await toStremio('tt7', { addEpisodes: [ep(1), ep(9)] }, listOf(1))
  assert.deepEqual([some.failed, some.missed, some.skipped, some.written], [[], [{ key: 'tt7', season: 1, episode: 9, partly: true }], [], 1])
  // A resume point carries the show on whatever the list says, so nothing is missed.
  const on = await toStremio('tt7', { addEpisodes: [ep(9)], ...resume }, listOf(1))
  assert.deepEqual([on.failed, on.missed, on.skipped, on.written], [[], [], [], 1])
  // An old one, with this side already past it: nothing to say.
  const there = new Map([['tt7', { episodes: new Map([['1:12', AT]]) }]])
  const old = await ADAPTERS.stremio.write({ addLibraryItem: async () => {} }, { raw: new Map(), state: there }, [show('tt7', { addEpisodes: [ep(9)] })], { fetch: listOf(1), now: NOW })
  assert.deepEqual([old.failed, old.missed, old.skipped, old.written], [[], [], ['tt7'], 0])
})

test('Stremio: a show with no list that was only added to the library still counts as failed, as before', async () => {
  forgetForTests()
  const r = await toStremio('kitsu:1', { ...add, addLibrary: true }, null)
  assert.deepEqual([r.failed.length, r.written], [1, 1])
})

test('Keep in step into Stremio: a new episode its list lacks is said by name, with or without older ones arriving', async () => {
  for (const eps of [[2], [1, 2]]) {
    const w = world({ Tom: [] })
    w.deps.fetch = async () => ({ ok: true, json: async () => ({ meta: { videos: [{ id: 'tt5:1:1', season: 1, episode: 1 }] } }) })
    w.nuvioData.watched.push(...eps.map((e) => seen(e)))
    for (let i = 0; i < 2; i++) {
      await w.pass()
      assert.deepEqual(rows(await w.list()), [['S1 E2 finished', [], ['Stremio · Tom']]])
      assert.equal(w.setting.lastError, null)
      assert.equal(w.moves.length, 0)
    }
    assert.equal(w.stored().length, 1)
  }
})

test('Keep in step into Stremio: finishing an episode it holds partway, on a show with no list, stays unsaid', async () => {
  const w = world({ Tom: [] })
  w.nuvioData.progress.push({ ...stopped(2, 10), content_id: 'kitsu:9', progress_key: 'kitsu:9_s1e2' })
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E2 · 30 min left', ['Stremio · Tom'], undefined]])
  w.nuvioData.progress.length = 0
  w.nuvioData.watched.push({ ...seen(2, NOW + MIN), content_id: 'kitsu:9' })
  // Stremio holds that episode in Continue Watching: "couldn't find it" there would be untrue.
  for (let i = 0; i < 3; i++) {
    await w.pass()
    assert.deepEqual((await w.list()).filter((m) => m.missed || m.refused), [])
    assert.deepEqual(w.stored(), [])
    assert.equal(w.setting.lastError, null)
  }
  assert.ok(moved(w) > NOW)
})

test('Keep in step into Stremio: finishing an episode its list lacks but it holds partway stays unsaid', async () => {
  const w = world({ Tom: [] })
  w.deps.fetch = async () => ({ ok: true, json: async () => ({ meta: { videos: [1, 2, 3, 4].map((e) => ({ id: `tt5:1:${e}`, season: 1, episode: e })) } }) })
  w.nuvioData.progress.push(stopped(5, 10))
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E5 · 30 min left', ['Stremio · Tom'], undefined]])
  w.nuvioData.progress.length = 0
  w.nuvioData.watched.push(seen(5, NOW + MIN))
  for (let i = 0; i < 3; i++) {
    await w.pass()
    assert.deepEqual(rows(await w.list()), [['S1 E5 · 30 min left', ['Stremio · Tom'], undefined]])
    assert.deepEqual(w.stored(), [])
    assert.equal(w.setting.lastError, null)
  }
  assert.ok(moved(w) > NOW)
})

test('Keep in step into Stremio: an episode list that keeps failing is said on the last pass that tries, by what Cinemeta answered', async () => {
  // The last one answers 200 with a page that is no list at all.
  for (const [code, unreachable] of [[500, false], [400, false], [503, true], [429, true], [200, false]]) {
    const fetch = async () => ({ ok: code === 200, status: code, json: async () => JSON.parse('<html>') })
    forgetForTests()
    assert.deepEqual((await toStremio('tt7', add, fetch)).failed.map((f) => f.unreachable), [unreachable], `${code}`)
    const w = world({ Tom: [] })
    w.deps.fetch = fetch
    w.nuvioData.watched.push(seen(1))
    for (let i = 0; i < 3; i++) {
      await w.pass()
      assert.equal(w.setting.lastError, null)
      assert.equal(moved(w), NOW + i * 4 * MIN)
      assert.deepEqual(await w.list(), [])
    }
    for (let i = 0; i < 3; i++) await w.pass()
    assert.equal(w.setting.lastError, null)
    // An answer that was an error: "couldn’t find it". No answer: "couldn’t update".
    assert.deepEqual((await w.list()).map((m) => [m.what, m.to, m.missed, m.refused]), [['S1 E1 finished', [], ...(unreachable ? [undefined, ['Stremio · Tom']] : [['Stremio · Tom'], undefined])]], `${code}`)
  }
})

test('Keep in step into Stremio: a show it has no list for is listed as missed, a failed fetch is tried again', async () => {
  const w = world({ Tom: [] })
  w.nuvioData.watched.push({ ...seen(1), content_id: 'kitsu:9' })
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.title, m.to, m.missed]), [['T-Rex', [], ['Stremio · Tom']]])
  const down = world({ Tom: [] })
  down.nuvioData.watched.push(seen(1))
  let asked = 0
  down.deps.fetch = async () => { asked++; throw new Error('timeout') }
  for (let i = 0; i < 3; i++) await down.pass()
  assert.equal(down.setting.lastError, null)
  assert.deepEqual(down.stored(), [])
  assert.deepEqual(await down.list(), [])
  // It comes back in time: the episode arrives, and nothing was ever said.
  forgetForTests()
  down.deps.fetch = listOf(1)
  await down.pass()
  assert.ok(asked)
  assert.deepEqual(down.stored(), [])
  assert.deepEqual((await down.list()).map((m) => [m.to, m.missed, m.refused]), [[['Stremio · Tom'], undefined, undefined]])
})

test('Keep in step into Stremio: a show without an episode list whose resume point arrived is no miss later', async () => {
  const w = world({ Tom: [] })
  w.nuvioData.watched.push({ ...seen(1), content_id: 'kitsu:9' })
  w.nuvioData.progress.push({ ...stopped(2, 10), content_id: 'kitsu:9' })
  for (let i = 0; i < 2; i++) {
    await w.pass()
    assert.deepEqual(rows(await w.list()), [['S1 E2 · 30 min left', ['Stremio · Tom'], undefined]])
    assert.equal(w.setting.missed, null)
    assert.equal(w.setting.lastError, null)
  }
})

test('an episode list that could not be fetched is asked for again within a pass’s time when an episode is waited for, a missing one is not', async (t) => {
  forgetForTests()
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  let asked = 0
  const down = async () => { asked++; return { ok: false, status: 502 } }
  const none = async () => { asked++; return { ok: false, status: 404 } }
  const waited = ['tt1:1:1']
  assert.equal(await showVideos('tt1', down, waited), null)
  assert.equal(await showVideos('tt1', down, waited), null)
  assert.equal(asked, 1)
  now += 61 * 1000
  // A library only being read waits a few minutes, as for a show that isn't there.
  assert.equal(await showVideos('tt1', down), null)
  assert.equal(await showVideos('tt1', down, [null, undefined]), null)
  assert.equal(asked, 1)
  assert.equal(await showVideos('tt1', none, waited), null)
  assert.equal(asked, 2)
  now += 5 * MIN
  assert.equal(await showVideos('tt1', none, waited), null)
  assert.equal(asked, 2)
  asked = 0
  assert.equal(await showVideos('tt2', down), null)
  now += 9 * MIN
  assert.equal(await showVideos('tt2', down), null)
  assert.equal(asked, 1)
  now += 2 * MIN
  assert.equal(await showVideos('tt2', down), null)
  assert.equal(asked, 2)
})

test('an episode list that lacks a wanted episode is asked for again, at most once a minute', async (t) => {
  forgetForTests()
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  let asked = 0
  const counted = (fetch) => async () => { asked++; return fetch() }
  const one = ['tt7:1:1']
  const both = ['tt7:1:1', 'tt7:1:2']
  assert.deepEqual(await showVideos('tt7', counted(listOf(1))), one)
  assert.deepEqual(await showVideos('tt7', counted(listOf(1, 2)), ['tt7:1:2']), one)
  assert.equal(asked, 1, 'not within the minute')
  now += 61 * 1000
  assert.deepEqual(await showVideos('tt7', counted(listOf(1, 2)), ['tt7:1:1', undefined]), one)
  assert.equal(asked, 1, 'nothing wanted is lacking')
  // Not answered: the list it had still stands.
  for (const fetch of [async () => { throw new Error('timeout') }, async () => ({ ok: false, status: 503 }), async () => ({ ok: true, json: async () => ({}) })]) {
    const before = asked
    assert.deepEqual(await showVideos('tt7', counted(fetch), ['tt7:1:2']), one)
    assert.equal(asked, before + 1)
    now += 11 * MIN
  }
  assert.deepEqual(await showVideos('tt7', counted(listOf(1, 2)), ['tt7:1:2']), both)
  assert.equal(asked, 5)
})

test('Stremio: an episode that came out after its list was fetched arrives, and its own watched marks stay', async (t) => {
  let now = NOW - 20 * MIN
  t.mock.method(Date, 'now', () => now)
  const stale = async () => {
    forgetForTests()
    now = NOW - 20 * MIN
    await showVideos('tt7', listOf(1, 8))
    now = NOW
  }
  const all = ['tt7:1:1', 'tt7:1:8', 'tt7:1:9']
  await stale()
  const fresh = await toStremio('tt7', { addEpisodes: [ep(9)] }, listOf(1, 8, 9))
  assert.deepEqual([fresh.failed, fresh.missed, fresh.written], [[], [], 1])
  assert.deepEqual([...bits.readWatched(fresh.puts[0].state.watched, all)], ['tt7:1:9'])
  // They watched 1 and 9 in Stremio. Only 8 is added, which the old list has.
  await stale()
  const raw = new Map([['tt7', { _id: 'tt7', type: 'series', name: 'Show', state: { watched: bits.writeWatched(new Set(['tt7:1:1', 'tt7:1:9']), all) } }]])
  const puts = []
  await ADAPTERS.stremio.write({ addLibraryItem: async (c) => { puts.push(...c) } }, { raw }, [show('tt7', { addEpisodes: [ep(8)] })], { fetch: listOf(1, 8, 9), now: NOW })
  assert.deepEqual([...bits.readWatched(puts[0].state.watched, all)], all)
})

test('Stremio: an episode its old list lacks is tried again while Cinemeta is out, a miss once it answers', async (t) => {
  let now
  t.mock.method(Date, 'now', () => now)
  const none = async () => ({ ok: false, status: 404 })
  for (const [answer, reason] of [[out, 'outage'], [async () => { throw new Error('timeout') }, 'timeout'], [none, 'no such show']]) {
    forgetForTests()
    now = NOW - 20 * MIN
    await showVideos('tt7', listOf(1))
    now = NOW
    assert.deepEqual(await showVideos('tt7', answer, ['tt7:1:9']), ['tt7:1:1'])
    const first = await toStremio('tt7', { addEpisodes: [ep(9)] }, null)
    assert.deepEqual([first.failed.map((f) => [f.stage, f.unreachable, f.quiet]), first.missed.length], answer === none ? [[], 1] : [[['find', true, false]], 0], reason)
    now += 61 * 1000
    const later = await toStremio('tt7', { addEpisodes: [ep(9)] }, listOf(1))
    assert.deepEqual([later.failed, later.missed.length], [[], 1], reason)
  }
})

test('Keep in step into Stremio: a new episode waits out a short Cinemeta outage, and an older one goes at once', async (t) => {
  let now = NOW - 20 * MIN
  t.mock.method(Date, 'now', () => now)
  const tom = []
  const w = world({ Tom: tom })
  const pass = async () => { await w.pass(); now += 4 * MIN }
  await showVideos('tt5', listOf(1, 2))
  now = NOW
  w.deps.fetch = out
  w.nuvioData.watched.push(seen(2), seen(3))
  for (let i = 0; i < 3; i++) {
    await pass()
    assert.equal(w.setting.lastError, null)
    assert.equal(moved(w), NOW + i * 4 * MIN)
    assert.deepEqual(await w.list(), [])
    assert.deepEqual(watchedIn(tom[0], [1, 2, 3]), [2])
  }
  w.deps.fetch = listOf(1, 2, 3)
  await pass()
  assert.equal(w.setting.lastError, null)
  assert.deepEqual(watchedIn(tom[0], [1, 2, 3]), [2, 3])
  assert.deepEqual((await w.list()).map((m) => [m.to, m.missed, m.refused]), [[['Stremio · Tom'], undefined, undefined]])
  assert.deepEqual(w.stored(), [])
})

test('Keep in step into Stremio: an episode list that never comes never holds the clock, and is "couldn’t update" in the end', async (t) => {
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  const w = world({ Tom: [] })
  const pass = async () => { await w.pass(); now += 4 * MIN }
  let asked = 0
  w.deps.fetch = async () => { asked++; throw new Error('timed out') }
  w.nuvioData.watched.push(seen(1))
  for (let i = 0; i < 3; i++) {
    await pass()
    assert.equal(w.setting.lastError, null)
    assert.equal(moved(w), NOW + i * 4 * MIN)
    assert.deepEqual(w.stored(), [])
  }
  await pass()
  assert.equal(asked, 4, 'asked again by every pass that tries')
  assert.deepEqual(w.stored().map((e) => [e.what, e.to]), [['S1 E1 finished', [{ label: 'Stremio · Tom', why: 'refused' }]]])
  // From then on it is left alone: nothing asked, nothing written, one line.
  for (let i = 0; i < 20; i++) await pass()
  assert.equal(asked, 4)
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW + 23 * 4 * MIN)
  assert.equal(w.stored().length, 1)
  assert.equal(w.moves.length, 0)
})

test('Keep in step into Stremio: their own watched marks stay untouched through a Cinemeta outage, short or long', async (t) => {
  for (const long of [false, true]) {
    forgetForTests()
    let now = NOW - 20 * MIN
    const clock = t.mock.method(Date, 'now', () => now)
    const tom = [marked('tt5', [1, 9], [1, 8, 9])]
    const w = world({ Tom: tom })
    const pass = async () => { await w.pass(); now += 4 * MIN }
    await showVideos('tt5', listOf(1, 8)) // from before E9, which their marks hang on
    now = NOW
    w.deps.fetch = out
    w.nuvioData.watched.push(seen(8))
    for (let i = 0; i < (long ? 8 : 3); i++) {
      await pass()
      assert.deepEqual(watchedIn(tom[0], [1, 8, 9]), [1, 9])
      assert.equal(w.setting.lastError, null)
      assert.equal(moved(w), NOW + i * 4 * MIN)
    }
    w.deps.fetch = listOf(1, 8, 9)
    await pass()
    // Back in time, E8 is marked. Too late, it is left: what they had is whole either way.
    assert.deepEqual(watchedIn(tom[0], [1, 8, 9]), long ? [1, 9] : [1, 8, 9])
    assert.equal(w.setting.lastError, null)
    clock.mock.restore()
  }
})

test('Stremio: a watched field with nothing marked in it is written to like any other', async () => {
  // What Stremio leaves on a show nothing was marked on: no episode of the list is named in it.
  const empty = (anchor, bytes) => `${anchor}:1:${require('zlib').deflateSync(Buffer.alloc(bytes)).toString('base64')}`
  assert.equal(empty('undefined', 0), 'undefined:1:eJwDAAAAAAE=')
  for (const watched of [empty('undefined', 0), empty('tt7:0:1', 1)]) {
    forgetForTests()
    const base = marked('tt7', [1], [1, 2])
    const item = { ...base, state: { ...base.state, watched } }
    const r = await toStremio('tt7', { addEpisodes: [ep(1), ep(2)] }, listOf(1, 2), new Map([['tt7', item]]))
    assert.deepEqual([r.failed, r.missed, r.skipped, r.written], [[], [], [], 1])
    assert.deepEqual(watchedIn(r.puts[0], [1, 2]), [1, 2])
  }
})

test('Stremio: watched marks that cannot be read off its list are left as they are', async () => {
  forgetForTests()
  const all = [1, 8, 9]
  const raw = new Map([['tt7', marked('tt7', [1, 9], all)]])
  const plain = await toStremio('tt7', { addEpisodes: [ep(8)] }, listOf(1, 8), raw)
  assert.deepEqual([plain.failed, plain.missed, plain.skipped, plain.written], [
    [{ key: 'tt7', reason: 'Stremio’s watched marks for this show could not be read' }], [{ key: 'tt7', refused: true }], [], 0,
  ])
  // A resume point goes in beside them.
  const on = await toStremio('tt7', { addEpisodes: [ep(8)], ...resume }, listOf(1, 8), raw)
  assert.deepEqual([on.failed, on.missed, on.skipped, on.written], [[], [], [], 1])
  assert.equal(on.puts[0].state.timeOffset, 5 * MIN)
  assert.deepEqual(watchedIn(on.puts[0], all), [1, 9])

  // Through a pass: said at once, and it holds nothing up.
  const tom = [marked('tt5', [1, 9], all)]
  const w = world({ Tom: tom })
  w.deps.fetch = listOf(1, 8)
  w.nuvioData.watched.push(seen(8))
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.what, m.to, m.missed, m.refused]), [['S1 E8 finished', [], undefined, ['Stremio · Tom']]])
  assert.equal(w.setting.lastError, null)
  assert.equal(moved(w), NOW)
  assert.deepEqual(watchedIn(tom[0], all), [1, 9])
})

test('Keep in step into Stremio: nothing is said about a list that never came when the show was carried on there', async () => {
  const tom = []
  const w = world({ Tom: tom })
  w.deps.fetch = async () => ({ ok: false, status: 500 })
  w.nuvioData.watched.push(seen(1))
  w.nuvioData.progress.push(stopped(2, 10))
  for (let i = 0; i < 7; i++) {
    await w.pass()
    assert.equal(w.setting.lastError, null)
    assert.equal(tom[0].state.video_id, 'tt5:1:2')
    assert.equal(moved(w), NOW + i * 4 * MIN)
    assert.deepEqual(w.stored(), [])
  }
})

test('Keep in step from Stremio: a new episode finished there goes on although its list is from before it', async (t) => {
  let now
  t.mock.method(Date, 'now', () => now)
  // Watched since the list was fetched, with Cinemeta answering or out at
  // first; or before Keep in step was switched on, which is no reason to ask again.
  for (const [at, first, asks, arrived] of [[AT, null, 1, [8, 9]], [AT, out, 2, [8, 9]], [NOW - 90 * MIN, null, 0, []]]) {
    now = NOW - 20 * MIN
    const w = world({ Tom: [marked('tt5', [8, 9], [1, 8, 9], at)] })
    await showVideos('tt5', listOf(1, 8))
    now = NOW
    let asked = 0
    w.deps.fetch = async (url) => (++asked === 1 && first ? first() : listOf(1, 8, 9)(url))
    for (let i = 0; i < 2; i++) { await w.pass(); now += 4 * MIN }
    assert.deepEqual(w.nuvioData.watched.map((x) => x.episode), arrived)
    assert.equal(asked, asks)
  }
})

test('Keep in step from Stremio: a show whose list could not be fetched is asked for again by the next pass that looks at it', async (t) => {
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  // One finished just now, one from well before the look-back.
  const w = world({ Tom: [marked('tt5', [1], [1]), marked('tt6', [1], [1], NOW - 40 * MIN)] })
  const asked = {}
  w.deps.fetch = async (url) => {
    const id = url.match(/tt\d+/)[0]
    asked[id] = (asked[id] || 0) + 1
    return asked[id] === 1 ? out() : listOf(1)(url)
  }
  await w.pass()
  now += 4 * MIN
  assert.deepEqual(w.nuvioData.watched, [])
  await w.pass()
  assert.deepEqual(asked, { tt5: 2, tt6: 1 })
  assert.deepEqual(w.nuvioData.watched.map((x) => [x.content_id, x.episode]), [['tt5', 1]])
})

test('Keep in step from Stremio: a list that still lacks the new episode when asked again is asked for by the next pass too', async (t) => {
  // "No such show", no episodes, or the old list once more: Cinemeta is a few minutes behind.
  for (const late of [async () => ({ ok: false, status: 404 }), async () => ({ ok: true, json: async () => ({ meta: { videos: [] } }) }), (url) => listOf(1, 2)(url)]) {
    forgetForTests()
    let now = NOW - 5 * 60 * MIN
    const clock = t.mock.method(Date, 'now', () => now)
    const w = world({ Tom: [marked('tt5', [1, 2, 3], [1, 2, 3])] })
    await showVideos('tt5', listOf(1, 2)) // hours old, from before E3
    now = NOW
    let asked = 0
    w.deps.fetch = async (url) => (++asked === 1 ? late(url) : listOf(1, 2, 3)(url))
    await w.pass()
    now += 4 * MIN
    assert.ok(!w.nuvioData.watched.some((x) => x.episode === 3))
    await w.pass()
    assert.equal(asked, 2)
    assert.ok(w.nuvioData.watched.some((x) => x.episode === 3), 'E3 reached Nuvio')
    clock.mock.restore()
  }
})

test('Keep in step from Stremio: an id without seasons (kitsu:9:4) is read as that episode, not as a season', async () => {
  const anime = { _id: 'kitsu:9', type: 'series', name: 'Anime', removed: false, temp: false, _mtime: new Date(AT).toISOString(), state: { lastWatched: new Date(AT).toISOString(), video_id: 'kitsu:9:4', timeOffset: 10 * MIN, duration: 24 * MIN, watched: null } }
  const sam = server('aiometadata', { 'kitsu:9': [1, 2, 3, 4] })
  const w = world({ Tom: [anime], Sam: sam })
  await w.pass()
  assert.deepEqual(w.nuvioData.progress.map((x) => [x.content_id, x.season, x.episode]), [['kitsu:9', 1, 4]])
  assert.deepEqual(sam.calls, ['kitsu:9/4'])
  assert.deepEqual(w.stored(), [])
  // With a season in it, as before.
  const read = async (video_id) => (await ADAPTERS.stremio.read({ getLibrary: async () => [{ ...anime, _id: video_id.startsWith('tt') ? 'tt5' : 'tmdb:7', state: { ...anime.state, video_id } }] }, null, {})).state.values().next().value.resume
  assert.deepEqual([(await read('tt5:2:6')).season, (await read('tt5:2:6')).episode], [2, 6])
  assert.deepEqual([(await read('tmdb:7:3:5')).season, (await read('tmdb:7:3:5')).episode], [3, 5])
  // An IMDb show always names a season: one that doesn't is not read, as before.
  assert.equal((await read('tt5:4')) ?? null, null)
})

test('Keep in step into Stremio: a show with no episode list that Stremio holds is "couldn’t update", not "couldn’t find it"', async () => {
  // In their library, stopped at an earlier episode long ago.
  const anime = { _id: 'kitsu:9', type: 'series', name: 'T-Rex', removed: false, temp: false, _mtime: new Date(ON - 600 * MIN).toISOString(), state: { lastWatched: new Date(ON - 600 * MIN).toISOString(), video_id: 'kitsu:9:3', timeOffset: 5 * MIN, duration: 24 * MIN, watched: null } }
  const w = world({ Tom: [anime] })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.nuvioData.watched.push({ ...seen(4), content_id: 'kitsu:9' })
  await w.pass()
  assert.deepEqual((await w.list()).map((m) => [m.what, m.to, m.missed, m.refused]), [['S1 E4 finished', [], undefined, ['Stremio · Tom']]])
})

test('a line about a failure is about what the item brings: an older episode finished only now', async () => {
  // They finished E10 long ago, on both; now E3, which the server fails to take.
  const sam = server('aiometadata', { tt5: [1, 2, 3, 10] })
  await sam.provider.setPlayedAt('tt5/10', ON - 60 * MIN)
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(10, ON - 60 * MIN), seen(3))
  sam.write = status(500)
  for (let i = 0; i < 3; i++) await w.pass()
  assert.deepEqual(w.stored(), [])
  const line = [['1:3', 'S1 E3 finished', [{ label: 'AIOMetadata · Sam', why: 'refused' }]]]
  for (let i = 0; i < 3; i++) {
    await w.pass()
    assert.deepEqual(w.stored().map((e) => [e.ep, e.what, e.to]), line, 'said, and not taken back: E3 never arrived')
  }
  assert.deepEqual(rows(await w.list()), [['S1 E3 finished', [], undefined]])
  // It goes when the server has that episode.
  sam.write = null
  await sam.provider.setPlayedAt('tt5/3', NOW + 22 * MIN)
  await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('a title the server lacks is listed under the episode finished now, not one from long ago', async () => {
  const sam = server('aiometadata', {})
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(10, ON - 60 * MIN), seen(3))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.ep, e.what, e.to.map((t) => t.why)]), [['1:3', 'S1 E3 finished', ['missing']]])
  sam.has.tt5 = [3]
  await sam.provider.setPlayedAt('tt5/3', NOW + 20 * MIN)
  w.setting.lastPassAt = new Date(NOW + 30 * MIN)
  await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('a lookup that fails for a show the place holds is "couldn’t update", whatever episode it is at', async () => {
  // The server has E3 finished; they now finish E1 elsewhere and the lookup answers 500.
  const sam = server('aiometadata', { tt5: [1, 2, 3] })
  await sam.provider.setPlayedAt('tt5/3', ON - 60 * MIN)
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(3, ON - 60 * MIN), seen(1))
  sam.find = status(500)
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.ep, e.what, e.to]), [['1:1', 'S1 E1 finished', [{ label: 'AIOMetadata · Sam', why: 'refused' }]]])
})

test('Keep in step into Stremio: a show it holds is "couldn’t update" when Cinemeta answers an error for its list', async () => {
  const held = (extra) => ({ _id: 'tt5', type: 'series', name: 'T-Rex', removed: false, temp: false, _mtime: new Date(ON - 600 * MIN).toISOString(), state: { lastWatched: new Date(ON - 600 * MIN).toISOString(), video_id: '', timeOffset: 0, duration: 0, watched: null }, ...extra })
  // In the library; taken off it (its item is kept); not there at all.
  for (const [library, said] of [[[held()], 'refused'], [[held({ removed: true })], 'refused'], [[], 'missed']]) {
    for (const answer of [async () => ({ ok: false, status: 500 }), async () => ({ ok: true, json: async () => JSON.parse('<html>') })]) {
      const w = world({ Tom: library.map((i) => ({ ...i, state: { ...i.state } })) })
      w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
      w.deps.fetch = answer
      w.nuvioData.watched.push(seen(3))
      for (let i = 0; i < 5; i++) await w.pass()
      const [row] = await w.list()
      assert.deepEqual([row.what, row.to, row[said]], ['S1 E3 finished', [], ['Stremio · Tom']], said)
      assert.equal(row[said === 'missed' ? 'refused' : 'missed'], undefined)
    }
  }
})

test('Stremio: a resume point keeps the form of the item’s own episode id (kitsu:9:4, not kitsu:9:1:4)', async () => {
  const item = (id, video_id) => new Map([[id, { _id: id, type: 'series', name: 'Show', removed: false, temp: false, _mtime: new Date(ON).toISOString(), state: { lastWatched: new Date(ON).toISOString(), video_id, timeOffset: 10 * MIN, duration: 24 * MIN, watched: null } }]])
  const to = async (id, video_id, season = 1) => {
    forgetForTests()
    const r = await toStremio(id, { resume: { season, episode: 5, position: 5 * MIN, duration: 24 * MIN, at: AT } }, async () => ({ ok: false, status: 404 }), video_id == null ? new Map() : item(id, video_id))
    return r.puts[0].state.video_id
  }
  assert.equal(await to('kitsu:9', 'kitsu:9:4'), 'kitsu:9:5')
  assert.equal(await to('mal:77', 'mal:77:4'), 'mal:77:5')
  // One that names a season keeps it; so does a season other than the first, and an IMDb show.
  assert.equal(await to('tmdb:7', 'tmdb:7:1:4'), 'tmdb:7:1:5')
  assert.equal(await to('kitsu:9', 'kitsu:9:4', 2), 'kitsu:9:2:5')
  assert.equal(await to('tt5', 'tt5:1:4'), 'tt5:1:5')
  // One that names a season itself keeps that too, whatever kind of id it is under.
  assert.equal(await to('kitsu:9', 'kitsu:9:1:4'), 'kitsu:9:1:5')
  // Episodes that go by another id for the show keep that id (AIOMetadata: a MyAnimeList show at Kitsu episode ids).
  assert.equal(await to('mal:77', 'kitsu:9:4'), 'kitsu:9:5')
  assert.equal(await to('anilist:77', 'kitsu:9:4'), 'kitsu:9:5')
  assert.equal(await to('anidb:77', 'kitsu:9:4'), 'kitsu:9:5')
  assert.equal(await to('kitsu:9', 'mal:77:4'), 'mal:77:5')
  // Not in another season, and not under an id that names its seasons: as before.
  assert.equal(await to('mal:77', 'kitsu:9:4', 2), 'mal:77:2:5')
  assert.equal(await to('tmdb:7', 'kitsu:9:4'), 'tmdb:7:1:5')
  assert.equal(await to('tt5', 'kitsu:9:4'), 'tt5:1:5')
  assert.equal(await to('mal:77', 'tt9:1:4'), 'mal:77:1:5')
})

test('Stremio: a show with no episode id of its own yet gets the form its kind of id has there', async () => {
  const never = (id) => new Map([[id, held(id)]])
  const to = async (id, season = 1, raw = new Map()) => {
    forgetForTests()
    const r = await toStremio(id, { resume: { season, episode: 5, position: 5 * MIN, duration: 24 * MIN, at: AT } }, async () => ({ ok: false, status: 404 }), raw)
    return [r.written, r.puts[0].state.video_id, r.puts[0].state.season, r.puts[0].state.episode]
  }
  // Kitsu gives a show one season, and its episodes are kitsu:<show>:<episode> in Stremio.
  assert.deepEqual(await to('kitsu:9'), [1, 'kitsu:9:5', 1, 5], 'new to Stremio')
  assert.deepEqual(await to('kitsu:9', 1, never('kitsu:9')), [1, 'kitsu:9:5', 1, 5], 'in their library, never started')
  // A season other than the first has no such form.
  assert.deepEqual(await to('kitsu:9', 2), [1, 'kitsu:9:2:5', 2, 5])
  // Every other kind of id names a season, as before: an IMDb show always does.
  for (const id of ['tt5', 'tmdb:7', 'tvdb:7', 'mal:77', 'anilist:77', 'anidb:77']) {
    assert.deepEqual(await to(id), [1, `${id}:1:5`, 1, 5], id)
    assert.deepEqual(await to(id, 1, never(id)), [1, `${id}:1:5`, 1, 5], `${id}, never started`)
  }
})

test('Keep in step into Stremio: anime started elsewhere is new to Stremio under the episode id Stremio uses, and reads back as that episode', async () => {
  const tom = []
  const w = world({ Tom: tom })
  w.deps.fetch = noNetwork
  const at = (e, position, when) => ({ ...stopped(e, position, when), content_id: 'kitsu:9', progress_key: `kitsu:9_s1e${e}` })
  w.nuvioData.progress.push(at(4, 10, AT))
  await w.pass()
  assert.deepEqual([tom[0]._id, tom[0].state.video_id, tom[0].state.timeOffset], ['kitsu:9', 'kitsu:9:4', 10 * MIN])
  // Read back as season 1, episode 4, at the same place: nothing more to do, either way.
  const first = JSON.stringify(tom)
  await w.pass()
  assert.equal(JSON.stringify(tom), first)
  assert.equal(w.nuvioData.progress.length, 1)
  assert.equal(w.moves.length, 1)
  // The next episode, started elsewhere.
  w.nuvioData.progress.push(at(5, 3, NOW + 5 * MIN))
  await w.pass()
  assert.deepEqual([tom[0].state.video_id, tom[0].state.timeOffset], ['kitsu:9:5', 3 * MIN])
  assert.deepEqual(w.stored(), [])
})

test('Keep in step: anime stopped in Stremio and carried on elsewhere moves on in Stremio under its own id', async () => {
  const anime = { _id: 'kitsu:9', type: 'series', name: 'Anime', removed: false, temp: false, _mtime: new Date(ON).toISOString(), state: { lastWatched: new Date(ON).toISOString(), video_id: 'kitsu:9:4', timeOffset: 10 * MIN, duration: 40 * MIN, watched: null } }
  const tom = [anime]
  const w = world({ Tom: tom })
  w.nuvioData.progress.push({ ...stopped(4, 20), content_id: 'kitsu:9', progress_key: 'kitsu:9_s1e4' })
  await w.pass()
  assert.deepEqual([tom[0].state.video_id, tom[0].state.timeOffset], ['kitsu:9:4', 20 * MIN])
  w.nuvioData.progress.push({ ...stopped(5, 5, NOW + 2 * MIN), content_id: 'kitsu:9', progress_key: 'kitsu:9_s1e5' })
  await w.pass()
  assert.deepEqual([tom[0].state.video_id, tom[0].state.timeOffset], ['kitsu:9:5', 5 * MIN])
  assert.deepEqual(w.stored(), [])
})

test('Stremio read: the episode a show is stopped at, by the form of its episode id', async () => {
  const at = async (id, video_id) => {
    forgetForTests()
    const read = await ADAPTERS.stremio.read({ getLibrary: async () => [held(id, { video_id, timeOffset: 10 * MIN, duration: 24 * MIN })] }, null, { fetch: noNetwork })
    const r = read.state.get(id)?.resume
    return r ? [r.season, r.episode] : null
  }
  assert.deepEqual(await at('tt5', 'tt5:2:4'), [2, 4])
  assert.deepEqual(await at('tmdb:7', 'tmdb:7:2:4'), [2, 4])
  assert.deepEqual(await at('kitsu:9', 'kitsu:9:4'), [1, 4])
  assert.deepEqual(await at('mal:77', 'mal:77:4'), [1, 4])
  // Another id for the same one-season entry: that episode, not a season by the other id's number.
  assert.deepEqual(await at('mal:77', 'kitsu:9:4'), [1, 4])
  assert.deepEqual(await at('anilist:77', 'kitsu:9:4'), [1, 4])
  assert.deepEqual(await at('anidb:77', 'kitsu:9:4'), [1, 4])
  assert.deepEqual(await at('kitsu:9', 'mal:77:4'), [1, 4])
  // An IMDb episode id under such a show names its season, as before.
  assert.deepEqual(await at('mal:77', 'tt9:2:4'), [2, 4])
})

test('Keep in step: anime whose episodes Stremio names by another id for the show (mal:7 at kitsu:9:4) is passed on as that episode', async () => {
  // AIOMetadata gives a MyAnimeList show Kitsu episode ids: episode 4 of its one season, not season 9.
  for (const [id, vid] of [['mal:7', 'kitsu:9:4'], ['anilist:7', 'kitsu:9:4'], ['anidb:7', 'kitsu:9:4'], ['kitsu:9', 'mal:7:4']]) {
    const sam = server('aiometadata', { [id]: [1, 2, 3, 4, 5] })
    const tom = [held(id, { video_id: vid, timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(AT).toISOString() }, { name: 'Anime', _mtime: new Date(AT).toISOString() })]
    const w = world({ Tom: tom, Sam: sam })
    w.deps.fetch = noNetwork
    for (let i = 0; i < 3; i++) await w.pass()
    assert.deepEqual(w.nuvioData.progress.map((p) => [p.content_id, p.season, p.episode, p.position]), [[id, 1, 4, 10 * MIN]], id)
    assert.deepEqual(sam.calls, [`${id}/4`], id)
    assert.deepEqual(rows(await w.list()), [['S1 E4 · 30 min left', ['Nuvio · Chris', 'AIOMetadata · Sam'], undefined]], id)
    assert.deepEqual(w.stored(), [], id)
    assert.equal(tom[0].state.video_id, vid, id)
  }
})

test('Keep in step: such anime carried on elsewhere moves on in Stremio under the id its episodes go by', async () => {
  for (const [id, vid, next] of [['mal:7', 'kitsu:9:4', 'kitsu:9:5'], ['kitsu:9', 'mal:7:4', 'mal:7:5']]) {
    const tom = [held(id, { video_id: vid, timeOffset: 10 * MIN, duration: 40 * MIN }, { name: 'Anime' })]
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    w.nuvioData.progress.push({ ...stopped(5, 5), content_id: id, progress_key: `${id}_s1e5` })
    await w.pass()
    assert.deepEqual([tom[0]._id, tom[0].state.video_id, tom[0].state.timeOffset], [id, next, 5 * MIN], id)
    // Read back as that episode at the same place: nothing more to do, either way.
    const first = JSON.stringify(tom)
    await w.pass()
    assert.equal(JSON.stringify(tom), first, id)
    assert.equal(w.nuvioData.progress.length, 1, id)
    assert.equal(w.moves.length, 1, id)
    assert.deepEqual(w.stored(), [], id)
  }
})

// What a version up to 1.117.0 left of such anime: Stremio's kitsu:9:4 read as
// an episode of season 9, and written to the other places as that.
const LONG_AGO = ON - 600 * MIN
const wrongRow = (id, season, e, position = 10, at = LONG_AGO) => ({ content_id: id, content_type: 'series', video_id: `${id}:${season}:${e}`, season, episode: e, position: position * MIN, duration: 40 * MIN, last_watched: at, progress_key: `${id}_s${season}e${e}` })
const anime = (id, vid, at = LONG_AGO) => held(id, { video_id: vid, timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(at).toISOString() }, { name: 'Anime', _mtime: new Date(at).toISOString() })
// Nuvio as it keeps rows: one a key, and a removal takes the row.
function keepsRows(w) {
  const nuvio = w.deps.createProvider({ providerType: 'nuvio' })
  const calls = []
  const at = (key) => w.nuvioData.progress.findIndex((p) => p.progress_key === key)
  nuvio.pushWatchProgress = async (_p, items) => { for (const i of items) { calls.push(`put ${i.progress_key}`); if (at(i.progress_key) >= 0) w.nuvioData.progress[at(i.progress_key)] = i; else w.nuvioData.progress.push(i) } }
  nuvio.deleteWatchProgress = async (_p, keys) => { for (const key of keys) { calls.push(`gone ${key}`); if (at(key) >= 0) w.nuvioData.progress.splice(at(key), 1) } }
  return { calls, nuvio }
}

test('Stremio read: the anime it names without a season, with the id their episodes go by', async () => {
  forgetForTests()
  const library = [anime('kitsu:9', 'kitsu:9:4'), anime('mal:7', 'kitsu:8:4'), anime('kitsu:5', 'mal:6:2'), anime('kitsu:3', 'kitsu:3:1:4'), anime('mal:9', 'tt9:1:4'), anime('tmdb:7', 'tmdb:7:4'), anime('tt5', 'tt5:2:4'), anime('kitsu:2', '')]
  const read = await ADAPTERS.stremio.read({ getLibrary: async () => library }, null, { fetch: noNetwork })
  assert.deepEqual([...read.seasonless], [['kitsu:9', 'kitsu:9'], ['mal:7', 'kitsu:8'], ['kitsu:5', 'mal:6']])
})

test('Keep in step: a stopping point an older version left in Nuvio at a season the anime does not have becomes that episode of season 1', async () => {
  for (const [id, vid, season] of [['kitsu:9', 'kitsu:9:4', 9], ['mal:7', 'kitsu:9:4', 9], ['anilist:7', 'kitsu:9:4', 9], ['anidb:7', 'kitsu:9:4', 9], ['kitsu:9', 'mal:7:4', 7]]) {
    const tom = [anime(id, vid)]
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    const { calls } = keepsRows(w)
    w.nuvioData.progress.push(wrongRow(id, season, 4), wrongRow(id, season, 3, 25, LONG_AGO - 100 * MIN))
    const before = JSON.stringify(tom)
    await w.pass()
    // As far in and dated as they were; the new rows first: Nuvio refuses a resume point older than a removal.
    assert.deepEqual(w.nuvioData.progress.map((p) => [p.progress_key, p.video_id, p.season, p.episode, p.position, p.last_watched]), [
      [`${id}_s1e3`, `${id}:1:3`, 1, 3, 25 * MIN, LONG_AGO - 100 * MIN], [`${id}_s1e4`, `${id}:1:4`, 1, 4, 10 * MIN, LONG_AGO]], id)
    assert.deepEqual(calls, [`put ${id}_s1e3`, `put ${id}_s1e4`, `gone ${id}_s${season}e4`, `gone ${id}_s${season}e3`], id)
    assert.equal(JSON.stringify(tom), before, id)
    assert.equal(w.moves.length, 0, id)
    assert.equal(w.setting.lastError, null, id)
    assert.equal(moved(w), NOW, id)
    await w.pass()
    assert.equal(calls.length, 4, id)
    // The show moves there again: the next episode, started in Stremio.
    tom[0] = anime(id, vid.replace(/4$/, '5'), NOW + 6 * MIN)
    tom[0].state.timeOffset = 5 * MIN
    await w.pass()
    assert.deepEqual(calls.slice(4), [`put ${id}_s1e5`], id)
    assert.deepEqual(rows(await w.list()), [['S1 E5 · 35 min left', ['Nuvio · Chris'], undefined]], id)
  }
})

test('Keep in step: such a stopping point left in another Stremio goes to the episode id the show goes by', async () => {
  for (const [id, vid, season] of [['kitsu:9', 'kitsu:9:4', 9], ['mal:7', 'kitsu:9:4', 9], ['kitsu:9', 'mal:7:4', 7]]) {
    const tom = [anime(id, vid)]
    const wrong = held(id, { video_id: `${id}:${season}:4`, season, episode: 4, timeOffset: 10 * MIN, duration: 40 * MIN }, { name: 'Anime', removed: true, temp: true })
    const bea = [wrong]
    const w = world({ Tom: tom, Bea: bea })
    w.deps.fetch = noNetwork
    const before = JSON.stringify(tom)
    await w.pass()
    // As far into the episode, last watched when it was, and stamped a second past the item it replaces.
    assert.deepEqual([bea[0].state.video_id, bea[0].state.season, bea[0].state.episode, bea[0].state.timeOffset, bea[0].state.lastWatched, bea[0]._mtime, bea[0].temp],
      [vid, 1, 4, 10 * MIN, wrong.state.lastWatched, new Date(LONG_AGO + 1000).toISOString(), true], id)
    assert.equal(JSON.stringify(tom), before, id)
    // Read as that episode now: nothing more to do, either way.
    const first = JSON.stringify([tom, bea])
    await w.pass()
    assert.equal(JSON.stringify([tom, bea]), first, id)
    assert.equal(w.nuvioData.progress.length, 0, id)
    assert.equal(w.moves.length, 0, id)
    assert.equal(w.setting.lastError, null, id)
  }
})

test('Keep in step: a line and a row about an episode of such a season go with it', async () => {
  const sam = server('aiometadata', { 'mal:7': [1, 2, 3, 4, 5] })
  const w = world({ Tom: [anime('mal:7', 'kitsu:9:4')], Sam: sam })
  w.deps.fetch = noNetwork
  keepsRows(w)
  w.prisma.watchSyncMove.deleteMany = async ({ where }) => {
    for (let i = w.moves.length - 1; i >= 0; i--) if (where.userId === 'u1' && where.title.in.includes(w.moves[i].title) && w.moves[i].what.startsWith(where.what.startsWith)) w.moves.splice(i, 1)
  }
  const row = (title, what) => ({ at: new Date(ON + MIN), title, what, fromLabel: 'Stremio · Tom', toLabels: JSON.stringify(['Nuvio · Chris']) })
  w.moves.push(row('Anime', 'S9 E4 · 30 min left'), row('Anime', 'S1 E3 · 30 min left'), row('Other', 'S9 E4 · 30 min left'), row('Anime', 'S90 E4 · 30 min left'))
  const line = (key, ep, title) => ({ key, ep, title, what: 'S9 E4 · 30 min left', at: ON + MIN, to: [{ label: 'AIOMetadata · Sam', why: 'missing' }] })
  w.setting.missed = JSON.stringify([line('mal:7', '9:4', 'Anime'), line('tt9', '9:4', 'Other')])
  w.nuvioData.progress.push(wrongRow('mal:7', 9, 4))
  assert.deepEqual(rows(await w.list()).filter((r) => r[2]), [['S9 E4 · 30 min left', ['Nuvio · Chris'], ['AIOMetadata · Sam']], ['S9 E4 · 30 min left', ['Nuvio · Chris'], ['AIOMetadata · Sam']]])
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.key, e.ep]), [['tt9', '9:4']])
  assert.deepEqual(w.moves.map((m) => [m.title, m.what]), [['Anime', 'S1 E3 · 30 min left'], ['Other', 'S9 E4 · 30 min left'], ['Anime', 'S90 E4 · 30 min left']])
  assert.deepEqual(w.nuvioData.progress.map((p) => p.progress_key), ['mal:7_s1e4'])
  assert.deepEqual(sam.calls, [])
  assert.equal(w.setting.lastError, null)
})

test('Keep in step: only what that reading wrote is put right', async () => {
  const tom = [anime('kitsu:9', 'kitsu:9:4'), anime('kitsu:1', 'kitsu:1:4'), anime('tmdb:7', 'tmdb:7:4'), anime('tt5', 'tt5:2:4')]
  // A second Stremio that holds the show at an episode id of its own.
  const bea = [anime('kitsu:9', 'kitsu:9:2')]
  const w = world({ Tom: tom, Bea: bea })
  w.deps.fetch = noNetwork
  const { calls } = keepsRows(w)
  const stay = [
    { ...wrongRow('kitsu:9', 9, 1), video_id: 'kitsu:9:1' }, // not a row as write() makes one
    { ...wrongRow('kitsu:9', 9, 2), progress_key: 'elsewhere' },
    wrongRow('kitsu:9', 2, 3), // a season that reading never gave it
    wrongRow('kitsu:1', 1, 4), // read right all along
    wrongRow('tmdb:7', 7, 4), // not anime: a season can be real
    wrongRow('tt5', 2, 4),
    wrongRow('kitsu:8', 8, 4), // no Stremio in step holds it
  ]
  w.nuvioData.progress.push(...stay.map((r) => ({ ...r })))
  const before = JSON.stringify([tom, bea])
  await w.pass()
  assert.deepEqual(w.nuvioData.progress, stay)
  assert.deepEqual(calls, [])
  assert.equal(JSON.stringify([tom, bea]), before)
  // An episode with a row of its own, or finished there, keeps that: the wrong row just goes.
  const own = wrongRow('kitsu:9', 1, 5, 20)
  w.nuvioData.progress.push(wrongRow('kitsu:9', 9, 4), wrongRow('kitsu:9', 9, 5), { ...own })
  w.nuvioData.watched.push({ content_id: 'kitsu:9', content_type: 'series', title: 'Anime', season: 1, episode: 4, watched_at: LONG_AGO + MIN })
  await w.pass()
  assert.deepEqual(calls, ['gone kitsu:9_s9e4', 'gone kitsu:9_s9e5'])
  assert.deepEqual(w.nuvioData.progress, [...stay, own])
  assert.equal(JSON.stringify([tom, bea]), before)
  assert.equal(w.setting.lastError, null)
})

test('Keep in step: such a stopping point from minutes before the update is put right, not sent on as that season', async () => {
  const sam = server('aiometadata', { 'kitsu:9': [1, 2, 3, 4, 5] })
  const tom = [anime('kitsu:9', 'kitsu:9:4', AT)]
  const w = world({ Tom: tom, Sam: sam })
  w.deps.fetch = noNetwork
  keepsRows(w)
  w.nuvioData.progress.push(wrongRow('kitsu:9', 9, 4, 10, AT))
  const before = JSON.stringify(tom)
  await w.pass()
  await w.pass()
  // Sent on, it would put Stremio's own item at kitsu:9:9:4.
  assert.equal(JSON.stringify(tom), before)
  assert.deepEqual(w.nuvioData.progress.map((p) => p.progress_key), ['kitsu:9_s1e4'])
  assert.deepEqual(sam.calls, ['kitsu:9/4'])
  assert.deepEqual(rows(await w.list()), [['S1 E4 · 30 min left', ['AIOMetadata · Sam'], undefined]])
  assert.deepEqual(w.stored(), [])
})

test('Keep in step: a place that cannot be put right at once is put right by a later pass', async () => {
  const locks = require('../server/utils/watchCopy/locks')
  const start = () => {
    const tom = [anime('kitsu:9', 'kitsu:9:4')]
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    w.nuvioData.progress.push(wrongRow('kitsu:9', 9, 4))
    return { w, tom, ...keepsRows(w) }
  }
  const keys = (w) => w.nuvioData.progress.map((p) => p.progress_key)
  // A copy into their Nuvio is running.
  {
    const { w } = start()
    const key = locks.keyOf('acc', 'u1', 'nuvio')
    assert.equal(locks.take(key, 'copy'), true)
    try { await w.pass() } finally { locks.release(key) }
    assert.deepEqual(keys(w), ['kitsu:9_s9e4'])
    await w.pass()
    assert.deepEqual(keys(w), ['kitsu:9_s1e4'])
  }
  // Nuvio refuses the write: the pass goes on with the place as it was read, and counts as done.
  {
    const { w, nuvio } = start()
    const push = nuvio.pushWatchProgress
    nuvio.pushWatchProgress = async () => { throw status(500) }
    await w.pass()
    assert.deepEqual([keys(w), w.setting.lastError, moved(w)], [['kitsu:9_s9e4'], null, NOW])
    nuvio.pushWatchProgress = push
    await w.pass()
    assert.deepEqual(keys(w), ['kitsu:9_s1e4'])
  }
  // Put right, and then Nuvio doesn't answer: left out of that pass, which says so and doesn't count as done.
  {
    const { w, tom, nuvio } = start()
    const before = JSON.stringify(tom)
    const state = nuvio.getWatchState
    let reads = 0
    nuvio.getWatchState = async () => { if (++reads === 2) throw status(503); return state() }
    await w.pass()
    assert.deepEqual([keys(w), w.setting.lastError, moved(w)], [['kitsu:9_s1e4'], 'Couldn’t read Nuvio · Chris - trying again shortly', null])
    assert.equal(JSON.stringify(tom), before)
    await w.pass()
    assert.deepEqual([keys(w), w.setting.lastError], [['kitsu:9_s1e4'], null])
  }
})

test('a title that reached the place under another kind of id is not said to be missing there', async () => {
  // Nuvio has the show by its TMDB id; Stremio gets it by its IMDb id from another place.
  const tom = []
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.deps.fetch = listOf(1, 2, 3)
  w.nuvioData.watched.push({ ...seen(1), content_id: 'tmdb:5' })
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E1 finished', [], ['Stremio · Tom']]])
  tom.push(marked('tt5', [1], [1, 2, 3]))
  await w.pass()
  assert.deepEqual(w.stored(), [], 'still planned under tmdb:5, and nothing to say')
  assert.deepEqual((await w.list()).filter((m) => m.missed || m.refused), [])
  // Another episode of it that did not get there is still said.
  w.nuvioData.watched.push({ ...seen(2, NOW + 6 * MIN), content_id: 'tmdb:5' })
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.key, e.ep]), [['tmdb:5', '1:2']])
})

test('two shows of one name under the same kind of id are two shows: the line stays', async () => {
  // Stremio has no list for tt5; it does hold tt9, of the same name, with that episode finished.
  const tom = [marked('tt9', [1], [1, 2, 3])]
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.deps.fetch = async (url) => (url.includes('tt9') ? listOf(1, 2, 3)(url) : { ok: false, status: 404 })
  w.nuvioData.watched.push(seen(1))
  for (let i = 0; i < 6; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.key, e.ep, e.to.map((t) => t.why)]), [['tt5', '1:1', ['missing']]])
})

test('the other id only counts for the same name, that episode, and since the line', async () => {
  for (const [item, why] of [
    [{ ...marked('tt5', [1], [1, 2, 3]), name: 'Other Show' }, 'another name'],
    [marked('tt5', [2], [1, 2, 3]), 'another episode'],
    [marked('tt5', [1], [1, 2, 3], ON - 600 * MIN), 'from long before'],
  ]) {
    const tom = [item]
    const w = world({ Tom: tom })
    w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
    w.deps.fetch = listOf(1, 2, 3)
    w.nuvioData.watched.push({ ...seen(1), content_id: 'tmdb:5' })
    for (let i = 0; i < 6; i++) await w.pass()
    assert.deepEqual(w.stored().map((e) => [e.key, e.ep, e.to.map((t) => t.why)]), [['tmdb:5', '1:1', ['missing']]], why)
  }
})

test('Keep in step into Stremio: a line about a show it has no list for goes when they carry on with it there', async () => {
  const tom = []
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.nuvioData.watched.push({ ...seen(4), content_id: 'kitsu:9' })
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['S1 E4 finished', [], ['Stremio · Tom']]])
  // They watch it in Stremio itself: its marks can't be read, its date can.
  const at = new Date(NOW + 2 * MIN).toISOString()
  tom.push({ _id: 'kitsu:9', type: 'series', name: 'T-Rex', removed: false, temp: false, _mtime: at, state: { lastWatched: at, video_id: 'kitsu:9:5', timeOffset: 0, duration: 24 * MIN, watched: 'kitsu:9:4:4:eJxjYAAAAAIAAQ==' } })
  await w.pass()
  assert.deepEqual(w.stored(), [], 'inside the look-back')
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.stored(), [], 'and after it')
})

test('another place changed while a pass runs: what that pass found is still saved', async () => {
  const sam = server('aiometadata', {})
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  sam.find = status(500)
  for (let i = 0; i < 3; i++) await w.pass()
  assert.deepEqual(w.stored(), [])
  // The last try, and the setting changes in the middle of it.
  const find = sam.provider.findItem
  sam.provider.findItem = async (...a) => {
    w.setting.members = JSON.stringify([...JSON.parse(w.setting.members).filter((m) => m.side !== 'Zed|jellyfin'), { side: 'Zed|jellyfin', mode: 'off' }])
    return find(...a)
  }
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.title, e.to]), [['Film', [{ label: 'AIOMetadata · Sam', why: 'missing' }]]])
})

test('a place left out while a pass runs loses its lines, also when it is put back before the pass ends', async () => {
  for (const back of [true, false]) {
    const sam = server('aiometadata', {})
    const w = world({ Sam: sam, Mia: server('aiostreams', {}) })
    w.nuvioData.watched.push(film('tt1', 'Film'))
    await w.pass()
    assert.deepEqual(w.stored().map((e) => [e.title, e.to.map((t) => t.label)]), [['Film', ['AIOMetadata · Sam', 'AIOStreams · Mia']]])
    // Well past it; something new is missing, and Mia is set to Left out during that pass.
    w.setting.lastPassAt = new Date(NOW + 30 * MIN)
    w.nuvioData.watched.push(film('tt2', 'Other', NOW + 31 * MIN))
    const was = JSON.parse(w.setting.members)
    const find = sam.provider.findItem
    let done = false
    sam.provider.findItem = async (...a) => {
      if (!done) {
        done = true
        await kis.save(w.prisma, w.deps, 'acc', 'u1', { members: was.map((m) => (m.side === 'Mia|jellyfin' ? { ...m, mode: 'off' } : m)) })
        if (back) await kis.save(w.prisma, w.deps, 'acc', 'u1', { members: was })
      }
      return find(...a)
    }
    await w.pass()
    const mia = back ? ['AIOStreams · Mia'] : []
    assert.deepEqual(w.stored().map((e) => [e.title, e.to.map((t) => t.label)]), [['Other', ['AIOMetadata · Sam', ...mia]], ['Film', ['AIOMetadata · Sam']]], String(back))
  }
})

// ------------------------------------------------------- the server itself

test('Keep in step into Stremio: carried on with there counts for a show that is not in their library too', async () => {
  // Watched in Stremio without adding it: an item that is out of the library, and so not among what was read.
  const old = new Date(AT - 30 * MIN).toISOString()
  const tom = [{ _id: 'kitsu:9', type: 'series', name: 'T-Rex', removed: true, temp: true, _mtime: old, state: { lastWatched: old, video_id: 'kitsu:9:2', timeOffset: 0, duration: 24 * MIN, watched: 'kitsu:9:4:4:eJxjYAAAAAIAAQ==' } }]
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.nuvioData.watched.push({ ...seen(4), content_id: 'kitsu:9' })
  for (let i = 0; i < 6; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.key, e.ep]), [['kitsu:9', '1:4']], 'watched there before the line: it stays')
  const at = new Date(NOW + 30 * MIN).toISOString()
  tom[0] = { ...tom[0], _mtime: at, state: { ...tom[0].state, lastWatched: at, video_id: 'kitsu:9:5' } }
  await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('under another kind of id a film only counts for a film: a show of that name does not take its line off', async () => {
  const sam = server('aiometadata', { tt5: [1, 2, 3] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(film('tmdb:275', 'T-Rex'))
  await w.pass()
  assert.deepEqual(rows(await w.list()), [['Watched', [], ['AIOMetadata · Sam']]])
  // They start the show of that name there.
  await sam.provider.setPosition('tt5/1', 10 * MIN, null, NOW + MIN)
  for (let i = 0; i < 5; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => e.key), ['tmdb:275'])
})

test('one row never says both of one place: "couldn’t update" is what stands', () => {
  const at = new Date(NOW)
  const row = { at, title: 'T-Rex', what: 'S1 E3 finished', fromLabel: 'AIOMetadata · Lee', toLabels: JSON.stringify(['Nuvio · Chris']) }
  const line = (key, to) => ({ key, ep: '1:3', title: 'T-Rex', what: 'S1 E3 finished', at: NOW, to })
  // One show under two kinds of id: Sam lacks tmdb:5 and failed to take tt5.
  const both = kis.movesWithMissed([row], [
    line('tmdb:5', [{ label: 'AIOMetadata · Sam', why: 'missing' }, { label: 'AIOStreams · Mia', why: 'missing' }]),
    line('tt5', [{ label: 'AIOMetadata · Sam', why: 'refused' }]),
  ])
  assert.deepEqual(both, [{ at, title: 'T-Rex', what: 'S1 E3 finished', from: 'AIOMetadata · Lee', to: ['Nuvio · Chris'], missed: ['AIOStreams · Mia'], refused: ['AIOMetadata · Sam'] }])
  const one = kis.movesWithMissed([row], [line('tmdb:5', [{ label: 'AIOMetadata · Sam', why: 'missing' }]), line('tt5', [{ label: 'AIOMetadata · Sam', why: 'refused' }])])
  assert.deepEqual(one, [{ at, title: 'T-Rex', what: 'S1 E3 finished', from: 'AIOMetadata · Lee', to: ['Nuvio · Chris'], refused: ['AIOMetadata · Sam'] }])
})

test('older episodes sent again behind one the place has are no news, whatever goes wrong with them', async () => {
  // A Stremio sender dates a show's episodes alike, so E1 and E2 are planned on every pass
  // although the server, which has the show from E3 on, got E3 on the first.
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    for (const trouble of ['listing fails on the last try', 'lookup fails on the last try', 'not found for one pass']) {
      const sam = server(kind, { tt5: [3] })
      const w = world({ Tom: [marked('tt5', [1, 2, 3], [1, 2, 3])], Sam: sam })
      w.deps.fetch = listOf(1, 2, 3)
      const list = sam.provider.episodesOf
      for (let pass = 1; pass <= 6; pass++) {
        sam.provider.episodesOf = pass === 4 && trouble.startsWith('listing') ? async () => { throw status(503) } : list
        sam.has = pass === 3 && trouble.startsWith('not found') ? {} : { tt5: [3] }
        sam.find = pass === 4 && trouble.startsWith('lookup') ? status(500) : null
        await w.pass()
      }
      assert.deepEqual(sam.calls, ['tt5/3'], `${kind}, ${trouble}`)
      assert.deepEqual(w.stored(), [], `${kind}, ${trouble}`)
      assert.equal(w.setting.lastError, null)
    }
  }
  // What is ahead of the place is said as ever.
  const kim = server('aiometadata', { tt5: [1, 2, 3] })
  await kim.provider.setPlayedAt('tt5/1', AT)
  const w = world({ Tom: [marked('tt5', [1, 2, 3], [1, 2, 3])], Kim: kim })
  w.deps.fetch = listOf(1, 2, 3)
  kim.write = status(500)
  for (let i = 0; i < 6; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.ep, e.to.map((t) => t.why)]), [['1:3', ['refused']]])
})

test('a line about an episode the place does not list stays when a newer one arrives', async () => {
  const sam = server('aiometadata', { tt5: [1] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(1, AT - MIN), seen(3))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:3'])
  // E4 comes out there and is finished: it arrives, E3 still did not.
  sam.has.tt5 = [1, 4]
  w.nuvioData.watched.push(seen(4, NOW + MIN))
  await w.pass()
  assert.deepEqual(sam.calls, ['tt5/1', 'tt5/4'])
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:3'])
  // The same into Stremio, by its episode list.
  const tom = [marked('tt5', [1], [1])]
  const s = world({ Tom: tom })
  s.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  s.deps.fetch = listOf(1)
  s.nuvioData.watched.push(seen(1, AT - MIN), seen(3))
  await s.pass()
  assert.deepEqual(s.stored().map((e) => e.ep), ['1:3'])
  forgetForTests()
  s.deps.fetch = listOf(1, 4)
  s.nuvioData.watched.push(seen(4, NOW + MIN))
  await s.pass()
  assert.deepEqual(watchedIn(tom[0], [1, 4]), [1, 4])
  assert.deepEqual(s.stored().map((e) => e.ep), ['1:3'])
  // The writers say which ones they left out.
  forgetForTests()
  assert.deepEqual((await toStremio('tt7', { addEpisodes: [ep(1), ep(9)] }, listOf(1))).unlisted, [{ key: 'tt7', ep: '1:9' }])
})

test('leaving a place out keeps a line a pass stored while the apps were being asked for their profiles', async () => {
  const w = world({ Sam: server('aiometadata'), Mia: server('aiometadata') })
  // As a database answers: what is stored at that moment.
  w.prisma.watchSyncSetting.findUnique = async () => ({ ...w.setting })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.deepEqual(w.stored()[0].to.map((t) => t.label), ['AIOMetadata · Sam', 'AIOMetadata · Mia'])
  // A pass ends while save() reads the profiles: it stored one more line.
  const late = { key: 'tt2', ep: '', title: 'Other', what: 'Watched', at: NOW, to: [{ label: 'AIOMetadata · Sam', why: 'refused' }] }
  const nuvio = w.deps.createProvider({ providerType: 'nuvio' })
  const profiles = nuvio.getProfiles
  let stored = false
  nuvio.getProfiles = async () => { if (!stored) { stored = true; w.setting.missed = JSON.stringify([late, ...w.stored()]) } return profiles() }
  await kis.save(w.prisma, w.deps, 'acc', 'u1', { members: [{ side: 'Sam|jellyfin', mode: 'receive' }, { side: 'Mia|jellyfin', mode: 'off' }] })
  assert.equal(stored, true)
  assert.deepEqual(w.stored().map((e) => [e.key, e.to.map((t) => t.label)]), [['tt2', ['AIOMetadata · Sam']], ['tt1', ['AIOMetadata · Sam']]])
})

test('a line about an episode the place has since goes at once, also while something else of that show is still being sent', async () => {
  const sam = server('aiometadata', { tt5: [1] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(3))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:3'])
  // E3 comes out there and they watch it there; E4, which it lacks, is finished elsewhere.
  sam.has.tt5 = [1, 3]
  await sam.provider.setPlayedAt('tt5/3', NOW + MIN)
  w.nuvioData.watched.push(seen(4, NOW + 2 * MIN))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:4'])
})

test('a line is dated as what it is about: other activity on the show since does not hide that the place has it', async () => {
  // E3 is on Stremio under the show's other id, finished at the same moment.
  const tom = [marked('tt5', [3], [1, 2, 3])]
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.deps.fetch = async (url) => (url.includes('tt5') ? listOf(1, 2, 3)(url) : { ok: false, status: 404 })
  w.nuvioData.watched.push({ ...seen(3), content_id: 'tmdb:5' })
  // They opened another episode a few minutes later.
  w.nuvioData.progress.push({ ...stopped(1, 10, AT + 3 * MIN), content_id: 'tmdb:5', progress_key: 'tmdb:5_s1e1' })
  for (let i = 0; i < 6; i++) await w.pass()
  assert.deepEqual(w.stored(), [])
})

test('a show marked watched as a whole is never said of a server that keeps no such mark, whatever its lookup answers', async () => {
  for (const answer of [status(500), status(503)]) {
    const sam = server('aiometadata', { tt5: [1] })
    const w = world({ Sam: sam })
    w.nuvioData.watched.push({ content_id: 'tt5', content_type: 'series', title: 'T-Rex', watched_at: AT })
    sam.find = answer
    for (let i = 0; i < 6; i++) await w.pass()
    assert.deepEqual(w.stored(), [], String(answer.status))
    assert.equal(w.setting.lastError, null)
  }
})

test('a special is never listed for a Jellyfin-type server, which does not read specials back', async () => {
  // A special stopped partway, and the same stop in season 1 beside it.
  const special = { ...stopped(1, 10), season: 0, progress_key: 'tt5_s0e1' }
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    const run = async (has, stop) => {
      const sam = server(kind, has)
      if (has.tt5) sam.provider.episodesOf = async () => { throw status(500) }
      const w = world({ Sam: sam })
      w.nuvioData.progress.push(stop)
      for (let i = 0; i < 6; i++) await w.pass()
      return w.stored().map((e) => [e.ep, e.to.map((t) => t.why)])
    }
    assert.deepEqual(await run({}, special), [], `${kind} lacks the show`)
    assert.deepEqual(await run({ tt5: [1] }, special), [], `${kind} fails on it`)
    assert.deepEqual(await run({ tt5: [1] }, stopped(1, 10)), [['1:1', ['refused']]], `${kind}, season 1`)
    if (kind !== 'jellyfin') assert.deepEqual(await run({}, stopped(1, 10)), [['1:1', ['missing']]], `${kind}, season 1`)
  }
})

test('nothing is said of a place while fewer than two are kept in step', async () => {
  const w = world({ Sam: server('aiometadata') })
  w.nuvioData.watched.push(film('tt1', 'Film'))
  await w.pass()
  assert.equal((await w.list()).length, 1)
  // Their own Nuvio is left out: one place is left, and no pass looks at the list any more.
  w.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'receive' }, { side: 'nuvio:1', mode: 'off' }])
  assert.deepEqual(await w.list(), [])
  w.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'both' }, { side: 'nuvio:1', mode: 'off' }])
  assert.deepEqual(await w.list(), [], 'one place that sends is still one place')
  // Two places, neither of which sends: the same.
  w.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'receive' }, { side: 'nuvio:1', mode: 'receive' }])
  assert.deepEqual(await w.list(), [])
  w.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'receive' }])
  assert.equal((await w.list()).length, 1)
})

test('a line about an episode stays when other episodes of the show arrive at that place', async () => {
  // The place lists episodes 1, 3 and 10, so episode 5 is listed as one it doesn't have.
  const sam = server('aiometadata', { tt5: [1, 3, 10] })
  const w = world({ Sam: sam })
  w.nuvioData.watched.push(seen(5))
  await w.pass()
  const lines = () => w.stored().map((e) => [e.ep, e.to.map((t) => t.why)])
  assert.deepEqual(lines(), [['1:5', ['missing']]])
  // Episode 10 is watched there, and episode 3 is finished here and arrives: neither is episode 5.
  await sam.provider.setPlayedAt('tt5/10', NOW + MIN)
  w.nuvioData.watched.push(seen(3, NOW + 2 * MIN))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.ok(sam.calls.includes('tt5/3'))
  assert.deepEqual(lines(), [['1:5', ['missing']]])
})

test('a line about a later episode stays when an older one arrives, and goes when that episode does', async () => {
  // E10 is listed for the place; long after, E3 is finished and does arrive there.
  const older = async (w) => {
    for (let i = 0; i < 6; i++) await w.pass()
    assert.deepEqual(w.stored().map((e) => e.ep), ['1:10'])
    w.nuvioData.watched.push(seen(3, NOW + 22 * MIN))
    await w.pass()
  }
  for (const trouble of ['missing', 'refused']) {
    const sam = server('aiometadata', { tt5: trouble === 'missing' ? [1, 3] : [1, 3, 10] })
    const set = sam.provider.setPlayedAt
    sam.provider.setPlayedAt = async (id, at) => { if (id === 'tt5/10') throw status(500); return set(id, at) }
    const w = world({ Sam: sam })
    w.nuvioData.watched.push(seen(10))
    await older(w)
    assert.deepEqual(sam.calls.filter((c) => c !== 'tt5/10'), ['tt5/3'], trouble)
    assert.deepEqual(w.stored().map((e) => [e.ep, e.to.map((t) => t.why)]), [['1:10', [trouble]]], trouble)
    // They watch E10 on the place itself: now it goes.
    sam.has.tt5 = [1, 3, 10]
    await set('tt5/10', NOW + 30 * MIN)
    await w.pass()
    assert.deepEqual(w.stored(), [], trouble)
  }
  const tom = [marked('tt5', [1], [1, 3])]
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.deps.fetch = listOf(1, 3)
  w.nuvioData.watched.push(seen(10))
  await older(w)
  assert.deepEqual(watchedIn(tom[0], [1, 3]), [1, 3])
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:10'])
})

test('season 10 is no special: its episodes are listed like any other', async () => {
  const w = world({ Sam: server('aiometadata', {}) })
  w.nuvioData.watched.push({ ...seen(1), season: 10 })
  await w.pass()
  assert.deepEqual(w.stored().map((e) => [e.ep, e.what, e.to.map((t) => t.why)]), [['10:1', 'S10 E1 finished', ['missing']]])
})

test('Keep in step into Stremio: other activity on a show it does have a list for takes no line off', async () => {
  const tom = [marked('tt5', [1], [1, 2])]
  const w = world({ Tom: tom })
  w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode: 'receive' }])
  w.deps.fetch = listOf(1, 2)
  w.nuvioData.watched.push(seen(3))
  await w.pass()
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:3'])
  // The show is opened in Stremio later: its marks are readable, and E3 is not among them.
  const at = new Date(NOW + 2 * MIN).toISOString()
  tom[0] = { ...tom[0], _mtime: at, state: { ...tom[0].state, lastWatched: at } }
  for (let i = 0; i < 3; i++) await w.pass()
  assert.deepEqual(w.stored().map((e) => e.ep), ['1:3'])
})

test('findItem: strict tells "not there" from "could not say"; without it both are null, as before', async (t) => {
  const answers = []
  t.mock.method(global, 'fetch', async () => {
    const [code, body] = answers.shift()
    return { ok: code === 200, status: code, text: async () => JSON.stringify(body || {}) }
  })
  const p = createJellyfinProvider({ serverUrl: 'https://aiom.test/jellyfin', token: 't', userId: 'u1', serverId: 'srv-missed', serverKind: 'aiometadata' })
  const ask = (list, opts, id = 'tt1') => { answers.length = 0; answers.push(...list); return p.findItem(id, 'movie', opts) }
  const strict = { strict: true }
  assert.equal(await ask([[503], [503]]), null)
  assert.equal(await ask([[404], [400]], strict), null)
  assert.equal(await ask([[200], [404]], strict), null, 'an answer without an item')
  assert.equal(await ask([], strict, 'streamed:x'), null, 'an id these servers have no form for')
  await assert.rejects(ask([[503], [404]], strict), (e) => e.status === 503)
  await assert.rejects(ask([[404], [500]], strict), (e) => e.status === 500)
  assert.equal(await ask([[503], [200, { Id: 'AB-1' }]], strict), 'ab1', 'the other layout has it')
})

// ------------------------------------------ a whole show marked watched

// Nuvio marks a show watched as a whole, with no episodes; for a live channel
// that is all there is.
const wholeShow = (id, title = 'News 24', at = AT) => ({ content_id: id, content_type: id.startsWith('tvchan:') ? 'tv' : 'series', title, season: null, episode: null, watched_at: at })

test('Keep in step into Stremio: a show marked watched as a whole is written once and listed once', async () => {
  const cases = [
    ['a live channel, new to Stremio', 'tvchan:abc', []],
    ['a show, new to Stremio', 'tt5', []],
    ['in their library, never opened', 'tt5', [held('tt5')]],
    ['opened there before, not in their library', 'kitsu:9', [held('kitsu:9', { video_id: 'kitsu:9:3', timeOffset: 5 * MIN, duration: 24 * MIN }, { removed: true, temp: true })]],
    ['in their library, an episode finished there before', 'kitsu:9', [held('kitsu:9', { video_id: 'kitsu:9:4', timeOffset: 1, timesWatched: 1 })]],
  ]
  for (const [what, id, tom] of cases) {
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    w.nuvioData.watched.push(wholeShow(id))
    await w.pass()
    assert.deepEqual(tom.map((i) => [i._id, i.state.timesWatched > 0, i.state.flaggedWatched, i.state.timeOffset]), [[id, true, 1, 0]], what)
    const first = JSON.stringify(tom)
    // For as long as a pass looks back to the mark.
    for (let i = 0; i < 4; i++) await w.pass()
    assert.equal(JSON.stringify(tom), first, `${what}: written once`)
    assert.deepEqual(rows(await w.list()), [['Marked watched', ['Stremio · Tom'], undefined]], what)
    assert.equal(w.nuvioData.watched.length, 1, `${what}: nothing comes back`)
    assert.equal(w.setting.lastError, null)
  }
})

test('Keep in step into Stremio: a whole-show mark does not keep taking away a resume point that came with it', async () => {
  const tom = []
  const w = world({ Tom: tom })
  w.deps.fetch = noNetwork
  // Marked watched as a whole, then started again from the first episode.
  w.nuvioData.watched.push(wholeShow('kitsu:9', 'Anime'))
  w.nuvioData.progress.push({ ...stopped(1, 10, AT + MIN), content_id: 'kitsu:9', progress_key: 'kitsu:9_s1e1' })
  for (let i = 0; i < 4; i++) {
    await w.pass()
    assert.equal(tom[0].state.timeOffset, 10 * MIN, `pass ${i + 1}`)
  }
  assert.equal(w.moves.length, 1)
})

// Stopped in S1 E2 in Nuvio (which keeps that beside the mark).
const stoppedIn = (id, at) => ({ ...stopped(2, 10, at), content_id: id, progress_key: `${id}_s1e2` })

test('Keep in step into Stremio: a stopping point from before the whole-show mark does not come back after it', async () => {
  for (const id of ['tt5', 'kitsu:9']) {
    // The stop in one pass, the mark in the next.
    const tom = []
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    w.nuvioData.progress.push(stoppedIn(id, AT))
    await w.pass()
    assert.equal(tom[0].state.timeOffset, 10 * MIN, id)
    w.nuvioData.watched.push(wholeShow(id, 'Anime', NOW + 3 * MIN))
    await w.pass()
    const marked = JSON.stringify(tom)
    for (let i = 0; i < 7; i++) {
      assert.deepEqual([tom[0].state.timeOffset, tom[0].state.flaggedWatched], [0, 1], `${id}: pass ${i + 2}`)
      await w.pass()
    }
    assert.equal(JSON.stringify(tom), marked, `${id}: written once`)
    // Each row says what went there.
    assert.deepEqual(rows(await w.list()), [['Marked watched', ['Stremio · Tom'], undefined], ['S1 E2 · 30 min left', ['Stremio · Tom'], undefined]], id)

    // Both in one pass, on a show Stremio doesn't have and on one it holds partway.
    for (const lib of [[], [held(id, { video_id: `${id}:1:1`, timeOffset: 4 * MIN, duration: 40 * MIN })]]) {
      const o = world({ Tom: lib })
      o.deps.fetch = noNetwork
      o.nuvioData.progress.push(stoppedIn(id, AT - MIN))
      o.nuvioData.watched.push(wholeShow(id, 'Anime'))
      for (let i = 0; i < 6; i++) {
        await o.pass()
        assert.deepEqual([lib[0].state.timeOffset, lib[0].state.flaggedWatched], [0, 1], `${id}: pass ${i + 1}`)
      }
      assert.deepEqual(rows(await o.list()), [['Marked watched', ['Stremio · Tom'], undefined]], id)
    }
  }
})

test('Keep in step into Stremio: a stopping point from the same moment as the whole-show mark stays off, and a film is still listed as watched', async () => {
  const tom = []
  const w = world({ Tom: tom })
  w.deps.fetch = noNetwork
  w.nuvioData.watched.push(wholeShow('kitsu:9', 'Anime'), film('tt1', 'Film'))
  w.nuvioData.progress.push(stoppedIn('kitsu:9', AT))
  await w.pass()
  assert.equal(tom.find((i) => i._id === 'kitsu:9').state.timeOffset, 0)
  assert.deepEqual((await w.list()).map((m) => [m.title, m.what]).sort(), [['Anime', 'Marked watched'], ['Film', 'Watched']])
})

test('a stopping point from before a whole-show mark still goes to a place that keeps it, on a row of its own', async () => {
  const tom = []
  const sam = server('aiostreams', { tt5: [1, 2] })
  const w = world({ Tom: tom, Sam: sam })
  w.deps.fetch = noNetwork
  w.nuvioData.progress.push(stoppedIn('tt5', AT - MIN))
  w.nuvioData.watched.push(wholeShow('tt5', 'T-Rex'))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.equal(tom[0].state.timeOffset, 0)
  assert.deepEqual(sam.calls, ['tt5/2'])
  assert.deepEqual(rows(await w.list()).sort(), [['Marked watched', ['Stremio · Tom'], undefined], ['S1 E2 · 30 min left', ['AIOStreams · Sam'], undefined]])
  // Nuvio holds the two side by side: both go there at once, as they are.
  const item = { key: 'tt5', id: 'tt5', type: 'series', name: 'T-Rex', changes: { markWatched: { at: AT }, resume: { season: 1, episode: 2, position: 10 * MIN, duration: 40 * MIN, at: AT - MIN } } }
  const pushed = []
  const nuvio = { pushWatchedItems: async (_p, l) => { pushed.push(...l) }, pushWatchProgress: async (_p, l) => { pushed.push(...l) }, getWatchState: async () => ({ progress: pushed }) }
  await ADAPTERS.nuvio.write(nuvio, { profileId: 1, state: new Map() }, [item], { now: NOW })
  assert.deepEqual(pushed.map((p) => p.progress_key || 'mark'), ['mark', 'tt5_s1e2'])
})

test('places that only got the whole-show mark share one row, the one holding the older stopping point too', async () => {
  // Kim stopped before Ann marked the show, Tom doesn't have it. Chris's own Nuvio is left out.
  for (const order of [['Kim', 'Tom'], ['Tom', 'Kim']]) {
    const tom = []
    const kim = [held('tt5', { video_id: 'tt5:1:2', timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(AT - MIN).toISOString() }, { name: 'T-Rex' })]
    const w = world({ Tom: tom, Kim: kim, Ann: [] })
    Object.assign(await w.prisma.user.findFirst({ where: { id: 'Ann' } }), { providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'a', nuvioProfileId: 1 })
    const ann = { watched: [wholeShow('tt5', 'T-Rex')], progress: [], library: [] }
    const { createProvider } = w.deps
    w.deps.createProvider = (row) => (row.id !== 'Ann' ? createProvider(row) : { ...createProvider(row), getWatchState: async () => ann, pushWatchProgress: async (_p, l) => { ann.progress.push(...l) } })
    w.setting.members = JSON.stringify([{ side: 'nuvio:1', mode: 'off' }, ...order.map((n) => ({ side: `${n}|stremio`, mode: 'both' })), { side: 'Ann|nuvio:1', mode: 'both' }])
    w.deps.fetch = noNetwork
    for (let i = 0; i < 4; i++) await w.pass()
    assert.deepEqual([tom[0].state.timeOffset, kim[0].state.timeOffset, ann.progress.length], [0, 0, 1])
    // Ann's Nuvio took the stopping point: said on a row of its own.
    assert.deepEqual(rows(await w.list()).sort(), [['Marked watched', order.map((n) => `Stremio · ${n}`), undefined], ['S1 E2 · 30 min left', ['Nuvio · Ann'], undefined]], order.join())
  }
})

test('a place that takes a stopping point from before the whole-show mark is not listed with those that only got the mark', async () => {
  const tom = [held('tt5', { video_id: 'tt5:1:2', timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(AT - MIN).toISOString() }, { name: 'T-Rex' })]
  const kim = []
  const w = world({ Tom: tom, Kim: kim })
  w.deps.fetch = noNetwork
  w.nuvioData.watched.push(wholeShow('tt5', 'T-Rex'))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual([tom[0].state.timeOffset, kim[0].state.timeOffset, w.nuvioData.progress.length], [0, 0, 1])
  assert.deepEqual(rows(await w.list()).sort(), [['Marked watched', ['Stremio · Tom', 'Stremio · Kim'], undefined], ['S1 E2 · 30 min left', ['Nuvio · Chris'], undefined]])
})

test('Keep in step into Stremio: going back to a show after its whole-show mark keeps their place', async () => {
  for (const mode of ['receive', 'both']) {
    // Stopped in another episode, or finished one with the next one up. Stremio takes flaggedWatched off for either.
    for (const [what, state] of [['stopped', { timeOffset: 8 * MIN, timesWatched: 1 }], ['next one up', { timeOffset: 1, timesWatched: 2 }]]) {
      const tom = []
      const w = world({ Tom: tom })
      w.setting.members = JSON.stringify([{ side: 'Tom|stremio', mode }])
      w.deps.fetch = noNetwork
      w.nuvioData.watched.push(wholeShow('kitsu:9', 'Anime'))
      await w.pass()
      const at = new Date(NOW + 2 * MIN).toISOString()
      tom[0] = { ...tom[0], _mtime: at, state: { ...tom[0].state, video_id: 'kitsu:9:2', duration: 24 * MIN, flaggedWatched: 0, lastWatched: at, ...state } }
      const theirs = JSON.stringify(tom)
      for (let i = 0; i < 6; i++) {
        await w.pass()
        assert.equal(JSON.stringify(tom), theirs, `${mode}, ${what}: pass ${i + 2}`)
      }
      // A stop in Stremio goes on to Nuvio when Stremio sends; the mark is not listed again.
      const sent = mode === 'both' && what === 'stopped'
      assert.deepEqual(rows(await w.list()), [...(sent ? [['S1 E2 · 16 min left', ['Nuvio · Chris'], undefined]] : []), ['Marked watched', ['Stremio · Tom'], undefined]], `${mode}, ${what}`)
    }
  }
})

test('Keep in step from Stremio: a show with an episode finished there is not sent on as a whole show marked watched', async () => {
  // Stremio counts a show as watched once any one episode of it is finished.
  const at = new Date(AT).toISOString()
  const anime = held('kitsu:9', { video_id: 'kitsu:9:5', timeOffset: 1, timesWatched: 4, lastWatched: at }, { _mtime: at })
  const done = held('kitsu:8', { video_id: 'kitsu:8:12', timeOffset: 0, timesWatched: 12, flaggedWatched: 1, lastWatched: at }, { _mtime: at })
  const w = world({ Tom: [anime, done] })
  w.deps.fetch = noNetwork
  for (let i = 0; i < 2; i++) await w.pass()
  assert.deepEqual(w.nuvioData.watched, [])
  assert.deepEqual(await w.list(), [])
})

test('Stremio: a whole-show mark that is already there is nothing to write, and one they played past keeps its place', async () => {
  const mark = (state) => toStremio('kitsu:9', { markWatched: { at: AT } }, noNetwork, new Map([['kitsu:9', held('kitsu:9', state)]]))
  const there = await mark({ timesWatched: 1, flaggedWatched: 1 })
  assert.deepEqual([there.written, there.skipped, there.puts, there.failed, there.missed], [0, ['kitsu:9'], [], [], []])
  // Stopped late in an episode in Stremio before the mark was made: out of Continue Watching, as ever.
  const stoppedAt = { timesWatched: 2, flaggedWatched: 1, video_id: 'kitsu:9:3', timeOffset: 20 * MIN, duration: 24 * MIN }
  const before = await mark(stoppedAt)
  assert.deepEqual([before.written, before.puts[0].state.timeOffset, before.puts[0].state.timesWatched], [1, 0, 2])
  // Played there after the mark was made.
  const since = await mark({ ...stoppedAt, lastWatched: new Date(AT + MIN).toISOString() })
  assert.deepEqual([since.written, since.skipped, since.puts], [0, ['kitsu:9'], []])
  // An episode finished in Stremio, the next one up: marked, as ever.
  const upNext = await mark({ timesWatched: 3, video_id: 'kitsu:9:4', timeOffset: 1 })
  assert.deepEqual([upNext.written, upNext.puts[0].state.flaggedWatched, upNext.puts[0].state.timeOffset], [1, 1, 0])
  // A film that was watched before is still marked: the plan never asks for one that is.
  const film = await ADAPTERS.stremio.write({ addLibraryItem: async () => {} }, { raw: new Map([['tt1', { ...held('tt1', { timesWatched: 1, flaggedWatched: 1 }), type: 'movie' }]]) }, [{ key: 'tt1', id: 'tt1', type: 'movie', name: 'Film', changes: { markWatched: { at: AT } } }], { now: NOW })
  assert.equal(film.written, 1)
})

// ------------------------------------- specials on a Jellyfin-type place

// A server that lists a special (season 0) beside the show's first episode.
function withSpecial(kind) {
  const sam = server(kind, { tt5: [1] })
  const eps = sam.provider.episodesOf
  sam.provider.episodesOf = async (id) => [{ itemId: `${id}/s0e1`, season: 0, episode: 1, aired: ON }, ...(await eps(id))]
  const state = sam.provider.watchState
  sam.provider.watchState = async () => (await state()).map((r) => (r.itemId.endsWith('/s0e1') ? { ...r, season: 0, episode: 1 } : r))
  sam.special = async () => (await sam.provider.watchState()).find((r) => r.itemId === 'tt5/s0e1')
  return sam
}
const special = (position, at = AT) => ({ ...stopped(1, position, at), season: 0, progress_key: 'tt5_s0e1' })

test('a special stopped partway is written to a Jellyfin-type place once, not on every pass', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    const sam = withSpecial(kind)
    const w = world({ Sam: sam })
    w.nuvioData.progress.push(special(10))
    for (let i = 0; i < 5; i++) await w.pass()
    assert.deepEqual(sam.calls, ['tt5/s0e1'], kind)
    assert.equal((await sam.special()).positionMs, 10 * MIN, kind)
    assert.equal(w.moves.length, 1, `${kind}: listed once`)
    assert.deepEqual(w.stored(), [], kind)
    assert.equal(w.setting.lastError, null)
    // Carried on with elsewhere: it follows.
    w.nuvioData.progress[0] = special(20, NOW + 17 * MIN)
    await w.pass()
    assert.deepEqual([sam.calls.length, (await sam.special()).positionMs, w.moves.length], [2, 20 * MIN, 2], kind)
  }
})

test('a special finished or further along on a Jellyfin-type place is never put back', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    for (const [what, there] of [['finished', { played: true, positionMs: 0 }], ['further along', { played: false, positionMs: 25 * MIN }]]) {
      const sam = withSpecial(kind)
      const w = world({ Sam: sam })
      w.nuvioData.progress.push(special(10))
      await w.pass()
      // Then they go on with it on the place itself.
      if (there.played) await sam.provider.setPlayedAt('tt5/s0e1', NOW + MIN)
      else await sam.provider.setPosition('tt5/s0e1', there.positionMs, null, NOW + MIN)
      const calls = sam.calls.length
      for (let i = 0; i < 4; i++) await w.pass()
      const now = await sam.special()
      assert.deepEqual([now.played, now.positionMs, sam.calls.length - calls], [there.played, there.positionMs, 0], `${kind}, ${what}`)
      assert.equal(w.moves.length, 1, `${kind}, ${what}`)
    }
  }
})

test('a special that keeps failing after it arrived on a Jellyfin-type place leaves no line', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    for (const answer of [status(500), status(404)]) {
      const sam = withSpecial(kind)
      const w = world({ Sam: sam })
      w.nuvioData.progress.push(special(10))
      await w.pass()
      sam.write = answer
      sam.find = answer
      for (let i = 0; i < 6; i++) await w.pass()
      assert.deepEqual(w.stored(), [], `${kind} ${answer.status}`)
      assert.deepEqual((await w.list()).filter((m) => m.missed || m.refused), [], `${kind} ${answer.status}`)
      assert.equal((await sam.special()).positionMs, 10 * MIN)
    }
  }
})

// ------------------------------- an item Stremio holds as another kind

// Stremio keeps a live channel as a "tv" item. That is neither a movie nor a
// show, so nothing is read from it - and nothing may be written in its place.
test('Keep in step into Stremio: a live channel Stremio holds itself is left exactly as it is', async () => {
  const channel = (extra = {}) => held('tvchan:abc', {}, { type: 'tv', poster: 'p.png', posterShape: 'landscape', behaviorHints: { defaultVideoId: 'tvchan:abc', featuredVideoId: null, hasScheduledVideos: false }, ...extra })
  for (const [what, item] of [['in their library', channel()], ['not in their library', channel({ removed: true })], ['kept as a channel', channel({ type: 'channel' })]]) {
    const tom = [item]
    const before = JSON.stringify(tom)
    const w = world({ Tom: tom })
    w.deps.fetch = noNetwork
    w.nuvioData.watched.push(wholeShow('tvchan:abc'))
    // For as long as a pass looks back to the mark.
    for (let i = 0; i < 5; i++) await w.pass()
    assert.equal(JSON.stringify(tom), before, what)
    assert.deepEqual(rows(await w.list()), [], `${what}: nothing is listed as moved`)
    assert.deepEqual(w.stored(), [], `${what}: no line`)
    assert.equal(w.nuvioData.watched.length, 1, `${what}: nothing comes back`)
    assert.equal(w.setting.lastError, null)
  }
})

// --------------------------- a special finished on a Stremio or Nuvio place

// Both keep a finished special, but what is read of a show leaves specials
// out, so the plan can't see that one is finished there.
const SPECIAL_LIST = [{ id: 'tt5:0:1', season: 0, episode: 1 }, { id: 'tt5:0:2', season: 0, episode: 2 }, { id: 'tt5:1:1', season: 1, episode: 1 }, { id: 'tt5:1:2', season: 1, episode: 2 }]
const specialList = async () => ({ ok: true, json: async () => ({ meta: { videos: SPECIAL_LIST } }) })
const finishedIn = (...vids) => bits.writeWatched(new Set(vids), bits.orderVideos(SPECIAL_LIST))
// Tom's show in Stremio as the app leaves it when an episode ends: counted, nothing to continue.
const tomFinished = (...vids) => held('tt5', { watched: finishedIn(...vids), timesWatched: 1, flaggedWatched: 1, video_id: vids[vids.length - 1], duration: 40 * MIN, lastWatched: new Date(AT + MIN).toISOString() }, { name: 'T-Rex', _mtime: new Date(AT + MIN).toISOString() })
const specialNo = (n, position, at = AT) => ({ ...special(position, at), episode: n, progress_key: `tt5_s0e${n}` })

test('Keep in step into Stremio: a special finished there is not put back to where it was stopped elsewhere', async () => {
  // Started on Nuvio, finished on Stremio a minute later.
  const tom = [tomFinished('tt5:0:1')]
  const before = JSON.stringify(tom)
  const w = world({ Tom: tom })
  w.deps.fetch = specialList
  w.nuvioData.progress.push(special(10))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.equal(JSON.stringify(tom), before)
  // All that moves is the other way: it is finished where it was started, once.
  assert.deepEqual(rows(await w.list()), [['S0 E1 finished', ['Nuvio · Chris'], undefined]])
  assert.deepEqual(w.nuvioData.watched.map((x) => [x.season, x.episode]), [[0, 1]])
  assert.deepEqual(w.stored(), [])
  assert.equal(w.setting.lastError, null)
  // Another special of the show, stopped elsewhere: that one still follows.
  w.nuvioData.progress.push(specialNo(2, 12, NOW + 15 * MIN))
  await w.pass()
  assert.deepEqual([tom[0].state.video_id, tom[0].state.timeOffset], ['tt5:0:2', 12 * MIN])
  assert.deepEqual(bits.readWatched(tom[0].state.watched, bits.orderVideos(SPECIAL_LIST)), new Set(['tt5:0:1']), 'what was finished there stays finished')
})

test('Keep in step into Stremio: with a special finished there, a whole-show mark is listed as the mark', async () => {
  // Finished there, the next special up: the mark goes, the stopping point in the finished one does not.
  const tom = [tomFinished('tt5:0:1')]
  Object.assign(tom[0].state, { flaggedWatched: 0, video_id: 'tt5:0:2', timeOffset: 1, lastWatched: new Date(AT - 20 * MIN).toISOString() })
  const w = world({ Tom: tom })
  w.deps.fetch = specialList
  w.nuvioData.watched.push(wholeShow('tt5', 'T-Rex'))
  w.nuvioData.progress.push(special(10, AT + MIN))
  await w.pass()
  assert.equal(tom[0].state.timeOffset, 0)
  assert.deepEqual(rows(await w.list()), [['Marked watched', ['Stremio · Tom'], undefined]])
})

test('Keep in step into Nuvio: with a special finished there, a whole-show mark goes and says its stopping point did not', async () => {
  const pushed = []
  const nuvio = { pushWatchedItems: async (_p, l) => { pushed.push(...l) }, pushWatchProgress: async (_p, l) => { pushed.push(...l) }, getWatchState: async () => ({ progress: pushed }) }
  const read = { profileId: 1, state: new Map(), specials: new Map([['tt5', new Map([['0:1', AT]])]]) }
  const item = (episode) => ({ key: 'tt5', id: 'tt5', type: 'series', name: 'T-Rex', changes: { markWatched: { at: AT }, resume: { season: 0, episode, position: 10 * MIN, duration: 40 * MIN, at: AT + MIN } } })
  const w = await ADAPTERS.nuvio.write(nuvio, read, [item(1)], { now: NOW })
  assert.deepEqual([pushed.map((p) => p.progress_key || 'mark'), w.unstopped, w.skipped], [['mark'], ['tt5'], []])
  // Another special, not finished there: both go.
  pushed.length = 0
  const both = await ADAPTERS.nuvio.write(nuvio, read, [item(2)], { now: NOW })
  assert.deepEqual([pushed.map((p) => p.progress_key || 'mark'), both.unstopped], [['mark', 'tt5_s0e2'], []])
})

test('Keep in step into Stremio: a special not finished there still follows, and so does a show with no episode list', async () => {
  for (const [what, id, list, item] of [
    ['another special finished there', 'tt5', specialList, tomFinished('tt5:0:2')],
    ['never opened there', 'tt5', specialList, held('tt5')],
    ['not there at all', 'tt5', specialList, null],
    ['a show Stremio has no list for', 'kitsu:9', noNetwork, held('kitsu:9')],
  ]) {
    const tom = item ? [item] : []
    const w = world({ Tom: tom })
    w.deps.fetch = list
    w.nuvioData.progress.push({ ...special(10), content_id: id, progress_key: `${id}_s0e1` })
    await w.pass()
    assert.deepEqual(tom.map((i) => [i._id, i.state.video_id, i.state.timeOffset]), [[id, `${id}:0:1`, 10 * MIN]], what)
    const first = JSON.stringify(tom)
    for (let i = 0; i < 3; i++) await w.pass()
    assert.equal(JSON.stringify(tom), first, `${what}: written once`)
  }
})

test('Keep in step into Nuvio: a special finished there is not put back to where it was stopped elsewhere', async () => {
  // Started on Stremio, finished on Nuvio a minute later.
  const stoppedIn = (vid) => held('tt5', { video_id: vid, timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(AT).toISOString() }, { name: 'T-Rex', removed: true, temp: true, _mtime: new Date(AT).toISOString() })
  const tom = [stoppedIn('tt5:0:1')]
  const w = world({ Tom: tom })
  w.deps.fetch = specialList
  w.nuvioData.watched.push({ ...seen(1, AT + MIN), season: 0 })
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.nuvioData.progress, [])
  assert.equal(w.nuvioData.watched.length, 1)
  // All that moves is the other way: it is finished where it was started, once.
  assert.deepEqual(rows(await w.list()), [['S0 E1 finished', ['Stremio · Tom'], undefined]])
  assert.deepEqual(w.stored(), [])
  assert.equal(w.setting.lastError, null)
  // Another special of the show still follows, and so does this one when it isn't finished there.
  for (const [what, vid, finished] of [['another special', 'tt5:0:2', [1]], ['this one, not finished there', 'tt5:0:1', []]]) {
    const o = world({ Tom: [stoppedIn(vid)] })
    o.deps.fetch = specialList
    for (const n of finished) o.nuvioData.watched.push({ ...seen(n, AT + MIN), season: 0 })
    for (let i = 0; i < 4; i++) await o.pass()
    assert.deepEqual(o.nuvioData.progress.map((p) => [p.progress_key, p.position]), [[`tt5_s0e${vid.slice(-1)}`, 10 * MIN]], what)
  }
})

// ------------------- a special started on one place and finished on another

// What is read of a show leaves specials out, so one finished on another
// place never came over: where it was only started it stayed partway, and in
// Continue Watching. It is finished there too, as an episode of a season is.

// Nuvio as the app is: a stopping point taken off is gone.
function takesOff(w) {
  w.deps.createProvider({ providerType: 'nuvio' }).deleteWatchProgress = async (_p, keys) => {
    for (const k of keys) { const i = w.nuvioData.progress.findIndex((p) => p.progress_key === k); if (i >= 0) w.nuvioData.progress.splice(i, 1) }
  }
  return w
}
const stoppedInStremio = (vid, at = AT, id = 'tt5') => held(id, { video_id: vid, timeOffset: 10 * MIN, duration: 40 * MIN, lastWatched: new Date(at).toISOString() }, { name: 'T-Rex', _mtime: new Date(at).toISOString() })
const specialSeen = (n = 1, at = AT + MIN) => ({ ...seen(n, at), season: 0 })
const tomHas = (item) => [...bits.readWatched(item.state.watched, bits.orderVideos(SPECIAL_LIST))]
const listed = async (w) => (await w.list()).map((m) => [m.what, m.from, m.to, m.missed])

test('Keep in step: a special started in Stremio and finished in Nuvio is finished in Stremio too', async () => {
  const tom = [stoppedInStremio('tt5:0:1')]
  const w = takesOff(world({ Tom: tom }))
  w.deps.fetch = specialList
  w.nuvioData.watched.push(specialSeen())
  await w.pass()
  assert.deepEqual(tomHas(tom[0]), ['tt5:0:1'])
  // As Stremio's apps leave a show when an episode ends: on to the next one, nothing partway.
  assert.deepEqual([tom[0].state.video_id, tom[0].state.timeOffset], ['tt5:0:2', 1])
  assert.deepEqual(await listed(w), [['S0 E1 finished', 'Nuvio · Chris', ['Stremio · Tom'], undefined]])
  // Once: nothing more is written or listed, and nothing comes back to Nuvio.
  const after = JSON.stringify(tom)
  for (let i = 0; i < 4; i++) await w.pass()
  assert.equal(JSON.stringify(tom), after)
  assert.equal(w.moves.length, 1)
  assert.deepEqual([w.nuvioData.watched.length, w.nuvioData.progress], [1, []])
  assert.deepEqual(w.stored(), [])
  assert.equal(w.setting.lastError, null)
})

test('Keep in step: a special started in Nuvio and finished in Stremio is finished in Nuvio too', async () => {
  const tom = [tomFinished('tt5:0:1')]
  const before = JSON.stringify(tom)
  const w = takesOff(world({ Tom: tom }))
  w.deps.fetch = specialList
  w.nuvioData.progress.push(special(10))
  await w.pass()
  assert.deepEqual(w.nuvioData.progress, [], 'its stopping point is gone')
  assert.deepEqual(w.nuvioData.watched.map((x) => [x.content_id, x.season, x.episode, x.watched_at]), [['tt5', 0, 1, AT + MIN]])
  assert.deepEqual(await listed(w), [['S0 E1 finished', 'Stremio · Tom', ['Nuvio · Chris'], undefined]])
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual([w.nuvioData.watched.length, w.nuvioData.progress.length, w.moves.length], [1, 0, 1], 'once')
  assert.equal(JSON.stringify(tom), before, 'Stremio is left as it was')
  assert.deepEqual(w.stored(), [])
  assert.equal(w.setting.lastError, null)
  // A show that is not in their Stremio library, where nothing else of it is read: still named.
  const o = takesOff(world({ Tom: [{ ...tomFinished('tt5:0:1'), removed: true, temp: true }] }))
  o.deps.fetch = specialList
  o.nuvioData.progress.push(special(10))
  await o.pass()
  assert.deepEqual([o.nuvioData.progress.length, o.moves.map((m) => m.title), o.nuvioData.watched.map((x) => x.title)], [0, ['T-Rex'], ['T-Rex']])
})

test('Keep in step: a special started on a Jellyfin-type place and finished elsewhere is finished there too, and the other way round', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    // Started on the server, finished in Nuvio.
    const sam = withSpecial(kind)
    await sam.provider.setPosition('tt5/s0e1', 10 * MIN, null, AT)
    const w = takesOff(world({ Sam: sam }))
    w.nuvioData.watched.push(specialSeen())
    await w.pass()
    const there = await sam.special()
    assert.deepEqual([there.played, there.positionMs], [true, 0], kind)
    assert.deepEqual((await listed(w)).map((r) => [r[0], r[1]]), [['S0 E1 finished', 'Nuvio · Chris']], kind)
    const calls = sam.calls.length
    for (let i = 0; i < 4; i++) await w.pass()
    assert.deepEqual([sam.calls.length - calls, w.moves.length, w.nuvioData.watched.length], [0, 1, 1], `${kind}: once`)
    assert.deepEqual(w.stored(), [], kind)
    assert.equal(w.setting.lastError, null, kind)
    // Started in Nuvio, finished on the server, which sends as well here.
    const lee = withSpecial(kind)
    await lee.provider.setPlayedAt('tt5/s0e1', AT + MIN)
    const o = takesOff(world({ Sam: lee }))
    o.setting.members = JSON.stringify([{ side: 'Sam|jellyfin', mode: 'both' }])
    o.nuvioData.progress.push(special(10))
    for (let i = 0; i < 4; i++) await o.pass()
    assert.deepEqual(o.nuvioData.progress, [], kind)
    assert.deepEqual(o.nuvioData.watched.map((x) => [x.season, x.episode, x.watched_at]), [[0, 1, AT + MIN]], kind)
    assert.deepEqual([lee.calls.length, o.moves.length], [1, 1], `${kind}: the server is left as it was`)
    assert.equal(o.setting.lastError, null, kind)
  }
})

test('Keep in step: a special stopped partway stays as it is unless it was finished elsewhere since', async () => {
  for (const [what, stop, done] of [
    ['gone back to after it was finished elsewhere', stoppedInStremio('tt5:0:1', AT + 2 * MIN), specialSeen(1, AT + MIN)],
    ['finished elsewhere before Keep in step was switched on', stoppedInStremio('tt5:0:1', ON - 20 * MIN), specialSeen(1, ON - 10 * MIN)],
    ['another special finished elsewhere', stoppedInStremio('tt5:0:1', ON - 20 * MIN), specialSeen(2)],
    ['a show Stremio has no episode list for', stoppedInStremio('kitsu:9:0:1', AT, 'kitsu:9'), { ...specialSeen(), content_id: 'kitsu:9' }],
  ]) {
    const tom = [stop]
    const before = JSON.stringify(tom)
    const w = takesOff(world({ Tom: tom }))
    w.deps.fetch = stop._id === 'tt5' ? specialList : noNetwork
    w.nuvioData.watched.push(done)
    for (let i = 0; i < 4; i++) await w.pass()
    assert.equal(JSON.stringify(tom), before, what)
    assert.deepEqual([w.nuvioData.watched.length, w.moves.length], [1, 0], what)
    assert.deepEqual(w.stored(), [], what)
    assert.equal(w.setting.lastError, null, what)
  }
  // Finished on the place itself before, and gone back to there: theirs to carry on with.
  const tom = [tomFinished('tt5:0:1')]
  const w = takesOff(world({ Tom: tom }))
  w.deps.fetch = specialList
  w.nuvioData.watched.push(specialSeen(1, AT - 30 * MIN))
  w.nuvioData.progress.push(special(10))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual(w.nuvioData.progress.map((p) => [p.progress_key, p.position]), [['tt5_s0e1', 10 * MIN]])
  assert.deepEqual([w.nuvioData.watched.length, w.moves.length], [1, 0])
})

test('Keep in step: a special finished elsewhere is finished here along with what else the show brings', async () => {
  // In Stremio they finished the special and went on into the first episode.
  const tom = [held('tt5', { watched: finishedIn('tt5:0:1'), timesWatched: 1, flaggedWatched: 1, video_id: 'tt5:1:1', timeOffset: 15 * MIN, duration: 40 * MIN, lastWatched: new Date(AT + MIN).toISOString() }, { name: 'T-Rex', _mtime: new Date(AT + MIN).toISOString() })]
  const w = takesOff(world({ Tom: tom }))
  w.deps.fetch = specialList
  w.nuvioData.progress.push(special(10))
  await w.pass()
  assert.deepEqual(w.nuvioData.progress.map((p) => [p.progress_key, p.position]), [['tt5_s1e1', 15 * MIN]])
  assert.deepEqual(w.nuvioData.watched.map((x) => [x.season, x.episode, x.watched_at]), [[0, 1, AT + MIN]])
  assert.deepEqual(await listed(w), [['S1 E1 · 25 min left', 'Stremio · Tom', ['Nuvio · Chris'], undefined]])
  for (let i = 0; i < 4; i++) await w.pass()
  assert.deepEqual([w.nuvioData.watched.length, w.nuvioData.progress.length, w.moves.length], [1, 1, 1], 'once')
  assert.equal(w.setting.lastError, null)
  // With an old stopping point of the show that is taken off in the same pass.
  const o = takesOff(world({ Tom: [tomFinished('tt5:0:1', 'tt5:1:1')] }))
  o.deps.fetch = specialList
  o.moves.push({ at: new Date(ON), title: 'T-Rex', what: 'S1 E1 finished', fromLabel: 'Stremio · Tom', toLabels: JSON.stringify(['Nuvio · Chris']) })
  o.nuvioData.watched.push(seen(1))
  o.nuvioData.progress.push(stopped(1, 10, AT - 10 * MIN), special(10))
  await o.pass()
  assert.deepEqual(o.nuvioData.progress, [])
  assert.deepEqual(o.nuvioData.watched.map((x) => [x.season, x.episode]), [[1, 1], [0, 1]])
  assert.deepEqual((await listed(o))[0], ['S0 E1 finished', 'Stremio · Tom', ['Nuvio · Chris'], undefined])
})

test('Keep in step: two specials finished elsewhere go as one row, to every place that had them partway', async () => {
  for (const kind of ['aiostreams', 'aiometadata', 'jellyfin']) {
    const sam = withSpecial(kind)
    await sam.provider.setPosition('tt5/s0e1', 10 * MIN, null, AT)
    const tom = [tomFinished('tt5:0:1', 'tt5:0:2')]
    const w = takesOff(world({ Tom: tom, Sam: sam }))
    w.deps.fetch = specialList
    w.nuvioData.progress.push(special(10), specialNo(2, 12))
    await w.pass()
    assert.deepEqual(w.nuvioData.progress, [], kind)
    assert.deepEqual(w.nuvioData.watched.map((x) => [x.season, x.episode]), [[0, 1], [0, 2]], kind)
    assert.equal((await sam.special()).played, true, kind)
    const app = { aiostreams: 'AIOStreams', aiometadata: 'AIOMetadata', jellyfin: 'Jellyfin' }[kind]
    assert.deepEqual((await listed(w)).sort(), [['2 episodes · up to S0 E2', 'Stremio · Tom', ['Nuvio · Chris'], undefined], ['S0 E1 finished', 'Stremio · Tom', [`${app} · Sam`], undefined]], kind)
    for (let i = 0; i < 4; i++) await w.pass()
    assert.equal(w.moves.length, 2, `${kind}: once`)
    assert.equal(w.setting.lastError, null, kind)
  }
})

test('Keep in step: a special finished elsewhere that a place cannot take says nothing, and arrives when it can', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    const sam = withSpecial(kind)
    await sam.provider.setPosition('tt5/s0e1', 10 * MIN, null, AT)
    const w = takesOff(world({ Sam: sam }))
    w.nuvioData.watched.push(specialSeen())
    sam.write = status(500)
    await w.pass()
    await w.pass()
    assert.deepEqual([(await sam.special()).positionMs, w.moves.length], [10 * MIN, 0], kind)
    assert.deepEqual(w.stored(), [], `${kind}: no line`)
    sam.write = null
    await w.pass()
    assert.deepEqual([(await sam.special()).played, w.moves.length], [true, 1], kind)
    assert.deepEqual(w.stored(), [], kind)
  }
  // Stremio's list of the show has no such special: its marks can't hold it.
  const tom = [stoppedInStremio('tt5:0:9')]
  const before = JSON.stringify(tom)
  const w = takesOff(world({ Tom: tom }))
  w.deps.fetch = specialList
  w.nuvioData.watched.push(specialSeen(9))
  for (let i = 0; i < 4; i++) await w.pass()
  assert.equal(JSON.stringify(tom), before)
  assert.deepEqual([w.moves.length, w.stored(), w.setting.lastError], [0, [], null])
})

test('Keep in step: a stopping point for a special finished elsewhere since is not sent on to another place', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    // Started in Nuvio, finished in Stremio; the server has nothing of it.
    const sam = withSpecial(kind)
    const w = takesOff(world({ Tom: [tomFinished('tt5:0:1')], Sam: sam }))
    w.deps.fetch = specialList
    w.nuvioData.progress.push(special(10))
    for (let i = 0; i < 4; i++) await w.pass()
    assert.deepEqual(sam.calls, [], kind)
    assert.deepEqual(await listed(w), [['S0 E1 finished', 'Stremio · Tom', ['Nuvio · Chris'], undefined]], kind)
    // Gone back to in Nuvio after that: theirs to carry on with, and it follows as ever.
    const lee = withSpecial(kind)
    const o = takesOff(world({ Tom: [tomFinished('tt5:0:1')], Sam: lee }))
    o.deps.fetch = specialList
    o.nuvioData.progress.push(special(10, AT + 2 * MIN))
    for (let i = 0; i < 4; i++) await o.pass()
    assert.deepEqual([lee.calls, (await lee.special()).positionMs, o.nuvioData.progress.length], [['tt5/s0e1'], 10 * MIN, 1], kind)
  }
})

test('Keep in step: a special finished on a place that only receives is not finished anywhere else', async () => {
  for (const kind of ['jellyfin', 'aiostreams', 'aiometadata']) {
    const sam = withSpecial(kind)
    await sam.provider.setPlayedAt('tt5/s0e1', AT + MIN)
    const w = takesOff(world({ Sam: sam }))
    w.nuvioData.progress.push(special(10))
    for (let i = 0; i < 4; i++) await w.pass()
    assert.deepEqual(w.nuvioData.progress.map((p) => [p.progress_key, p.position]), [['tt5_s0e1', 10 * MIN]], kind)
    assert.deepEqual([w.nuvioData.watched.length, w.moves.length, sam.calls.length], [0, 0, 1], kind)
  }
})
