// utils/anilist.js: once AniList says "too many requests", nothing more is
// sent until the wait it asked for is over - the list import included.
const test = require('node:test')
const assert = require('node:assert/strict')

const ok = (data) => new Response(JSON.stringify({ data }), { status: 200 })
const tooMany = (headers = {}) => new Response(JSON.stringify({ errors: [{ message: 'Too Many Requests.' }] }), { status: 429, headers })

function setup(t, answer) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url) => { sent.push(String(url)); return answer(sent.length) })
  delete require.cache[require.resolve('../server/utils/anilist')]
  return { sent, anilist: require('../server/utils/anilist') }
}

test('waits as long as AniList asks, then carries on', async (t) => {
  const { sent, anilist } = setup(t, (n) => (n === 1 ? tooMany({ 'retry-after': '40' }) : ok({ Media: { id: 2 } })))
  assert.equal(await anilist.getAnimeById(1), null)
  assert.equal(await anilist.getAnimeById(2), null)
  t.mock.timers.tick(39_000)
  assert.equal(await anilist.getAnimeById(2), null)
  assert.equal(sent.length, 1)
  assert.equal(anilist.getServiceStatus().available, false)

  t.mock.timers.tick(2_000)
  assert.deepEqual(await anilist.getAnimeById(2), { id: 2 })
  assert.equal(sent.length, 2)
  assert.equal(anilist.getServiceStatus().available, true)
})

test('a minute when it does not say how long', async (t) => {
  const { sent, anilist } = setup(t, () => tooMany())
  await anilist.getAnimeById(1)
  t.mock.timers.tick(59_000)
  await anilist.getAnimeById(1)
  assert.equal(sent.length, 1)
  t.mock.timers.tick(2_000)
  await anilist.getAnimeById(1)
  assert.equal(sent.length, 2)
})

test('the list import shares the pause, both ways', async (t) => {
  const { sent, anilist } = setup(t, () => tooMany({ 'retry-after': '30' }))
  const { importFromAniList } = require('../server/utils/listImport')
  const run = () => importFromAniList('https://anilist.co/user/someone/animelist', 'key')
  await assert.rejects(run(), /too many requests/)
  assert.equal(await anilist.getAnimeById(1), null)
  await assert.rejects(run(), /too many requests/)
  assert.equal(sent.length, 1)
})

test('any other failure pauses nothing', async (t) => {
  const { sent, anilist } = setup(t, (n) => (n === 1 ? new Response('{}', { status: 500 }) : ok({ Media: { id: 1 } })))
  assert.equal(await anilist.getAnimeById(1), null)
  assert.deepEqual(await anilist.getAnimeById(1), { id: 1 })
  assert.equal(sent.length, 2)
})
