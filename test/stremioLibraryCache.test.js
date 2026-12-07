// Stremio library delta reads: the merged copy must equal a full read.
const test = require('node:test')
const assert = require('node:assert/strict')
const cache = require('../server/utils/stremioLibraryCache')

// A fake Stremio account: items change, appear and vanish.
function fakeAccount() {
  const db = new Map()
  const calls = { full: 0, meta: 0, byIds: [], metaFails: false, metaShape: null, idsFail: false }
  let t = 1000
  const api = {
    calls,
    put(id, extra = {}) { t += 1000; db.set(id, { _id: id, name: id, _mtime: new Date(t).toISOString(), ...extra, _t: t }) },
    remove(id) { db.delete(id) },
    provider: {
      type: 'stremio',
      libraryCacheId: 'k1',
      async getLibrary() { calls.full++; return [...db.values()].map((x) => ({ ...x })) },
      async getLibraryMeta() {
        calls.meta++
        if (calls.metaFails) throw new Error('boom')
        if (calls.metaShape !== null) return calls.metaShape
        return [...db.values()].map((x) => [x._id, x._t])
      },
      async getLibraryItems(ids) {
        if (calls.idsFail) throw new Error('boom')
        calls.byIds.push(ids)
        return ids.filter((i) => db.has(i)).map((i) => ({ ...db.get(i) }))
      },
    },
  }
  return api
}
const byId = (a) => [...a].sort((x, y) => (x._id < y._id ? -1 : 1))
async function same(acct, key, now) {
  const got = await cache.readLibrary(key, acct.provider, now)
  assert.deepEqual(byId(got), byId(await acct.provider.getLibrary()))
  acct.calls.full-- // the comparison read is not the cache's
  return got
}

test('first read is full, later reads fetch only changed ids', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a'); a.put('b'); a.put('c')
  await same(a, 'u', 0)
  assert.equal(a.calls.full, 1)
  assert.equal(a.calls.byIds.length, 0)
  a.put('b', { progress: 5 })
  await same(a, 'u', 60_000)
  assert.equal(a.calls.full, 1)
  assert.deepEqual(a.calls.byIds, [['b']])
  a.put('d')
  await same(a, 'u', 120_000)
  assert.deepEqual(a.calls.byIds, [['b'], ['d']])
  await same(a, 'u', 180_000) // nothing changed: nothing fetched
  assert.equal(a.calls.byIds.length, 2)
})

test('a removed title disappears', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a'); a.put('b')
  await same(a, 'u', 0)
  a.remove('a')
  const got = await same(a, 'u', 60_000)
  assert.deepEqual(got.map((x) => x._id), ['b'])
  assert.equal(a.calls.full, 1)
})

test('meta failure or surprise shapes fall back to a full read', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a'); a.put('b')
  await same(a, 'u', 0)
  a.put('a', { x: 1 })
  a.calls.metaFails = true
  await same(a, 'u', 60_000)
  assert.equal(a.calls.full, 2)
  a.calls.metaFails = false
  for (const shape of [{ weird: 1 }, 'x', [['a']], [[1, 2]], []]) {
    a.calls.metaShape = shape
    const before = a.calls.full
    await same(a, 'u', 120_000)
    assert.equal(a.calls.full, before + 1, JSON.stringify(shape))
  }
  a.calls.metaShape = null
  a.calls.idsFail = true
  a.put('b', { y: 2 })
  const before = a.calls.full
  await same(a, 'u', 180_000)
  assert.equal(a.calls.full, before + 1)
})

test('a full read still happens on the safety-net interval', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a')
  await same(a, 'u', 0)
  await same(a, 'u', cache.FULL_READ_EVERY_MS - 1)
  assert.equal(a.calls.full, 1)
  await same(a, 'u', cache.FULL_READ_EVERY_MS)
  assert.equal(a.calls.full, 2)
})

test('a different sign-in never gets another key\'s copy; idle copies are dropped', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a')
  await same(a, 'u', 0)
  a.provider.libraryCacheId = 'k2'
  await same(a, 'u', 1000)
  assert.equal(a.calls.full, 2)
  await same(a, 'other', 2000)
  assert.equal(cache._size(), 2)
  await same(a, 'other', cache.IDLE_DROP_MS + 5000)
  assert.equal(cache._size(), 1)
})

test('differential: random edits always equal a full read', async () => {
  cache._reset()
  const a = fakeAccount()
  let seed = 7
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  for (let i = 0; i < 20; i++) a.put('t' + i)
  for (let step = 0; step < 200; step++) {
    for (let k = rnd(4); k > 0; k--) {
      const id = 't' + rnd(30)
      if (rnd(4) === 0) a.remove(id); else a.put(id, { p: step })
    }
    await same(a, 'u', step * 60_000 % (cache.FULL_READ_EVERY_MS * 3))
  }
})

test('a provider without a meta call reads in full', async () => {
  cache._reset()
  const a = fakeAccount(); a.put('a')
  delete a.provider.getLibraryMeta
  await same(a, 'u', 0); await same(a, 'u', 1)
  assert.equal(a.calls.full, 2)
})
