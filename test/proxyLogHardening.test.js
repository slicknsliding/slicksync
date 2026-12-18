const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyloghard-'))
process.env.LOG_DIR = dir
const { logProxyRequest, PROXY_LOG_FILE } = require('../server/utils/proxyLogger')
const proxy = require('../server/routes/proxy')
const stream = require('../server/routes/streamProxy')

const forged = { ip: '10.0.0.5', get: (h) => ({ 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8', 'cf-connecting-ip': '9.9.9.9' })[h.toLowerCase()] }

test('both getClientIp helpers use req.ip only', () => {
  assert.equal(proxy._test.getClientIp(forged), '10.0.0.5')
  assert.equal(stream.getClientIp(forged), '10.0.0.5')
})

test('behind Cloudflare the log shows the visitor, not Cloudflare\'s server', () => {
  const asked = (ip, cf) => ({ ip, headers: { 'cf-connecting-ip': cf, 'x-forwarded-for': '1.2.3.4' }, get: () => null })
  assert.equal(proxy._test.getClientIp(asked('172.70.1.2', '203.0.113.9')), '203.0.113.9')
  assert.equal(stream.getClientIp(asked('172.70.1.2', '203.0.113.9')), '203.0.113.9')
  assert.equal(stream.getClientIp(asked('198.51.100.7', '203.0.113.9')), '198.51.100.7', 'the header alone is not believed')
})

test('log fields are capped', async () => {
  logProxyRequest({ addon: { name: 'x' }, path: 'p'.repeat(20000), url: 'u'.repeat(20000), ip: 'i'.repeat(500), method: 'GET' })
  await new Promise((r) => setTimeout(r, 100))
  const e = JSON.parse(fs.readFileSync(PROXY_LOG_FILE, 'utf8').trim().split('\n').pop())
  assert.ok(e.path.length <= 500 && e.url.length <= 1000 && e.ip.length <= 64)
})

test('a Host header cannot expand replacement patterns', () => {
  const out = proxy._test.rewriteUrls('{"u":"https://secret.example.com/tok/stream"}', 'https://secret.example.com/tok', 'http://x$&.evil', 'abc')
  assert.ok(!out.includes('secret.example.com'))
  assert.ok(out.includes('http://x$&.evil/proxy/abc'))
})
