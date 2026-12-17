// The poster proxy's recent-source buffers are released: by age, and by a total byte budget.
const test = require('node:test')
const assert = require('node:assert/strict')
const { rememberSource, recentSources } = require('../server/utils/imageCacheCore')

test('a run of large sources does not hold more than the byte budget', () => {
  recentSources.clear()
  for (let i = 0; i < 64; i++) rememberSource(`http://x.example/${i}`, Buffer.alloc(10 * 1024 * 1024))
  let total = 0
  for (const h of recentSources.values()) total += h.buf.length
  assert.ok(total <= 48 * 1024 * 1024, `held ${total} bytes`)
  assert.ok(recentSources.has('http://x.example/63'), 'the newest is kept')
})

test('aged entries are dropped when another source arrives', (t) => {
  recentSources.clear()
  rememberSource('http://old.example/a', Buffer.alloc(10))
  recentSources.get('http://old.example/a').at -= 61 * 1000
  rememberSource('http://new.example/b', Buffer.alloc(10))
  assert.equal(recentSources.has('http://old.example/a'), false)
  assert.equal(recentSources.has('http://new.example/b'), true)
  recentSources.clear()
})

test('the count bound still holds', () => {
  recentSources.clear()
  for (let i = 0; i < 100; i++) rememberSource(`http://c.example/${i}`, Buffer.alloc(10))
  assert.equal(recentSources.size, 64)
  recentSources.clear()
})
