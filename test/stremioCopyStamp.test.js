// What a copy into Stremio stamps on a library item (_mtime). Stremio orders
// Continue Watching by that stamp, and its devices take the server's copy of an
// item only when the stamp is a whole second or more past their own
// (stremio-core, plan_sync_with_api). So a copy carries when the title was
// really watched - it does not jump in front of what was played in Stremio
// since - and is never stamped where a device would refuse it.
const test = require('node:test')
const assert = require('node:assert/strict')
const { ADAPTERS, forgetForTests } = require('../server/utils/watchCopy/adapters')

const SHOW = 'tt25274446'
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-21T20:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const videos = Array.from({ length: 4 }, (_, i) => ({ id: `${SHOW}:1:${i + 1}`, season: 1, episode: i + 1, released: '2020-01-01T00:00:00.000Z' }))
const fetch = async () => ({ ok: true, json: async () => ({ meta: { videos } }) })

// Stremio's own rule for taking the server's copy over the one a device holds.
const deviceTakes = (held, served) => Math.floor(Date.parse(held) / 1000) < Math.floor(Date.parse(served) / 1000)

function account(library = []) {
  const puts = []
  return {
    library,
    puts,
    provider: {
      getLibrary: async () => library,
      addLibraryItem: async (changes) => {
        puts.push(...changes)
        for (const c of changes) { const i = library.findIndex((x) => x._id === c._id); if (i >= 0) library[i] = c; else library.push(c) }
      },
    },
  }
}
const film = (id, mtime, state = {}) => ({ _id: id, type: 'movie', name: id, removed: false, temp: false, _mtime: mtime, state: { timeOffset: 0, duration: 0, lastWatched: null, ...state } })
const resume = (id, at, position = 600000) => ({ key: id, id, type: 'movie', name: id, changes: { resume: { position, duration: 6000000, at } } })

async function copy(a, items, now = NOW) {
  forgetForTests()
  const read = await ADAPTERS.stremio.read(a.provider, null, { fetch })
  const held = new Map(a.library.map((x) => [x._id, x._mtime]))
  const result = await ADAPTERS.stremio.write(a.provider, read, items, { fetch, now })
  return { result, held, stamp: (id) => a.library.find((x) => x._id === id)?._mtime }
}

test('a title new to Stremio is stamped with when it was really watched', async () => {
  const a = account()
  const at = NOW - 3 * DAY
  const { stamp } = await copy(a, [resume('tt1', at)])
  assert.equal(stamp('tt1'), iso(at))
  assert.equal(a.library[0].state.lastWatched, iso(at))
  assert.equal(a.library[0].state.timeOffset, 600000)
})

test('titles copied together keep the order they were watched in, behind what was played in Stremio since', async () => {
  const a = account([film('ttOwn', iso(NOW - DAY), { timeOffset: 5, lastWatched: iso(NOW - DAY) })])
  const { stamp } = await copy(a, [resume('ttOld', NOW - 9 * DAY), resume('ttNew', NOW - 2 * DAY), resume('ttMid', NOW - 5 * DAY)])
  const row = [...a.library].sort((x, y) => Date.parse(y._mtime) - Date.parse(x._mtime)).map((x) => x._id)
  assert.deepEqual(row, ['ttOwn', 'ttNew', 'ttMid', 'ttOld'])
  for (const id of ['ttOld', 'ttNew', 'ttMid']) assert.notEqual(stamp(id), iso(NOW), `${id} is not stamped with the time of the copy`)
})

test('watched after the item there was last saved: its real time, which every device takes', async () => {
  const a = account([film('tt1', iso(NOW - 6 * DAY), { timeOffset: 1000, lastWatched: iso(NOW - 6 * DAY) })])
  const at = NOW - 2 * DAY + 345
  const { stamp, held } = await copy(a, [resume('tt1', at)])
  assert.equal(stamp('tt1'), iso(at))
  assert.ok(deviceTakes(held.get('tt1'), stamp('tt1')))
})

test('watched before the item there was last saved: one whole second past that save, so it keeps its place and is still taken', async () => {
  const saved = Date.parse('2026-12-20T10:15:30.700Z')
  const a = account([film('tt1', iso(saved), { timeOffset: 1000, lastWatched: iso(saved) }), film('ttNext', iso(saved + 5000), { timeOffset: 5 })])
  const { stamp, held } = await copy(a, [{ key: 'tt1', id: 'tt1', type: 'movie', name: 'tt1', changes: { markWatched: { at: saved - 30 * DAY } } }])
  assert.equal(stamp('tt1'), '2026-12-20T10:15:31.000Z')
  assert.ok(deviceTakes(held.get('tt1'), stamp('tt1')))
  assert.ok(Date.parse(stamp('tt1')) < Date.parse(stamp('ttNext')), 'it did not pass the title saved after it')
})

test('watched in the same second as the save there, a moment later: still a whole second on', async () => {
  const saved = Date.parse('2026-12-20T10:15:30.100Z')
  const a = account([film('tt1', iso(saved), { timeOffset: 1000 })])
  const { stamp, held } = await copy(a, [resume('tt1', saved + 500)])
  assert.equal(stamp('tt1'), '2026-12-20T10:15:31.000Z')
  assert.ok(deviceTakes(held.get('tt1'), stamp('tt1')))
})

test('every copy over an item already there is one a device holding that item takes', async () => {
  for (const savedAgo of [0, 400, 999, 1000, 61000, 40 * DAY]) {
    for (const watchedAgo of [0, 1, 500, 1500, 3 * DAY, 400 * DAY]) {
      const a = account([film('tt1', iso(NOW - savedAgo), { timeOffset: 1000 })])
      const { stamp, held } = await copy(a, [resume('tt1', NOW - watchedAgo)])
      assert.ok(deviceTakes(held.get('tt1'), stamp('tt1')), `saved ${savedAgo} ms ago, watched ${watchedAgo} ms ago: ${held.get('tt1')} -> ${stamp('tt1')}`)
    }
  }
})

test('an item there stamped ahead of this clock is still passed, or the copy would never reach that device', async () => {
  const ahead = Date.parse('2026-12-21T20:07:12.250Z')
  const a = account([film('tt1', iso(ahead), { timeOffset: 1000 })])
  const { stamp, held } = await copy(a, [resume('tt1', NOW - DAY)])
  assert.equal(stamp('tt1'), '2026-12-21T20:07:13.000Z')
  assert.ok(deviceTakes(held.get('tt1'), stamp('tt1')))
})

test('no date for it, or a date ahead of this clock: the time of the copy, as before', async () => {
  const a = account()
  const { stamp } = await copy(a, [resume('ttUndated', 0), resume('ttAhead', NOW + DAY)])
  assert.equal(stamp('ttUndated'), iso(NOW))
  assert.equal(stamp('ttAhead'), iso(NOW))
})

test('added to the library with nothing watched: the time of the copy, as before', async () => {
  const a = account([film('ttThere', iso(NOW - 50 * DAY), { timeOffset: 0 })])
  a.library[0].removed = true
  const add = (id) => ({ key: id, id, type: 'movie', name: id, changes: { addLibrary: true } })
  const { stamp } = await copy(a, [add('ttThere'), add('ttFresh')])
  assert.equal(stamp('ttThere'), iso(NOW))
  assert.equal(stamp('ttFresh'), iso(NOW))
  assert.equal(a.library.find((x) => x._id === 'ttThere').removed, false)
})

test('a resume point that comes with a library add keeps its real time', async () => {
  const a = account()
  const at = NOW - 4 * DAY
  const { stamp } = await copy(a, [{ key: 'tt1', id: 'tt1', type: 'movie', name: 'tt1', changes: { addLibrary: true, resume: { position: 600000, duration: 6000000, at } } }])
  assert.equal(stamp('tt1'), iso(at))
  assert.equal(a.library[0].removed, false)
})

test('an episode finished elsewhere moves the show on, stamped with when it was finished', async () => {
  const stopped = NOW - 6 * DAY
  const finished = NOW - 2 * DAY
  const a = account([{ _id: SHOW, type: 'series', name: 'Show', removed: false, temp: false, _mtime: iso(stopped), state: { timeOffset: 600000, duration: 2400000, video_id: `${SHOW}:1:2`, season: 1, episode: 2, watched: null, lastWatched: iso(stopped) } }])
  const { stamp, held } = await copy(a, [{ key: SHOW, id: SHOW, type: 'series', name: 'Show', changes: { addEpisodes: [{ season: 1, episode: 2, at: finished }] } }])
  assert.equal(a.library[0].state.video_id, `${SHOW}:1:3`)
  assert.equal(a.library[0].state.timeOffset, 1)
  assert.equal(stamp(SHOW), iso(finished))
  assert.ok(deviceTakes(held.get(SHOW), stamp(SHOW)))
})

test('a change with no date of its own leaves the title where it was', async () => {
  const saved = Date.parse('2026-12-01T08:00:00.000Z')
  const a = account([{ _id: SHOW, type: 'series', name: 'Show', removed: false, temp: false, _mtime: iso(saved), state: { timeOffset: 600000, duration: 2400000, video_id: `${SHOW}:1:1`, season: 1, episode: 1, watched: null, lastWatched: iso(saved) } }])
  const { stamp, held } = await copy(a, [{ key: SHOW, id: SHOW, type: 'series', name: 'Show', changes: { addEpisodes: [{ season: 1, episode: 4, at: 0 }] } }])
  assert.equal(stamp(SHOW), '2026-12-01T08:00:01.000Z')
  assert.ok(deviceTakes(held.get(SHOW), stamp(SHOW)))
})

test('an item whose stamp cannot be read is written as a new one would be', async () => {
  const a = account([film('tt1', 'not a date', { timeOffset: 1000 })])
  const at = NOW - DAY
  const { stamp } = await copy(a, [resume('tt1', at)])
  assert.equal(stamp('tt1'), iso(at))
})

test('what the copy reports as its own carries the stamp it wrote', async () => {
  const a = account([film('tt1', iso(NOW - 6 * DAY), { timeOffset: 1000 })])
  const { result, stamp } = await copy(a, [resume('tt1', NOW - 2 * DAY), resume('tt2', NOW - 3 * DAY)])
  assert.deepEqual(result.own, [{ id: 'tt1', mtime: stamp('tt1') }, { id: 'tt2', mtime: stamp('tt2') }])
  assert.deepEqual(result.undo.items.map((u) => u.mtime), [stamp('tt1'), stamp('tt2')])
})

test('undo is stamped one second past the copy, so devices take it and the title stays where it was', async () => {
  const saved = NOW - 6 * DAY
  const a = account([film('tt1', iso(saved), { timeOffset: 1000, lastWatched: iso(saved) })])
  const at = Date.parse('2026-12-19T09:30:15.400Z')
  const { result, stamp } = await copy(a, [resume('tt1', at), resume('ttMade', at - DAY)])
  const copied = { tt1: stamp('tt1'), ttMade: stamp('ttMade') }
  const undone = await ADAPTERS.stremio.undo(a.provider, result.undo, { now: NOW + DAY })
  assert.equal(undone.restored, 2)
  assert.equal(stamp('tt1'), '2026-12-19T09:30:16.000Z')
  assert.equal(a.library.find((x) => x._id === 'tt1').state.timeOffset, 1000, 'back as it was')
  assert.equal(a.library.find((x) => x._id === 'ttMade').type, 'other', 'the item the copy made is one every Stremio app skips')
  for (const id of ['tt1', 'ttMade']) assert.ok(deviceTakes(copied[id], stamp(id)), `${id}: a device holding the copy takes the undo`)
})

test('undo still leaves alone a title saved in Stremio after the copy', async () => {
  const a = account()
  const { result } = await copy(a, [resume('tt1', NOW - 2 * DAY)])
  a.library[0] = { ...a.library[0], _mtime: iso(NOW + 60000), state: { ...a.library[0].state, timeOffset: 900000 } }
  const undone = await ADAPTERS.stremio.undo(a.provider, result.undo, { now: NOW + DAY })
  assert.deepEqual(undone, { restored: 0, kept: 1 })
})
