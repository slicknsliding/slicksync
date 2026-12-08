// Reload All: a few addons at a time, never two at one host, switched-off
// ones skipped, and every addon ends as a result a page can print. Plus the
// Vault key list the addon settings window fills a field from: last four
// characters only, this account only. Made-up addresses and keys only.
const test = require('node:test')
const assert = require('node:assert/strict')
const { runReloadAll, plainReason, catalogNames } = require('../server/utils/reloadAll')

const addon = (id, host, extra = {}) => ({ id, name: `Addon ${id}`, isActive: true, manifestUrl: 'x', url: `https://${host}/${id}/manifest.json`, ...extra })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('runs three at a time and never two at the same host', async () => {
  const addons = [addon('a', 'one.example'), addon('b', 'one.example'), addon('c', 'two.example'), addon('d', 'three.example'), addon('e', 'four.example'), addon('f', 'two.example')]
  let active = 0
  let peak = 0
  const hostsNow = new Map()
  let clash = false
  const { results } = await runReloadAll(addons, async (a) => {
    const host = new URL(a.url).host
    active++; peak = Math.max(peak, active)
    hostsNow.set(host, (hostsNow.get(host) || 0) + 1)
    if (hostsNow.get(host) > 1) clash = true
    await wait(15)
    hostsNow.set(host, hostsNow.get(host) - 1)
    active--
    return { changed: false, diffs: {} }
  })
  assert.equal(results.length, 6)
  assert.ok(peak <= 3 && peak >= 2, `peak was ${peak}`)
  assert.equal(clash, false)
  assert.deepEqual(results.map((r) => r.id), ['a', 'b', 'c', 'd', 'e', 'f'], 'results keep the addons’ order')
})

test('switched-off addons are skipped and counted, not reloaded', async () => {
  const seen = []
  const { results, skipped } = await runReloadAll([addon('a', 'one.example'), addon('b', 'two.example', { isActive: false })], async (a) => { seen.push(a.id); return { changed: false } })
  assert.deepEqual(seen, ['a'])
  assert.equal(results.length, 1)
  assert.equal(skipped, 1)
})

test('changed addons report the catalogs gained and lost by name; failures get a plain reason', async () => {
  const { results, changedIds } = await runReloadAll([addon('a', 'one.example'), addon('b', 'two.example'), addon('c', 'three.example')], async (a) => {
    if (a.id === 'a') return { changed: true, diffs: { addedCatalogs: ['Popular on Netflix (movie)', 'New on Max (series)'], removedCatalogs: ['Calendar (series)'] } }
    if (a.id === 'b') throw new Error('Failed to fetch addon manifest: HTTP 502: Bad Gateway')
    return { changed: false, diffs: { addedCatalogs: [], removedCatalogs: [] } }
  })
  assert.deepEqual(results[0].gained, ['Popular on Netflix', 'New on Max'])
  assert.deepEqual(results[0].lost, ['Calendar'])
  assert.equal(results[1].ok, false)
  assert.equal(results[1].reason, 'it answered with an error')
  assert.equal(results[2].changed, false)
  assert.deepEqual(changedIds, ['a'], 'only an addon that changed counts toward the one sync')
})

test('reasons read plainly', () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  assert.equal(plainReason(new Error(`Failed to fetch addon manifest: ${timeout.message}`)), 'it didn’t answer within 15 seconds')
  assert.equal(plainReason(timeout, 15000), 'it didn’t answer within 15 seconds')
  assert.equal(plainReason(new Error('Failed to fetch addon manifest: fetch failed')), 'it couldn’t be reached')
  // A server that drops the connection before answering (seen live: a Node/Bun server's idle limit).
  assert.equal(plainReason(new Error('Failed to fetch addon manifest: socket hang up')), 'it stopped answering')
  assert.equal(plainReason(new Error('other side closed')), 'it stopped answering')
  assert.equal(plainReason(new Error('Failed to fetch addon manifest: That address points at a private network.')), 'That address points at a private network.')
  assert.deepEqual(catalogNames(['Top (movie)', 'Plain']), ['Top', 'Plain'])
})

test('GET /vault/key-picker gives only this account’s keys, with the last four characters and never the whole key', async () => {
  const router = require('../server/routes/vault')({
    prisma: {
      vaultEntry: {
        findMany: async ({ where }) => {
          assert.equal(where.accountId, 'acct-1', 'scoped to the signed-in account')
          assert.ok(where.category.in.every((c) => !['note', 'stremio', 'nuvio', 'jellyfin', 'iptv', 'aiostreams', 'vpn'].includes(c)))
          return [
            { id: 'k1', name: 'TMDB Main', category: 'metadata', provider: 'TMDb', testType: 'tmdb_key', encryptedSecret: 'enc:abcdef0123456789ff3f9a' },
            { id: 'k2', name: 'Short one', category: 'custom', provider: null, testType: 'manual', encryptedSecret: 'enc:abc123' },
          ]
        },
      },
    },
    getAccountId: () => 'acct-1',
    encrypt: (s) => `enc:${s}`,
    decrypt: (s) => s.replace(/^enc:/, ''),
  })
  const layer = router.stack.find((l) => l.route && l.route.path === '/key-picker')
  assert.ok(layer, 'route exists')
  const idIndex = router.stack.findIndex((l) => l.route && l.route.path === '/:id')
  assert.ok(router.stack.indexOf(layer) < idIndex, 'registered before /:id')
  let body
  await layer.route.stack[0].handle({}, { json: (b) => { body = b }, status() { return this } })
  assert.equal(body.entries[0].tail, 'f3f9a'.slice(-4))
  assert.equal(body.entries[1].tail, '', 'a short key shows no tail')
  assert.ok(!JSON.stringify(body).includes('abcdef0123456789'), 'the key itself is never in the list')
})
