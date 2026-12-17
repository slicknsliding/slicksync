// A private install with no login set still refuses what a web page in the
// operator's browser tries from another site: state-changing requests to the
// app's own /api routes that the browser marks cross-site.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createCsrfGuard } = require('../server/middleware/auth')
const { pathIsAllowlisted, parseCookies, cookieName } = require('../server/utils/auth')

const guard = createCsrfGuard({ INSTANCE_TYPE: 'private', PRIVATE_AUTH_ENABLED: false, pathIsAllowlisted, parseCookies, cookieName })

function run(method, path, headers = {}) {
  const req = { method, path, headers: { host: 'slick.lan:3000', ...headers } }
  const res = { statusCode: null, body: null, status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this } }
  let nextCalled = false
  guard(req, res, () => { nextCalled = true })
  return { res, nextCalled }
}

test('a cross-site browser POST to /api is refused', () => {
  const r = run('POST', '/api/public-auth/config-import', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })
  assert.equal(r.nextCalled, false)
  assert.equal(r.res.statusCode, 403)
})

test('an Origin from another host is refused when no Sec-Fetch-Site is sent', () => {
  assert.equal(run('POST', '/api/users', { origin: 'https://evil.example' }).nextCalled, false)
  assert.equal(run('DELETE', '/api/users/1', { origin: 'http://other.lan:3000' }).nextCalled, false)
})

test('the app\'s own pages, scripts and reads keep working', () => {
  assert.equal(run('POST', '/api/users', { 'sec-fetch-site': 'same-origin', origin: 'http://slick.lan:3000' }).nextCalled, true)
  assert.equal(run('POST', '/api/users', { origin: 'http://slick.lan:3000' }).nextCalled, true)
  assert.equal(run('POST', '/api/users', { origin: 'https://slick.example', 'x-forwarded-host': 'slick.example' }).nextCalled, true)
  assert.equal(run('POST', '/api/users', {}).nextCalled, true)
  assert.equal(run('GET', '/api/users', { 'sec-fetch-site': 'cross-site' }).nextCalled, true)
})

test('routes outside /api and the exempt list are untouched', () => {
  assert.equal(run('POST', '/trax/x', { 'sec-fetch-site': 'cross-site' }).nextCalled, true)
  assert.equal(run('POST', '/stream/x', { origin: 'https://evil.example' }).nextCalled, true)
  assert.equal(run('POST', '/api/ext/account', { 'sec-fetch-site': 'cross-site' }).nextCalled, true)
})
