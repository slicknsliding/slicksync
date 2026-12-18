// Size-limited reads parse what a fetch answer's own json() would.
const test = require('node:test')
const assert = require('node:assert/strict')
const { readJsonBounded, readBounded, parseJsonBytes } = require('../server/utils/boundedBody')

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const answer = (text, { bom = false } = {}) => new Response(Buffer.concat([...(bom ? [BOM] : []), Buffer.from(text)]))

test('a file that starts with a byte-order mark is still JSON', async () => {
  const text = '{"id":"addon","name":"Café"}'
  assert.deepEqual(await answer(text, { bom: true }).json(), JSON.parse(text))
  assert.deepEqual(await readJsonBounded(answer(text, { bom: true })), JSON.parse(text))
  assert.deepEqual(parseJsonBytes(await readBounded(answer(text, { bom: true }), { maxBytes: 1000 })), JSON.parse(text))
  assert.deepEqual(await readJsonBounded(answer(text)), JSON.parse(text))
})

test('what is not JSON, or is too big, is null', async () => {
  assert.equal(await readJsonBounded(answer('<html>')), null)
  assert.equal(await readJsonBounded(answer(JSON.stringify('x'.repeat(100))), { maxBytes: 50 }), null)
})
