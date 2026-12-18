// One configuration that cannot be compared must not end the pass for the people after it.
const test = require('node:test')
const assert = require('node:assert/strict')
const dns = require('node:dns').promises
const aio = require('../server/utils/aiostreamsConfig')

test('the check pass carries on past a configuration whose comparison throws', async (t) => {
  const realFetch = global.fetch
  const lookup = dns.lookup
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const reads = []
  global.fetch = async (url) => {
    reads.push(String(url))
    // Nested far deeper than the hash can recurse.
    const deep = reads.length === 1 ? '['.repeat(4000) + ']'.repeat(4000) : '{}'
    return new Response(JSON.stringify({ success: true, data: { userData: { presets: [], deep: reads.length === 1 ? 'x' : undefined } } }).replace('"x"', deep), { headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { global.fetch = realFetch; dns.lookup = lookup })
  const mk = (id) => ({ id, username: id, accountId: 'acc', jellyfinServerUrl: `https://aio${id}.example/stremio/u/p`, aioConfigId: `uuid-${id}`, aioConfigPassword: 'enc', aioConfigStateJson: null, createdAt: new Date(Number(id)) })
  const prisma = {
    user: { findMany: async () => [mk('1'), mk('2')], update: async () => ({}), findUnique: async () => ({ aioConfigStateJson: null }) },
    aioConfigVersion: {}, notification: {},
  }
  await aio.checkConfigs(prisma, (v) => v).catch(() => {})
  const hosts = new Set(reads.map((u) => new URL(u).host))
  assert.ok(hosts.has('aio2.example'), `reads: ${[...hosts]}`)
})
