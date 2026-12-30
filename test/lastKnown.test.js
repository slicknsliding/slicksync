// server/utils/lastKnown.js: the last answer at once, a newer one behind it.
// The Users list's live addon count uses it, so one slow or dead provider
// never holds the page.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createLastKnown } = require('../server/utils/lastKnown')

const HOUR = 60 * 60 * 1000
const make = (extra) => createLastKnown({ freshMs: 60000, keepMs: 6 * HOUR, waitMs: 40, fallback: 0, ...extra })
const settle = () => new Promise((resolve) => setImmediate(resolve))
function clock(t) {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  return (ms) => { now += ms }
}
// A read answered by hand, counting how often it was asked.
function slowRead() {
  const read = () => { read.calls++; return new Promise((resolve, reject) => { read.answer = resolve; read.fail = reject }) }
  read.calls = 0
  return read
}

test('a quick first read is waited for, and kept for its fresh time', async (t) => {
  const pass = clock(t)
  const cache = make()
  let calls = 0
  const read = async () => { calls++; return 7 }
  assert.equal(await cache.get('a', read), 7)
  pass(59000)
  assert.equal(await cache.get('a', read), 7)
  assert.equal(calls, 1)
})

test('an older answer comes back at once and one new read runs behind it', async (t) => {
  const pass = clock(t)
  const cache = make()
  await cache.get('a', async () => 7)
  pass(HOUR)
  const read = slowRead()
  assert.deepEqual(await Promise.all([cache.get('a', read), cache.get('a', read)]), [7, 7])
  assert.equal(await cache.get('a', read), 7)
  assert.equal(read.calls, 1, 'one read at a time')
  read.answer(9)
  await settle()
  assert.equal(await cache.get('a', read), 9)
  assert.equal(read.calls, 1)
})

test('a slow first read gives the fallback, and its answer is there next time', async () => {
  const cache = make()
  const read = slowRead()
  assert.equal(await cache.get('a', read), 0)
  assert.equal(await cache.get('a', read), 0)
  assert.equal(read.calls, 1, 'the second ask joins the read under way')
  read.answer(5)
  await settle()
  assert.equal(await cache.get('a', read), 5)
})

test('a failed read never throws, keeps the last good answer, and waits its turn to try again', async (t) => {
  const pass = clock(t)
  const unhandled = []
  const note = (e) => unhandled.push(e)
  process.on('unhandledRejection', note)
  t.after(() => process.off('unhandledRejection', note))
  const cache = make()
  let calls = 0
  const down = async () => { calls++; throw new Error('down') }
  assert.equal(await cache.get('never', down), 0)
  assert.equal(await cache.get('never', down), 0)
  assert.equal(calls, 1, 'a failure is kept for the fresh time too')

  await cache.get('a', async () => 7)
  pass(61000)
  calls = 0
  assert.equal(await cache.get('a', down), 7)
  await settle()
  assert.equal(await cache.get('a', down), 7)
  assert.equal(calls, 1)
  // Down for longer than an answer is kept: the last good one is let go.
  for (let i = 0; i < 7; i++) { pass(HOUR); await cache.get('a', down); await settle() }
  assert.equal(await cache.get('a', down), 0)
  await settle()
  assert.deepEqual(unhandled, [])
})

test('an answer past its lifetime is not shown, and the number kept is bounded', async (t) => {
  const pass = clock(t)
  const cache = make({ max: 3 })
  await cache.get('a', async () => 7)
  pass(7 * HOUR)
  assert.equal(await cache.get('a', async () => 8), 8)
  for (const k of ['b', 'c', 'd', 'e']) await cache.get(k, async () => 1)
  assert.equal(cache.size(), 3)
})
