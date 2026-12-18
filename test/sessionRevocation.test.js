// A password, sign-in or second-step change ends every earlier session of the
// account: the account row carries a session version, tokens carry the one
// they were made under, and the gate compares them. Tokens made before the
// field existed carry none and stay valid until the first bump.
const test = require('node:test')
const assert = require('node:assert/strict')

const SECRET = 'unit-test-signing-secret-not-for-use'
process.env.JWT_SECRET = SECRET
process.env.ENCRYPTION_KEY = 'unit-test-encryption-key-not-for-use-0123456789'
delete process.env.INSTANCE_TYPE
delete process.env.INSTANCE

const { createAuthGate } = require('../server/middleware/auth')
const { pathIsAllowlisted, extractBearerToken, parseCookies, cookieName, issueAccessToken, issueRefreshToken, randomCsrfToken, bumpSessionVersion } = require('../server/utils/auth')
const jwt = require('jsonwebtoken')

function gateFor(row) {
  const prisma = { appAccount: { findUnique: async () => row } }
  return createAuthGate({ INSTANCE_TYPE: 'public', PRIVATE_AUTH_ENABLED: false, JWT_SECRET: SECRET, pathIsAllowlisted, parseCookies, cookieName, extractBearerToken, issueAccessToken, randomCsrfToken, isProdEnv: () => false, prisma })
}

async function through(gate, cookies) {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
  const req = { method: 'GET', path: '/api/groups', headers: { cookie } }
  const res = { statusCode: null, body: null, cookies: [], status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this }, cookie(name, value) { this.cookies.push({ name, value }); return this } }
  let nextCalled = false
  await gate(req, res, () => { nextCalled = true })
  return { req, res, nextCalled }
}

test('tokens from before the field existed stay valid while the version is 0', async () => {
  const gate = gateFor({ id: 'a1', disabled: false })
  assert.equal((await through(gate, { sfm_at: issueAccessToken('a1') })).nextCalled, true)
  const withZero = gateFor({ id: 'a1', disabled: false, sessionVersion: 0 })
  assert.equal((await through(withZero, { sfm_at: issueAccessToken('a1') })).nextCalled, true)
})

test('after a bump, older access and refresh tokens are refused', async () => {
  const gate = gateFor({ id: 'a1', disabled: false, sessionVersion: 1 })
  const oldAt = await through(gate, { sfm_at: issueAccessToken('a1') })
  assert.equal(oldAt.nextCalled, false)
  assert.equal(oldAt.res.statusCode, 401)
  const oldAtVer0 = await through(gate, { sfm_at: issueAccessToken('a1', 0) })
  assert.equal(oldAtVer0.nextCalled, false)
  const oldRt = await through(gate, { sfm_rt: issueRefreshToken('a1') })
  assert.equal(oldRt.nextCalled, false)
  assert.equal(oldRt.res.statusCode, 401)
  assert.equal(oldRt.res.cookies.length, 0)
})

test('tokens made under the current version work, and a renewal keeps the version', async () => {
  const gate = gateFor({ id: 'a1', disabled: false, sessionVersion: 3 })
  assert.equal((await through(gate, { sfm_at: issueAccessToken('a1', 3) })).nextCalled, true)
  const renewed = await through(gate, { sfm_rt: issueRefreshToken('a1', 3) })
  assert.equal(renewed.nextCalled, true)
  const newAt = renewed.res.cookies.find((c) => c.name === 'sfm_at').value
  assert.equal(jwt.verify(newAt, SECRET).sv, 3)
  assert.equal((await through(gate, { sfm_at: issueAccessToken('a1', 2) })).nextCalled, false)
})

test('bumpSessionVersion adds one and returns the new version', async () => {
  const calls = []
  const prisma = { appAccount: { update: async (a) => { calls.push(a); return { sessionVersion: 4 } } } }
  assert.equal(await bumpSessionVersion(prisma, 'a1'), 4)
  assert.deepEqual(calls[0].data, { sessionVersion: { increment: 1 } })
  assert.equal(calls[0].where.id, 'a1')
})
