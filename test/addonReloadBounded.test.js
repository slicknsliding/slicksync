// A manifest reload reads the addon's reply with a size cap and a deadline.
const test = require('node:test')
const assert = require('node:assert/strict')
const dns = require('node:dns').promises
const config = require('../server/utils/config')
const { reloadAddon } = require('../server/routes/addons')

const realFetch = global.fetch
const configuredType = config.INSTANCE_TYPE

function setup(t, body) {
  config.INSTANCE_TYPE = 'public'
  const lookup = dns.lookup
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  global.fetch = () => Promise.resolve(new Response(body, { headers: { 'content-type': 'application/json' } }))
  t.after(() => { config.INSTANCE_TYPE = configuredType; dns.lookup = lookup; global.fetch = realFetch })
}

const passthrough = (v) => v
const deps = (extra = {}) => ({
  filterManifestByResources: passthrough, filterManifestByCatalogs: passthrough, encrypt: passthrough, decrypt: passthrough,
  getDecryptedManifestUrl: (a) => a.manifestUrl, manifestHash: () => 'h', silent: true, fresh: true, ...extra,
})
function prismaFor(url) {
  const updates = []
  return {
    updates,
    addon: {
      findFirst: async () => ({ id: 'a1', name: 'X', accountId: 'acc', isActive: true, manifestUrl: url, resources: '[]', catalogs: '[]' }),
      update: async (a) => { updates.push(a); return { id: 'a1', name: 'X', manifestUrl: url, isActive: true } },
    },
  }
}

test('an endless reply is cut at the size cap, not buffered', async (t) => {
  let pulls = 0
  const chunk = new Uint8Array(1024 * 1024).fill(32)
  const body = new ReadableStream({ pull(c) { pulls++; c.enqueue(chunk) } })
  setup(t, body)
  const prisma = prismaFor('https://big.example/manifest.json')
  await assert.rejects(reloadAddon(prisma, () => 'acc', 'a1', {}, deps()), /Failed to fetch addon manifest/)
  assert.ok(pulls < 40, `pulled ${pulls} chunks`)
  assert.deepEqual(prisma.updates, [])
})

test('a reply that stalls forever is given up on at the deadline', async (t) => {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"id":')) } })
  setup(t, body)
  const prisma = prismaFor('https://slow.example/manifest.json')
  const started = Date.now()
  await assert.rejects(reloadAddon(prisma, () => 'acc', 'a1', {}, deps({ timeoutMs: 200 })), /Failed to fetch addon manifest/)
  assert.ok(Date.now() - started < 3000)
})

test('a normal manifest still reloads', async (t) => {
  setup(t, JSON.stringify({ id: 'org.x', name: 'X', version: '1.0.0', resources: ['catalog'], catalogs: [] }))
  const prisma = prismaFor('https://ok.example/manifest.json')
  const r = await reloadAddon(prisma, () => 'acc', 'a1', {}, deps())
  assert.equal(r.success, true)
})
