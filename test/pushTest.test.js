const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const fs = require('fs')
const os = require('os')
const path = require('path')

// The VAPID keys are written under the working directory: use a scratch one,
// and answer for web-push so nothing leaves the machine.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'push-test-'))
process.chdir(scratch)
const sent = []
let behave = () => {}
const webpushPath = require.resolve('web-push')
require.cache[webpushPath] = {
  id: webpushPath, filename: webpushPath, loaded: true,
  exports: {
    generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
    setVapidDetails: () => {},
    sendNotification: async (sub, body) => { sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) }); return behave(sub) },
  },
}
const push = require('../server/utils/pushNotifications')
const makePushRouter = require('../server/routes/push')

const FCM = (n) => `https://fcm.googleapis.com/fcm/send/${n}`
const row = (id, over = {}) => ({ id, accountId: 'A', endpoint: FCM(id), p256dh: 'k', auth: 'a', userAgent: null, label: null, createdAt: new Date(), ...over })

function fakePrisma(rows) {
  return {
    pushSubscription: {
      findMany: async ({ where }) => rows.filter((r) => r.accountId === where.accountId),
      delete: async ({ where }) => { rows.splice(rows.findIndex((r) => r.id === where.id), 1) },
      update: async () => {},
    },
  }
}

async function start(t, rows) {
  const app = express()
  app.use(express.json())
  app.use('/push', makePushRouter({ prisma: fakePrisma(rows), getAccountId: (req) => req.get('x-account') }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}/push/test`
  return (account) => fetch(base, { method: 'POST', headers: { 'x-account': account } })
}

test('a test push answers per device, sends only to this account, and prunes dead ones', async (t) => {
  sent.length = 0
  const rows = [row('one', { label: 'Kitchen' }), row('gone'), row('odd'), row('other', { accountId: 'B' })]
  behave = (sub) => {
    if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 })
    if (sub.endpoint.endsWith('/odd')) throw Object.assign(new Error('busy'), { statusCode: 429 })
  }
  const post = await start(t, rows)
  const res = await post('A')
  assert.equal(res.status, 200)
  const { results } = await res.json()
  assert.deepEqual(results.map((r) => [r.id, r.ok, r.removed]), [['one', true, false], ['gone', false, true], ['odd', false, false]])
  assert.equal(results[0].label, 'Kitchen')
  assert.match(results[1].reason, /^No answer\. It may be switched off, or SlickSync was removed from its Home Screen/)
  assert.match(results[2].reason, /limiting messages/)
  assert.deepEqual(sent.map((s) => s.endpoint).sort(), [FCM('gone'), FCM('odd'), FCM('one')])
  assert.equal(sent[0].body.title, 'Test from SlickSync')
  assert.equal(sent[0].body.body, 'If you can read this, notifications work on this device.')
  // The dead one is gone, the other account's is untouched.
  assert.deepEqual(rows.map((r) => r.id).sort(), ['odd', 'one', 'other'])
})

test('a second test inside 10 seconds is refused, per account', async (t) => {
  sent.length = 0
  behave = () => {}
  const post = await start(t, [row('a1', { accountId: 'RL1' }), row('b1', { accountId: 'RL2' })])
  assert.equal((await post('RL1')).status, 200)
  const again = await post('RL1')
  assert.equal(again.status, 429)
  assert.ok((await again.json()).retryAfter > 0)
  assert.equal((await post('RL2')).status, 200)
})

test('claimTestPush lets the key through again after 10 seconds', () => {
  assert.equal(push.claimTestPush('k', 1000), 0)
  assert.equal(push.claimTestPush('k', 4000), 7)
  assert.equal(push.claimTestPush('k', 11000), 0)
})

test('a person\'s test only reaches their own registrations', async () => {
  sent.length = 0
  behave = () => {}
  const people = [
    { id: 'p1', accountId: 'A', userId: 'u1', endpoint: FCM('mine'), p256dh: 'k', auth: 'a', userAgent: null, label: 'Phone' },
    { id: 'p2', accountId: 'A', userId: 'u2', endpoint: FCM('theirs'), p256dh: 'k', auth: 'a', userAgent: null, label: null },
  ]
  const prisma = { personPushSubscription: {
    findMany: async ({ where }) => people.filter((r) => r.accountId === where.accountId && r.userId === where.userId),
    delete: async () => {}, update: async () => {},
  } }
  const out = await push.sendPushToPerson(prisma, 'A', 'u1', push.TEST_PUSH_TEXT, { detailed: true })
  assert.equal(out.available, true)
  assert.deepEqual(out.results.map((r) => [r.id, r.label, r.ok]), [['p1', 'Phone', true]])
  assert.deepEqual(sent.map((s) => s.endpoint), [FCM('mine')])
  // The old callers still get plain counts.
  assert.deepEqual(await push.sendPushToPerson(prisma, 'A', 'u1', { title: 'x' }), { sent: 1, pruned: 0 })
})
