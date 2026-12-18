// Turning 2FA on or off ends every other session of the account, the same as
// a password change; the browser that made the change gets fresh cookies and
// stays signed in. Setting up again while 2FA is already on is refused: it
// would let a session alone swap in a new second factor without the old one.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const jwt = require('jsonwebtoken')

const SECRET = 'unit-test-signing-secret-not-for-use'
process.env.JWT_SECRET = SECRET
process.env.ENCRYPTION_KEY = 'unit-test-encryption-key-not-for-use-0123456789'

const { authenticator } = require('otplib')
const twoFactor = require('../server/utils/twoFactor')
const makeSettingsRouter = require('../server/routes/settings')

function fakeAccount(row) {
  const updates = []
  const prisma = {
    appAccount: {
      findUnique: async () => ({ ...row }),
      update: async ({ data }) => {
        updates.push(data)
        if (data.sessionVersion?.increment) row.sessionVersion = (row.sessionVersion || 0) + data.sessionVersion.increment
        else Object.assign(row, data)
        return { ...row }
      },
    },
  }
  return { prisma, row, updates }
}

async function withSettingsRouter(t, prisma) {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => { req.appAccountId = 'acc'; next() })
  app.use('/settings', makeSettingsRouter({ prisma, INSTANCE_TYPE: 'public', getAccountId: () => 'acc' }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }))
  const base = `http://127.0.0.1:${server.address().port}/settings`
  return async (path, body) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0])
    return { status: res.status, body: await res.json(), cookies }
  }
}

function versionIn(cookies, name) {
  const pair = cookies.find((c) => c.startsWith(`${name}=`))
  return pair ? jwt.verify(pair.slice(name.length + 1), SECRET).sv : undefined
}

test('turning 2FA on ends other sessions and keeps this browser signed in', async (t) => {
  const { prisma, row } = fakeAccount({ id: 'acc', twoFactorEnabled: false, sessionVersion: 2 })
  const call = await withSettingsRouter(t, prisma)
  const secret = authenticator.generateSecret()
  const r = await call('/account-2fa/enable', { secret, code: authenticator.generate(secret) })
  assert.equal(r.status, 200)
  assert.equal(r.body.enabled, true)
  assert.equal(row.sessionVersion, 3, 'the version moved on, so older tokens are refused')
  assert.equal(versionIn(r.cookies, 'sfm_at'), 3, 'this browser got a token at the new version')
  assert.equal(versionIn(r.cookies, 'sfm_rt'), 3)
})

test('setting up again while 2FA is on is refused and changes nothing', async (t) => {
  const oldSecret = authenticator.generateSecret()
  const stored = twoFactor.encryptSecret('acc', oldSecret)
  const { prisma, row, updates } = fakeAccount({ id: 'acc', twoFactorEnabled: true, twoFactorSecret: stored, sessionVersion: 1 })
  const call = await withSettingsRouter(t, prisma)
  const newSecret = authenticator.generateSecret()
  const r = await call('/account-2fa/enable', { secret: newSecret, code: authenticator.generate(newSecret) })
  assert.equal(r.status, 409)
  assert.equal(updates.length, 0)
  assert.equal(row.twoFactorSecret, stored, 'the second factor already set up stays')
  assert.equal(row.sessionVersion, 1)
})

test('turning 2FA off ends other sessions too', async (t) => {
  const secret = authenticator.generateSecret()
  const { prisma, row } = fakeAccount({ id: 'acc', twoFactorEnabled: true, twoFactorSecret: twoFactor.encryptSecret('acc', secret), twoFactorBackupCodes: '[]', sessionVersion: 4 })
  const call = await withSettingsRouter(t, prisma)
  const r = await call('/account-2fa/disable', { code: authenticator.generate(secret) })
  assert.equal(r.status, 200)
  assert.equal(r.body.enabled, false)
  assert.equal(row.sessionVersion, 5)
  assert.equal(versionIn(r.cookies, 'sfm_at'), 5)
})
