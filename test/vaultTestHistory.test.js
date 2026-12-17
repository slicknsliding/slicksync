// A Test on a Vault key is listed in its History and counts toward the show/copy limit.
const test = require('node:test')
const assert = require('node:assert/strict')

// Stand in for the real checkers so the Test route answers what we say.
const checkersPath = require.resolve('../server/utils/vaultCheckers')
const realCheckers = require(checkersPath)
let nextResult = { ok: true, message: 'OK (200)' }
require.cache[checkersPath].exports = {
  ...realCheckers,
  runCheck: async () => nextResult,
  effectiveTestType: () => 'custom_http',
  storableExpiry: () => null,
}
const va = require('../server/utils/vaultAccess')
const makeRouter = require('../server/routes/vault')

function setup(entry) {
  const logs = []
  const prisma = {
    vaultEntry: { findFirst: async () => entry, update: async () => ({}) },
    vaultAccessLog: { create: async ({ data }) => { logs.push(data) }, deleteMany: async () => ({ count: 0 }) },
  }
  const router = makeRouter({ prisma, getAccountId: () => 'acc', encrypt: (s) => s, decrypt: (s) => s })
  const layer = router.stack.find((l) => l.route?.path === '/:id/test' && l.route.methods.post)
  const handler = layer.route.stack[0].handle
  const run = async () => {
    const out = {}
    const res = { status(c) { out.status = c; return this }, json(b) { out.body = b; return this } }
    await handler({ params: { id: 'e1' }, headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' }, ip: '192.0.2.7', body: {} }, res)
    return out
  }
  return { logs, run }
}

test('the result code reads ok, rejected with the code, or unknown', () => {
  assert.equal(va.testResultCode({ ok: true, message: 'OK (200)' }), 'ok')
  assert.equal(va.testResultCode({ ok: false, message: 'Unexpected status 403' }), 'rejected:403')
  assert.equal(va.testResultCode({ ok: false, message: 'Connection refused' }), 'rejected')
  assert.equal(va.testResultCode({ ok: null, message: 'x' }), 'unknown')
})

test('a Test is recorded with its result, device and address', async () => {
  va.resetRevealSlots()
  const { logs, run } = setup({ id: 'e1', category: 'debrid', encryptedSecret: 's', testConfig: null })
  nextResult = { ok: true, message: 'OK (200)' }
  await run()
  nextResult = { ok: false, message: 'Unexpected status 403' }
  await run()
  assert.deepEqual(logs.map((l) => [l.action, l.result, l.device, l.ip]), [
    ['tested', 'ok', 'Chrome on Windows', '192.0.2.7'],
    ['tested', 'rejected:403', 'Chrome on Windows', '192.0.2.7'],
  ])
})

test('a Test counts toward the limit and is refused with the same message as Show', async () => {
  va.resetRevealSlots()
  const { logs, run } = setup({ id: 'e1', category: 'debrid', encryptedSecret: 's', testConfig: null })
  nextResult = { ok: true, message: 'OK (200)' }
  for (let i = 0; i < va.REVEAL_LIMIT; i++) assert.equal((await run()).status, undefined)
  const refused = await run()
  assert.equal(refused.status, 429)
  assert.equal(refused.body.error, va.LIMIT_MESSAGE)
  assert.equal(logs.length, va.REVEAL_LIMIT, 'a refused Test is not listed')
  va.resetRevealSlots()
})

test('a note is never tested, listed or counted', async () => {
  va.resetRevealSlots()
  const { logs, run } = setup({ id: 'e1', category: 'note', encryptedSecret: 's' })
  const out = await run()
  assert.equal(out.body.ok, null)
  assert.equal(logs.length, 0)
  for (let i = 0; i < va.REVEAL_LIMIT; i++) assert.equal(va.takeRevealSlot('acc'), true)
  va.resetRevealSlots()
})

test('History hands the result back', async () => {
  const prisma = { vaultAccessLog: { findMany: async () => [{ id: '1', at: new Date(), action: 'tested', device: 'd', ip: 'i', result: 'rejected:403' }, { id: '2', at: new Date(), action: 'shown', device: null, ip: null }] } }
  const rows = await va.listVaultHistory(prisma, { accountId: 'acc', entryId: 'e1' })
  assert.equal(rows[0].result, 'rejected:403')
  assert.equal(rows[1].result, null)
})
