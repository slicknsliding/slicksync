// One poster fetch has a deadline and a size cap, so it cannot stall the monthly pass.
const test = require('node:test')
const assert = require('node:assert/strict')
const dns = require('node:dns').promises
const config = require('../server/utils/config')
const { fetchPosterTile } = require('../server/utils/posterMosaic')

const realFetch = global.fetch
const configuredType = config.INSTANCE_TYPE
function setup(t, body) {
  config.INSTANCE_TYPE = 'public'
  const lookup = dns.lookup
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  global.fetch = () => Promise.resolve(new Response(body, { headers: { 'content-type': 'image/png' } }))
  t.after(() => { config.INSTANCE_TYPE = configuredType; dns.lookup = lookup; global.fetch = realFetch })
}

test('a poster body that stalls is given up on at the deadline', async (t) => {
  setup(t, new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)) } }))
  const started = Date.now()
  assert.equal(await fetchPosterTile('https://posters.example/a.png', { timeoutMs: 200 }), null)
  assert.ok(Date.now() - started < 3000)
})

test('an endless poster body is cut at the size cap', async (t) => {
  let pulls = 0
  const chunk = new Uint8Array(1024 * 1024)
  setup(t, new ReadableStream({ pull(c) { pulls++; c.enqueue(chunk) } }))
  assert.equal(await fetchPosterTile('https://posters.example/b.png'), null)
  assert.ok(pulls < 40, `pulled ${pulls}`)
})
