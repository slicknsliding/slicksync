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

// Over plain http a browser sends no Sec-Fetch-Site, and some reverse proxies
// hand on a Host without the port, or their own: the app's pages must not be
// taken for another site there.
test('the app works behind a proxy that changes the Host', () => {
  const behind = [
    { host: 'localhost:4000', 'x-forwarded-host': 'nas.lan', origin: 'http://nas.lan:8080' },
    { host: 'localhost:4000', 'x-forwarded-host': '127.0.0.1:3000', origin: 'http://slick.example.com' },
    { host: 'localhost:4000', 'x-forwarded-host': 'slick.example.com', origin: 'https://slick.example.com:8443' },
  ]
  for (const headers of behind) {
    assert.equal(run('POST', '/api/users', { ...headers, 'content-type': 'application/json' }).nextCalled, true)
    assert.equal(run('POST', '/api/avatars/upload', { ...headers, 'content-type': 'multipart/form-data; boundary=x', 'x-slicksync-app': '1' }).nextCalled, true)
  }
})

test('what another site can send without asking first is still refused there', () => {
  for (const type of ['multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', 'text/plain', 'text/plain; application/json', undefined]) {
    const r = run('POST', '/api/public-auth/config-import', { origin: 'https://evil.example', ...(type ? { 'content-type': type } : {}) })
    assert.equal(r.nextCalled, false, String(type))
  }
  assert.equal(run('POST', '/api/users', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', 'content-type': 'application/json', 'x-slicksync-app': '1' }).nextCalled, false)
})

test('routes outside /api and the exempt list are untouched', () => {
  assert.equal(run('POST', '/trax/x', { 'sec-fetch-site': 'cross-site' }).nextCalled, true)
  assert.equal(run('POST', '/stream/x', { origin: 'https://evil.example' }).nextCalled, true)
  assert.equal(run('POST', '/api/ext/account', { 'sec-fetch-site': 'cross-site' }).nextCalled, true)
})
