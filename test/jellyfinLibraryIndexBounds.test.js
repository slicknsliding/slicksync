const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const config = require('../server/utils/config')
const { libraryIndex } = require('../server/utils/jellyfinServerCollections')

// A household install talks to its own server; this one is a real local /Items endpoint that
// either answers every page with 500 fresh IMDb ids (never a short page) or serves a fixed library.
const configuredType = config.INSTANCE_TYPE
let server
let base
const state = { calls: 0, endless: false, ids: [] }

test.before(async () => {
  config.INSTANCE_TYPE = 'private'
  server = http.createServer((req, res) => {
    state.calls++
    const u = new URL(req.url, 'http://x')
    const start = Number(u.searchParams.get('StartIndex') || 0)
    const items = state.endless
      ? Array.from({ length: 500 }, (_, i) => ({ Id: `i${start + i}`, ProviderIds: { Imdb: `tt${start + i + 1}` } }))
      : state.ids.slice(start, start + 500).map((id) => ({ Id: `j${id}`, ProviderIds: { Imdb: id } }))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ Items: items }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
test.after(() => { config.INSTANCE_TYPE = configuredType; server.close() })

const session = (accountId, userId = 'u1') => ({ person: { accountId }, base, userId, token: 't', deviceId: 'd' })
const serve = (opts) => { Object.assign(state, { calls: 0, endless: false, ids: [] }, opts) }

test('a server that never ends a page is read only up to the cap', async () => {
  serve({ endless: true })
  const map = await libraryIndex(session('acc-a'), { key: 'endless' }, { fresh: true })
  assert.ok(map.size <= 50000)
  assert.ok(state.calls <= 101, `read ${state.calls} pages`)
})

test('the cached index is per account, not shared by server key', async () => {
  serve({ ids: ['tt1', 'tt2'] })
  const a = await libraryIndex(session('acc-a'), { key: 'same-id' })
  assert.equal(a.size, 2)
  serve({ ids: ['tt9'] })
  const b = await libraryIndex(session('acc-b'), { key: 'same-id' })
  assert.deepEqual([...b.keys()], ['tt9'])
  assert.equal(state.calls, 1)
  // the first account still gets its own cached copy
  serve({ ids: [] })
  const a2 = await libraryIndex(session('acc-a'), { key: 'same-id' })
  assert.equal(a2.size, 2)
  assert.equal(state.calls, 0)
})
