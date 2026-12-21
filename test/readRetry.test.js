// A page read that fails on a connection blip, a 502/503/504, or the reverse
// proxy's plain "404 page not found" (a private instance while its container is
// recreated) tries again; nothing that changes anything is ever sent twice.
// The helper is cut out of client/lib/api.ts and compiled here (skipped where
// the client's dependencies are not installed).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

let fetchWithReadRetry
let calls
let script
try {
  const ts = require(path.join(__dirname, '../client/node_modules/typescript'))
  const src = fs.readFileSync(path.join(__dirname, '../client/lib/api.ts'), 'utf8')
  const start = src.indexOf('const READ_RETRY_DELAYS_MS')
  const end = src.indexOf('// Helper to get CSRF token')
  assert.ok(start > 0 && end > start, 'retry helper not found in api.ts')
  const body = src.slice(start, end).replace('[1000, 3000]', '[5, 10]')
  const js = ts.transpileModule(body + '\nmodule.exports = { fetchWithReadRetry };', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const m = { exports: {} }
  new Function('module', 'exports', 'fetch', 'navigator', js)(m, m.exports, (...a) => { calls++; return script(...a) }, { onLine: true })
  fetchWithReadRetry = m.exports.fetchWithReadRetry
} catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e }

const t = fetchWithReadRetry ? test : test.skip
const text404 = () => new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
const run = (...answers) => { calls = 0; let i = 0; script = async () => { const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return a() } }

t('a network blip on a read is tried again and fills in', async () => {
  run(new TypeError('Failed to fetch'), () => new Response('{"ok":1}', { status: 200 }))
  const r = await fetchWithReadRetry('/x', {}, 'GET')
  assert.equal(r.status, 200)
  assert.equal(calls, 2)
})

t('502, 503, 504 and the proxy 404 are tried again; the last answer is what the caller sees', async () => {
  for (const status of [502, 503, 504]) {
    run(() => new Response('bad', { status }), () => new Response('{}', { status: 200 }))
    assert.equal((await fetchWithReadRetry('/x', {}, 'GET')).status, 200)
  }
  run(text404, text404, () => new Response('{}', { status: 200 }))
  assert.equal((await fetchWithReadRetry('/x', {}, 'GET')).status, 200)
  assert.equal(calls, 3)
  run(text404)
  const r = await fetchWithReadRetry('/x', {}, 'HEAD')
  assert.equal(r.status, 404)
  assert.equal(calls, 3) // first try + two retries, then it gives up
})

t('SlickSync’s own answers are never retried: JSON 404, 401, 403, 400, 500, success', async () => {
  const own = [
    () => new Response('{"error":"Not found"}', { status: 404, headers: { 'content-type': 'application/json' } }),
    () => new Response('<pre>Cannot GET /x</pre>', { status: 404, headers: { 'content-type': 'text/html' } }),
    () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } }),
    () => new Response('{}', { status: 403 }),
    () => new Response('{}', { status: 400 }),
    () => new Response('{}', { status: 500 }),
    () => new Response('{}', { status: 200 }),
  ]
  for (const make of own) {
    run(make)
    await fetchWithReadRetry('/x', {}, 'GET')
    assert.equal(calls, 1)
  }
})

t('SlickSync’s own 502, 503 and 504 are answers too: said once, not asked again', async () => {
  for (const status of [502, 503, 504]) {
    run(() => new Response('{"message":"That sign-in has expired"}', { status, headers: { 'content-type': 'application/json; charset=utf-8' } }))
    const r = await fetchWithReadRetry('/x', {}, 'GET')
    assert.equal(r.status, status)
    assert.equal((await r.json()).message, 'That sign-in has expired')
    assert.equal(calls, 1)
  }
  // A proxy's page with the same status still is a blip.
  run(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }), () => new Response('{}', { status: 200 }))
  assert.equal((await fetchWithReadRetry('/x', {}, 'GET')).status, 200)
  assert.equal(calls, 2)
  run(() => new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } }), () => new Response('{}', { status: 200 }))
  assert.equal((await fetchWithReadRetry('/x', {}, 'GET')).status, 200)
  assert.equal(calls, 2)
})

t('writes are never sent twice', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    run(new TypeError('Failed to fetch'))
    await assert.rejects(fetchWithReadRetry('/x', {}, method))
    assert.equal(calls, 1)
    run(() => new Response('bad', { status: 503 }))
    assert.equal((await fetchWithReadRetry('/x', {}, method)).status, 503)
    assert.equal(calls, 1)
  }
})

t('a read that keeps failing gives up after two retries with the original error', async () => {
  const boom = new TypeError('Failed to fetch')
  run(boom)
  await assert.rejects(fetchWithReadRetry('/x', {}, 'GET'), (e) => e === boom)
  assert.equal(calls, 3)
})

t('an abort stops it: no retry after the caller gave up', async () => {
  const ac = new AbortController()
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  run(abort)
  ac.abort()
  await assert.rejects(fetchWithReadRetry('/x', { signal: ac.signal }, 'GET'), (e) => e === abort)
  assert.equal(calls, 1)
  // aborted while waiting between tries
  const ac2 = new AbortController()
  calls = 0
  script = async () => { setTimeout(() => ac2.abort(), 1); throw new TypeError('Failed to fetch') }
  await assert.rejects(fetchWithReadRetry('/x', { signal: ac2.signal }, 'GET'))
  assert.equal(calls, 1)
})
