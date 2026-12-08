// Signing in again returns you to your page - but only to a page inside the
// right side of SlickSync. One table of cases runs against the server's copy
// (server/utils/safeNextPath.js) and the client's (client/lib/safeNextPath.ts,
// compiled on the fly; skipped where the client's dependencies are not installed).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const impls = { server: require('../server/utils/safeNextPath').safeNextPath }
try {
  const ts = require(path.join(__dirname, '../client/node_modules/typescript'))
  const src = fs.readFileSync(path.join(__dirname, '../client/lib/safeNextPath.ts'), 'utf8')
  const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const m = { exports: {} }
  new Function('module', 'exports', out)(m, m.exports)
  impls.client = m.exports.safeNextPath
} catch { /* client not installed here */ }

// [input, area, expected]
const CASES = [
  // kept
  ['/users/abc', 'admin', '/users/abc'],
  ['/vault', 'admin', '/vault'],
  ['/activity?tab=live&x=1', 'admin', '/activity?tab=live&x=1'],
  ['/users', 'admin', '/users'],
  ['/user', 'user', '/user'],
  ['/user/activity', 'user', '/user/activity'],
  ['/user/settings?tab=a', 'user', '/user/settings?tab=a'],
  // outside links and tricks
  ['//evil.com', 'admin', null],
  ['//evil.com/x', 'user', null],
  ['/\\evil.com', 'admin', null],
  ['/\\/evil.com', 'admin', null],
  ['\\\\evil.com', 'admin', null],
  ['https://x', 'admin', null],
  ['http://x/users', 'admin', null],
  ['javascript:alert(1)', 'admin', null],
  ['evil.com', 'admin', null],
  ['users/abc', 'admin', null],
  ['', 'admin', null],
  ['/%2F%2Fevil.com', 'admin', null],
  ['/%2f/evil.com', 'admin', null],
  ['/%5Cevil.com', 'admin', null],
  ['/users/%5Cx', 'admin', null],
  ['/users\\x', 'admin', null],
  ['/users/%0d%0aSet-Cookie:x', 'admin', null],
  ['/users\n/x', 'admin', null],
  ['/users/%', 'admin', null],
  // the sign-in pages themselves and pages with no sign-in behind them
  ['/login', 'admin', null],
  ['/login?next=/users', 'admin', null],
  ['/login/', 'user', null],
  ['/LOGIN', 'admin', null],
  ['/register', 'admin', null],
  ['/superadmin', 'admin', null],
  ['/invite/ABC', 'admin', null],
  ['/u/some-slug', 'admin', null],
  ['/api/auth/me', 'admin', null],
  ['/_next/static/x.js', 'admin', null],
  // admin and member areas stay apart
  ['/user', 'admin', null],
  ['/user/activity', 'admin', null],
  ['/users/abc', 'user', null],
  ['/', 'user', null],
  ['/vault', 'user', null],
  // a path that climbs out is judged where it lands
  ['/user/../login', 'user', null],
  ['/users/../user/x', 'admin', null],
  // not a string
  [undefined, 'admin', null],
  [null, 'admin', null],
  [['/users'], 'admin', null],
]

for (const [name, fn] of Object.entries(impls)) {
  test(`${name}: next-page paths only accept pages inside the right side of the app`, () => {
    for (const [input, area, expected] of CASES) {
      assert.equal(fn(input, area), expected, `${JSON.stringify(input)} for ${area}`)
    }
    assert.equal(fn('/users/abc'), '/users/abc') // admin is the default
    assert.equal(fn('/x'.repeat(600), 'admin'), null) // absurdly long
  })
}
