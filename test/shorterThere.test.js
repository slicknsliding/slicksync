// A title that is shorter where a stopping point goes than where it comes from
// (another cut, or the usual runtime AIOStreams and AIOMetadata list): the same
// minute can be the last tenth there, or past its end. It is put just short of
// that, or the next pass reads it as finished and marks it so everywhere else
// (server/utils/watchCopy/adapters.js stopWithin).
const test = require('node:test')
const assert = require('node:assert/strict')
const kis = require('../server/utils/watchCopy/keepInStep')
const watchCopy = require('../server/utils/watchCopy')
const { ADAPTERS, forgetForTests } = require('../server/utils/watchCopy/adapters')

const MIN = 60000
const NOW = Date.parse('2026-12-24T20:00:00Z')
const ON = NOW - 60 * MIN
const AT = NOW - 5 * MIN
const LONG = 136 * MIN
const SHORT = 30 * MIN
const FIT = 27 * MIN - 1000
const KINDS = ['jellyfin', 'aiostreams', 'aiometadata']

// A Jellyfin-type server with one film and one show. `length`: what it says
// each title runs, 0 when it doesn't say.
function server(kind, { length = SHORT, rows = {}, refuseDated = false, lands = (pos) => pos } = {}) {
  const held = new Map(Object.entries(rows))
  const calls = []
  const asked = []
  const parts = (itemId) => {
    const [id, season, episode] = itemId.split('/')
    return season ? { type: 'episode', id, seriesName: 'Show', season: Number(season), episode: Number(episode) } : { type: 'movie', id, name: 'Film' }
  }
  const provider = {
    serverKind: kind,
    titleIndex: async () => (kind === 'jellyfin' ? new Map([['tt1', { itemId: 'tt1' }], ['tt5', { itemId: 'tt5' }]]) : null),
    findItem: async (id) => id,
    episodesOf: async (id) => [[0, 1], [1, 1], [1, 2], [1, 3]].map(([season, episode]) => ({ itemId: `${id}/${season}/${episode}`, season, episode, aired: ON, missing: false })),
    watchState: async () => [...held].map(([itemId, r]) => ({ itemId, ...parts(itemId), durationMs: length, played: false, positionMs: 0, playedAt: AT, ...r })),
    runtimeMs: async (id) => { asked.push(id); return length },
    setPlayed: async (id, on) => { calls.push(['played', id, on]); held.delete(id) },
    setPlayedAt: async (id, at) => { calls.push(['played', id, at]); held.set(id, { played: true, playedAt: at || NOW }) },
    setPosition: async (id, pos, _profile, at = null) => {
      calls.push(['pos', id, pos, at])
      if (refuseDated && at) return
      held.set(id, { positionMs: lands(pos), playedAt: at || NOW })
    },
  }
  return { provider, held, calls, asked }
}

/** Chris: Nuvio and one Jellyfin-type server, each sending and receiving. */
function world(sam) {
  forgetForTests()
  watchCopy.forgetForTests()
  const nuvioData = { watched: [], progress: [], library: [] }
  const people = [
    { id: 'u1', accountId: 'acc', username: 'Chris', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'n', nuvioProfileId: 1 },
    { id: 'Sam', accountId: 'acc', username: 'Sam', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: sam.provider.serverKind },
  ]
  const setting = { userId: 'u1', accountId: 'acc', enabled: true, members: JSON.stringify([{ side: 'Sam|jellyfin', mode: 'both' }]), enabledAt: new Date(ON), lastPassAt: null, lastError: null, missed: null }
  const moves = []
  const runs = []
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
      update: async ({ data }) => Object.assign(setting, data),
    },
    watchSyncMove: {
      findMany: async ({ skip }) => (skip ? [] : moves.slice().reverse()),
      createMany: async ({ data }) => { moves.push(...data) },
      deleteMany: async () => ({ count: 0 }),
    },
    watchCopyRun: { create: async ({ data }) => { runs.push(data); return { id: 'run1' } } },
  }
  const put = (list, rows, key) => { for (const r of rows) { const i = list.findIndex((x) => key(x) === key(r)); if (i >= 0) list[i] = r; else list.push(r) } }
  const nuvio = {
    getProfiles: async () => [{ profile_index: 1, name: 'Chris' }],
    getProfileAvatars: async () => new Map(),
    getWatchState: async () => nuvioData,
    pushWatchedItems: async (_p, items) => put(nuvioData.watched, items, (w) => `${w.content_id} ${w.season} ${w.episode}`),
    pushWatchProgress: async (_p, items) => put(nuvioData.progress, items, (p) => p.progress_key),
    pushLibraryItems: async () => {},
    deleteWatchProgress: async (_p, keys) => { nuvioData.progress = nuvioData.progress.filter((p) => !keys.includes(p.progress_key)) },
  }
  const deps = { decrypt: (t) => t, wait: true, fetch: async () => ({ ok: false, status: 404 }), now: NOW, createProvider: (row) => (row.providerType === 'nuvio' ? nuvio : sam.provider) }
  const w = {
    prisma, deps, setting, moves, runs, nuvioData, at: NOW,
    pass: async (times = 1) => { for (; times > 0; times--) { await kis.runAll(prisma, () => ({ ...deps, now: undefined }), w.at); w.at += 4 * MIN } },
  }
  return w
}

// Nothing here may reach the network.
global.fetch = async (url) => { throw new Error(`Unexpected request: ${url}`) }

// The two shapes a stopping point comes in: as Nuvio has it, and the server's item.
const FILM = { name: 'a film', item: 'tt1', on: (position, at = AT, duration = LONG) => ({ content_id: 'tt1', content_type: 'movie', season: null, episode: null, position, duration, last_watched: at, progress_key: 'tt1' }) }
const EPISODE = { name: 'an episode', item: 'tt5/1/2', on: (position, at = AT, duration = LONG) => ({ content_id: 'tt5', content_type: 'series', season: 1, episode: 2, position, duration, last_watched: at, progress_key: 'tt5_s1e2' }) }
const TITLES = [FILM, EPISODE]
const quiet = (w) => { assert.equal(w.setting.lastError, null); assert.equal(w.setting.missed, null) }

for (const kind of KINDS) {
  for (const t of TITLES) {
    test(`${kind}: ${t.name} stopped further in than it runs there is not finished by the passes after`, async () => {
      const sam = server(kind)
      const w = world(sam)
      w.nuvioData.progress.push(t.on(40 * MIN))
      await w.pass(6)
      assert.deepEqual(w.nuvioData.watched, [], 'not finished where they stopped')
      assert.equal(w.nuvioData.progress[0].position, 40 * MIN)
      assert.deepEqual(sam.calls, [['pos', t.item, FIT, AT]], 'written once')
      assert.deepEqual(sam.asked, [t.item], 'its length asked for once')
      assert.equal(w.moves.length, 1, 'and listed once')
      quiet(w)
    })
  }
}

test('already there as far in as it goes: nothing is written, listed or missed', async () => {
  for (const kind of KINDS) {
    for (const t of TITLES) {
      for (const positionMs of [FIT, FIT + 500, FIT - 4000]) {
        const sam = server(kind, { rows: { [t.item]: { positionMs, playedAt: AT - MIN } } })
        const w = world(sam)
        w.nuvioData.progress.push(t.on(40 * MIN))
        await w.pass(3)
        assert.deepEqual([sam.calls, sam.asked, w.moves, w.nuvioData.watched], [[], [], [], []], `${kind} ${t.name} ${positionMs}`)
        assert.equal(w.nuvioData.progress[0].position, 40 * MIN)
        quiet(w)
      }
    }
  }
})

test('a server that keeps the place a moment off is not written to on every pass', async () => {
  const sam = server('aiometadata', { lands: (pos) => pos - 700 })
  const w = world(sam)
  w.nuvioData.progress.push(FILM.on(40 * MIN))
  await w.pass(4)
  assert.equal(sam.calls.length, 1)
  assert.equal(w.moves.length, 1)
})

test('stopped earlier there: brought on to the last spot it can hold, by the length already read', async () => {
  for (const t of TITLES) {
    const sam = server('jellyfin', { rows: { [t.item]: { positionMs: 5 * MIN, playedAt: AT - MIN } } })
    const w = world(sam)
    w.nuvioData.progress.push(t.on(40 * MIN))
    await w.pass(3)
    assert.deepEqual(sam.calls, [['pos', t.item, FIT, AT]])
    assert.deepEqual(sam.asked, [])
    assert.deepEqual(w.nuvioData.watched, [])
  }
})

test('a length the server does not know, or that can\'t be asked for: written as it is', async () => {
  const cases = {
    none: (s) => s,
    fails: (s) => { s.provider.runtimeMs = async () => { throw new Error('HTTP 500') }; return s },
    never: (s) => { delete s.provider.runtimeMs; return s },
  }
  for (const [name, change] of Object.entries(cases)) {
    for (const t of TITLES) {
      const sam = change(server('jellyfin', { length: 0 }))
      const w = world(sam)
      w.nuvioData.progress.push(t.on(40 * MIN))
      await w.pass(3)
      assert.deepEqual(sam.calls, [['pos', t.item, 40 * MIN, AT]], `${name} ${t.name}`)
      assert.deepEqual(w.nuvioData.watched, [])
      quiet(w)
    }
  }
  // Read before, without a length: not asked for again.
  const sam = server('jellyfin', { length: 0, rows: { tt1: { positionMs: 5 * MIN, playedAt: AT - MIN } } })
  const w = world(sam)
  w.nuvioData.progress.push(FILM.on(40 * MIN))
  await w.pass()
  assert.deepEqual([sam.calls, sam.asked], [[['pos', 'tt1', 40 * MIN, AT]], []])
})

test('as long there, or short of the last tenth: written exactly as it is', async () => {
  for (const kind of KINDS) {
    for (const t of TITLES) {
      for (const [length, position] of [[LONG, 40 * MIN], [LONG, LONG * 0.9 - 1], [SHORT, 27 * MIN - 1]]) {
        const sam = server(kind, { length })
        const w = world(sam)
        w.nuvioData.progress.push(t.on(position))
        await w.pass(3)
        assert.deepEqual(sam.calls, [['pos', t.item, position, AT]], `${kind} ${t.name} ${position}`)
        assert.equal(w.moves.length, 1)
        assert.deepEqual(w.nuvioData.watched, [])
      }
    }
  }
})

test('the first spot of the last tenth is already too far', async () => {
  const sam = server('jellyfin')
  const w = world(sam)
  w.nuvioData.progress.push(FILM.on(27 * MIN))
  await w.pass(2)
  assert.deepEqual(sam.calls, [['pos', 'tt1', FIT, AT]])
  assert.deepEqual(w.nuvioData.watched, [])
})

test('AIOStreams: a dated spot it did not keep is sent again as the same spot, dated now', async () => {
  for (const t of TITLES) {
    const sam = server('aiostreams', { refuseDated: true })
    const w = world(sam)
    w.nuvioData.progress.push(t.on(40 * MIN))
    await w.pass(4)
    assert.deepEqual(sam.calls, [['pos', t.item, FIT, AT], ['pos', t.item, FIT, null]])
    assert.deepEqual(w.nuvioData.watched, [])
    assert.equal(w.nuvioData.progress[0].position, 40 * MIN, 'the newer date there takes nothing back')
    assert.equal(w.moves.length, 1)
  }
})

test('finished for real on either side, it is finished on the other', async () => {
  for (const kind of KINDS) {
    for (const t of TITLES) {
      const film = t === FILM
      // On the longer one.
      const sam = server(kind)
      const w = world(sam)
      w.nuvioData.progress.push(t.on(40 * MIN))
      await w.pass(2)
      w.nuvioData.progress = []
      w.nuvioData.watched.push({ content_id: film ? 'tt1' : 'tt5', content_type: film ? 'movie' : 'series', title: 'T', season: film ? null : 1, episode: film ? null : 2, watched_at: w.at - MIN })
      await w.pass()
      assert.equal(sam.held.get(t.item).played || sam.held.get(t.item).positionMs >= SHORT * 0.9, true, `${kind} ${t.name}`)
      // On the shorter one: marked, or played into its last tenth.
      for (const end of [{ played: true }, { positionMs: 28 * MIN }]) {
        const there = server(kind)
        const v = world(there)
        v.nuvioData.progress.push(t.on(40 * MIN))
        await v.pass(2)
        there.held.set(t.item, { ...end, playedAt: v.at - MIN })
        await v.pass()
        assert.equal(v.nuvioData.watched.length, 1, `${kind} ${t.name}`)
        assert.equal(v.nuvioData.watched[0].watched_at, v.at - 5 * MIN)
        assert.deepEqual(v.nuvioData.progress, [])
      }
    }
  }
})

test('carried on with on either side: nothing goes back on the other', async () => {
  for (const t of TITLES) {
    const sam = server('jellyfin')
    const w = world(sam)
    w.nuvioData.progress.push(t.on(40 * MIN))
    await w.pass(2)
    // A little past the spot it was given, short of its last tenth.
    sam.held.set(t.item, { positionMs: FIT + 500, playedAt: w.at - MIN })
    await w.pass(2)
    assert.equal(w.nuvioData.progress[0].position, 40 * MIN)
    assert.equal(sam.held.get(t.item).positionMs, FIT + 500)
    // Further on the longer one: there is no further to go here.
    w.nuvioData.progress[0] = t.on(50 * MIN, w.at - MIN)
    await w.pass(2)
    assert.equal(sam.held.get(t.item).positionMs, FIT + 500)
    assert.equal(w.nuvioData.progress[0].position, 50 * MIN)
    assert.deepEqual([sam.calls.length, w.moves.length, w.nuvioData.watched.length], [1, 1, 0])
  }
})

// ------------------------------------------------------------ the writer

const read = (s) => ADAPTERS.jellyfin.read(s.provider, null)
const show = (changes) => ({ key: 'tt5', id: 'tt5', type: 'series', name: 'Show', changes })
const stop = (season, episode, position = 40 * MIN) => ({ season, episode, position, duration: LONG, at: AT })

test('undo takes back the spot that was set, to where it was', async () => {
  const s = server('jellyfin', { rows: { tt1: { positionMs: 5 * MIN } } })
  const item = { key: 'tt1', id: 'tt1', type: 'movie', changes: { resume: { position: 40 * MIN, duration: LONG, at: AT } } }
  const { undo, skipped } = await ADAPTERS.jellyfin.write(s.provider, await read(s), [item, show({ resume: stop(1, 2) })], { now: NOW })
  assert.deepEqual(skipped, [])
  assert.deepEqual(undo.positions, [{ itemId: 'tt1', before: 5 * MIN, set: FIT }, { itemId: 'tt5/1/2', before: 0, set: FIT }])
  assert.deepEqual(await ADAPTERS.jellyfin.undo(s.provider, undo), { restored: 2, kept: 0, failed: 0, remaining: { played: [], positions: [] } })
  assert.equal(s.held.get('tt1').positionMs, 5 * MIN)
})

test('a special is placed the same way, and left alone once it is there', async () => {
  const s = server('jellyfin')
  const item = show({ resume: stop(0, 1) })
  const first = await ADAPTERS.jellyfin.write(s.provider, await read(s), [item], { now: NOW })
  assert.deepEqual([s.calls, first.skipped], [[['pos', 'tt5/0/1', FIT, AT]], []])
  const held = await read(s)
  const again = await ADAPTERS.jellyfin.write(s.provider, held, [item], { now: NOW })
  assert.deepEqual([s.calls.length, again.skipped, again.undo.positions], [1, ['tt5'], []])
  const kept = await ADAPTERS.jellyfin.kept(s.provider, held, item)
  assert.equal(kept.outcome, 'there')
  assert.deepEqual([kept.has.resume.position, kept.has.resume.duration], [FIT, SHORT])
  // Not as far in there: it still copies.
  s.held.set('tt5/0/1', { positionMs: 5 * MIN })
  assert.equal(await ADAPTERS.jellyfin.kept(s.provider, await read(s), item), null)
})

test('one only seconds long is left alone: no spot in it is worth keeping', async () => {
  for (const length of [1000, 2000, 6000]) {
    const s = server('jellyfin', { length })
    const r = await ADAPTERS.jellyfin.write(s.provider, await read(s), [{ key: 'tt1', id: 'tt1', type: 'movie', changes: { resume: { position: 40 * MIN, duration: LONG, at: AT } } }, show({ resume: stop(1, 2) })], { now: NOW })
    assert.deepEqual([s.calls, r.skipped.sort(), r.failed], [[], ['tt1', 'tt5'], []])
  }
})

test('the spot is there already: the episodes that come with it are still marked, and only then is it a write', async () => {
  const s = server('jellyfin', { rows: { 'tt5/1/2': { positionMs: FIT } } })
  const r = await ADAPTERS.jellyfin.write(s.provider, await read(s), [show({ addEpisodes: [{ season: 1, episode: 1, at: AT }], resume: stop(1, 2) })], { now: NOW })
  assert.deepEqual([s.calls, r.skipped], [[['played', 'tt5/1/1', AT]], []])
  // An episode it doesn't list is planned again on every pass: nothing was written.
  const u = server('jellyfin', { rows: { 'tt5/1/2': { positionMs: FIT } } })
  const none = await ADAPTERS.jellyfin.write(u.provider, await read(u), [show({ addEpisodes: [{ season: 1, episode: 9, at: AT }], resume: stop(1, 2) })], { now: NOW })
  assert.deepEqual([u.calls, none.skipped, none.unlisted], [[], ['tt5'], [{ key: 'tt5', ep: '1:9' }]])
})

// ------------------------------------------------------------ the Copy page

test('Copy page: a title goes to the last spot it can hold, and is then listed as already there', async () => {
  for (const kind of KINDS) {
    for (const t of TITLES) {
      const sam = server(kind)
      const w = world(sam)
      w.nuvioData.progress.push(t.on(40 * MIN))
      const body = { from: 'nuvio:1', to: 'Sam|jellyfin' }
      const before = await watchCopy.preview(w.prisma, w.deps, 'acc', 'u1', body)
      assert.deepEqual(before.items.map((i) => i.outcome), ['copy'])
      const job = await watchCopy.run(w.prisma, w.deps, 'acc', 'u1', body)
      assert.deepEqual([job.state, job.done, job.failed], ['done', 1, 0])
      assert.deepEqual(sam.calls, [['pos', t.item, FIT, AT]])
      assert.equal(JSON.parse(w.runs[0].undo).positions[0].set, FIT)
      const after = await watchCopy.preview(w.prisma, w.deps, 'acc', 'u1', body)
      assert.deepEqual(after.items.map((i) => [i.outcome, i.to.text]), [['there', t === FILM ? 'Stopped · 3 min left' : 'S1 E2 · 3 min left']], `${kind} ${t.name}`)
      assert.equal(after.totals.copy, 0)
    }
  }
})

test('Copy page: stopped in another episode, or with episodes to bring, it still copies', async () => {
  const s = server('jellyfin', { rows: { 'tt5/1/2': { positionMs: FIT } } })
  const held = await read(s)
  assert.equal(await ADAPTERS.jellyfin.kept(s.provider, held, show({ resume: stop(1, 3) })), null)
  assert.equal(await ADAPTERS.jellyfin.kept(s.provider, held, show({ resume: stop(2, 2) })), null)
  assert.equal(await ADAPTERS.jellyfin.kept(s.provider, held, show({ addEpisodes: [{ season: 1, episode: 1, at: AT }], resume: stop(1, 2) })), null)
  assert.equal((await ADAPTERS.jellyfin.kept(s.provider, held, show({ resume: stop(1, 2) }))).outcome, 'there')
  // Not as far in there yet.
  const less = server('jellyfin', { rows: { 'tt5/1/2': { positionMs: 5 * MIN } } })
  assert.equal(await ADAPTERS.jellyfin.kept(less.provider, await read(less), show({ resume: stop(1, 2) })), null)
  // Matched by hand: the title goes by the id picked, not by the name it is listed under.
  assert.equal((await ADAPTERS.jellyfin.kept(s.provider, held, { ...show({ resume: stop(1, 2) }), key: 'name:show' })).outcome, 'there')
})

test('Copy page: a special further in on a server that gives no length is said by the length it came with', async () => {
  const s = server('jellyfin', { length: 0, rows: { 'tt5/0/1': { positionMs: 50 * MIN } } })
  const kept = await ADAPTERS.jellyfin.kept(s.provider, await read(s), show({ resume: stop(0, 1) }))
  assert.equal(kept.outcome, 'further')
  assert.deepEqual([kept.has.resume.position, kept.has.resume.duration], [50 * MIN, LONG])
})
