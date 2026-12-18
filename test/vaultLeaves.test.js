// Every way a Vault key can leave SlickSync is written in its History and
// limited: another check address, a recovery kit, a move code.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-signing-secret-not-for-use'
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'unit-test-encryption-key-not-for-use-0123456789'

const checkers = require('../server/utils/vaultCheckers')
const kitModule = require('../server/utils/disasterRecoveryKit')
const va = require('../server/utils/vaultAccess')

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const PASS = 'a long enough phrase'

// One account, its Vault, and what was written: saves, History lines, bell rows.
function setup(t, { entries = [], sync = {}, buildConfigExportPayload } = {}) {
  va.resetRevealSlots()
  const logs = [], saves = [], bell = []
  const prisma = {
    vaultEntry: {
      findFirst: async ({ where }) => entries.find((e) => (where.id ? e.id === where.id : e.category === where.category)) || null,
      findMany: async () => entries.map((e) => ({ ...e })),
      update: async ({ where, data }) => { saves.push(data); return Object.assign(entries.find((e) => e.id === where.id), data) },
    },
    vaultAccessLog: {
      create: async ({ data }) => { logs.push(data) },
      createMany: async ({ data }) => { logs.push(...data) },
      deleteMany: async () => ({ count: 0 }),
    },
    appAccount: { findUnique: async () => ({ id: 'acc', sync }), update: async () => ({}) },
    notification: { create: async ({ data }) => { bell.push(data); return data } },
  }
  const getAccountId = () => 'acc', encrypt = (s) => s, decrypt = (s) => s
  const app = express()
  app.use(express.json())
  app.use('/vault', require('../server/routes/vault')({ prisma, getAccountId, encrypt, decrypt }))
  app.use('/settings', require('../server/routes/settings')({ prisma, INSTANCE_TYPE: 'private', getAccountId, encrypt, decrypt }))
  app.use('/migration', require('../server/routes/migration')({ prisma, decrypt, buildConfigExportPayload }))
  let base
  const ready = new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${s.address().port}`; resolve(s) }) })
  t.after(async () => { const s = await ready; s.closeAllConnections?.(); await new Promise((done) => s.close(done)) })
  const call = async (method, path, body) => {
    await ready
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'user-agent': CHROME }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: res.status, body: await res.json() }
  }
  return { call, logs, saves, bell, entries }
}

// The kit itself is built elsewhere (it exports the whole config over HTTP).
function stubKit(t, build) {
  const real = kitModule.buildKit
  kitModule.buildKit = build
  t.after(() => { kitModule.buildKit = real })
}
const okKit = async (_p, _a, passphrase) => {
  if (String(passphrase || '').length < kitModule.MIN_PASSPHRASE_LENGTH) throw new Error('Passphrase must be at least 12 characters')
  return { salt: 's', payload: 'p', counts: { vaultEntries: 2 } }
}
const settle = () => new Promise((r) => setTimeout(r, 30))

test('a new address is noticed in every field a check can read it from, and only the host is kept', () => {
  const was = { url: 'https://a.example.com/api/', form: 'x' }
  assert.equal(va.newCheckAddress(was, { url: 'https://a.example.com/api', form: 'y' }), null, 'a slash or another field is no new address')
  assert.equal(va.newCheckAddress(JSON.stringify(was), was), null, 'stored text and the form compare the same')
  assert.deepEqual(va.newCheckAddress(was, { url: 'https://user:hunter2@b.example.com:8443/x?apikey=123' }), { host: 'b.example.com:8443' })
  assert.deepEqual(va.newCheckAddress(was, { url: 'https://a.example.com/other' }), { host: 'a.example.com' }, 'another path on the same host counts')
  assert.deepEqual(va.newCheckAddress(was, { ...was, host: 'c.example.com', port: 563 }), { host: 'c.example.com:563' }, 'a second address beside the old one counts')
  assert.deepEqual(va.newCheckAddress({ host: 'n.example.com', port: 563 }, { host: 'n.example.com', port: 8000 }), { host: 'n.example.com:8000' })
  assert.deepEqual(va.newCheckAddress(null, { baseUrl: 'https://ai.example.com/v1' }), { host: 'ai.example.com' })
  assert.equal(va.newCheckAddress(was, null), null, 'taking the address away sends the key nowhere')
  assert.equal(va.newCheckAddress('{broken', {}), null)
})

test('changing the address a key is checked at leaves a line; other edits do not', async (t) => {
  const { call, logs, saves } = setup(t, { entries: [{ id: 'e1', name: 'Key', category: 'custom', testType: 'generic_http', encryptedSecret: 'k', testConfig: JSON.stringify({ url: 'https://api.example.com/v1' }) }] })
  assert.equal((await call('PUT', '/vault/e1', { name: 'Renamed', testConfig: { url: 'https://api.example.com/v1' } })).status, 200)
  assert.equal(logs.length, 0)
  assert.equal((await call('PUT', '/vault/e1', { testConfig: { url: 'https://other.example.net/take?token=abc' } })).status, 200)
  assert.deepEqual(logs.map((l) => [l.entryId, l.action, l.result, l.device]), [['e1', 'address', 'other.example.net', 'Chrome on Windows']])
  assert.equal(saves.length, 2)
})

test('past the limit the new address is refused and not saved', async (t) => {
  const { call, logs, saves } = setup(t, { entries: [{ id: 'e1', name: 'Key', category: 'custom', encryptedSecret: 'k', testConfig: null }] })
  for (let i = 0; i < va.REVEAL_LIMIT; i++) va.takeRevealSlot('acc')
  const r = await call('PUT', '/vault/e1', { testConfig: { url: 'https://other.example.net' } })
  assert.equal(r.status, 429)
  assert.equal(r.body.error, va.ADDRESS_LIMIT_MESSAGE)
  assert.equal(saves.length + logs.length, 0)
  assert.equal((await call('PUT', '/vault/e1', { name: 'Still editable' })).status, 200)
})

test('the AI Services key: saving another address, or listing models there with the stored key, is the same', async (t) => {
  const real = checkers.fetchAiModels
  const sentTo = []
  checkers.fetchAiModels = async (base, key) => { sentTo.push([base, key]); return { ok: true, json: async () => ({ data: [{ id: 'm' }] }) } }
  t.after(() => { checkers.fetchAiModels = real })
  const { call, logs, saves } = setup(t, { entries: [{ id: 'ai', name: 'AI Services', category: 'ai', isActive: true, encryptedSecret: require('../server/utils/encryption').encrypt('stored-key', {}), testConfig: JSON.stringify({ baseUrl: 'https://ai.example.com/v1' }) }] })
  const list = (body) => call('POST', '/settings/account-ai-services/list-models', body)
  assert.equal((await list({ baseUrl: 'https://ai.example.com/v1' })).status, 200)
  assert.equal((await list({ baseUrl: 'https://mine.example.net/v1', apiKey: 'typed-now' })).status, 200)
  assert.equal(logs.length, 0, 'its own address, or a key typed just now, is nothing new')
  assert.equal((await list({ baseUrl: 'https://mine.example.net/v1' })).status, 200)
  assert.deepEqual(logs.map((l) => [l.entryId, l.action, l.result]), [['ai', 'address', 'mine.example.net']])
  assert.deepEqual(sentTo.map((s) => s[1]), ['stored-key', 'typed-now', 'stored-key'])
  for (let i = 0; i < va.REVEAL_LIMIT; i++) va.takeRevealSlot('acc')
  const before = sentTo.length
  assert.equal((await list({ baseUrl: 'https://mine.example.net/v1' })).status, 429)
  assert.equal((await call('PUT', '/settings/account-ai-services', { baseUrl: 'https://mine.example.net/v1' })).status, 429)
  assert.equal(sentTo.length, before, 'the key went nowhere')
  assert.equal(saves.length, 0)
})

test('a recovery kit is written on every key and announced; the fourth in an hour is refused', async (t) => {
  stubKit(t, okKit)
  const { call, logs, bell } = setup(t, { sync: { notifyOnVault: true }, entries: [{ id: 'e1', encryptedSecret: 'a' }, { id: 'e2', encryptedSecret: 'b' }] })
  const save = (passphrase) => call('POST', '/settings/disaster-recovery-kit/export', { passphrase })
  for (let i = 0; i < 5; i++) assert.equal((await save('short')).status, 400)
  assert.equal(logs.length, 0, 'a passphrase that is too short saves nothing and uses nothing up')
  assert.equal((await save(PASS)).status, 200)
  assert.deepEqual(logs.map((l) => [l.entryId, l.action, l.device]), [['e1', 'kit', 'Chrome on Windows'], ['e2', 'kit', 'Chrome on Windows']])
  await settle()
  assert.equal(bell.length, 1)
  assert.equal(bell[0].title, 'Recovery kit saved')
  assert.match(bell[0].body, /^Every Vault key is in it\. Chrome on Windows, 127\.0\.0\.1$/)
  assert.equal((await save(PASS)).status, 200)
  assert.equal((await save(PASS)).status, 200)
  const fourth = await save(PASS)
  assert.equal(fourth.status, 429)
  assert.equal(fourth.body.message, 'You’ve saved 3 recovery kits in the last hour. Wait a while, then try again.')
  assert.equal(logs.length, 6)
  assert.equal(va.takeKitSlot('someone-else'), true, 'another account is not held up')
})

test('a kit that could not be built does not count, and says nothing', async (t) => {
  stubKit(t, async () => { throw new Error('Failed to build config export') })
  const { call, logs, bell } = setup(t, { sync: { notifyOnVault: true }, entries: [{ id: 'e1', encryptedSecret: 'a' }] })
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/settings/disaster-recovery-kit/export', { passphrase: PASS })).status, 400)
  await settle()
  assert.equal(logs.length + bell.length, 0)
})

test('no notice with Vault notifications off, or with an empty Vault', async (t) => {
  stubKit(t, okKit)
  const off = setup(t, { sync: {}, entries: [{ id: 'e1', encryptedSecret: 'a' }] })
  assert.equal((await off.call('POST', '/settings/disaster-recovery-kit/export', { passphrase: PASS })).status, 200)
  await settle()
  assert.equal(off.logs.length, 1, 'History is kept either way')
  assert.equal(off.bell.length, 0)
  const empty = setup(t, { sync: { notifyOnVault: true } })
  assert.equal((await empty.call('POST', '/settings/disaster-recovery-kit/export', { passphrase: PASS })).status, 200)
  await settle()
  assert.equal(empty.bell.length, 0)
})

test('a move code is written down when it is used, with the new server’s address; after three in an hour the next is refused', async (t) => {
  stubKit(t, okKit)
  const { call, logs, bell } = setup(t, { sync: { notifyOnVault: true, publicBaseUrl: 'https://old.example.com' }, entries: [{ id: 'e1', encryptedSecret: 'a' }] })
  const offer = () => call('POST', '/settings/migration/offer')
  const made = await offer()
  assert.equal(made.status, 200)
  await settle()
  assert.equal(logs.length + bell.length, 0, 'making a code sends nothing yet')
  const { t: token } = JSON.parse(Buffer.from(made.body.code.split('.')[1], 'base64url').toString())
  assert.equal((await call('GET', `/migration/bundle?token=${token}`)).status, 200)
  assert.deepEqual(logs.map((l) => [l.entryId, l.action, l.device, l.ip]), [['e1', 'sent', null, '127.0.0.1']])
  await settle()
  assert.deepEqual([bell[0].title, bell[0].body], ['Vault sent to a new server', 'Every key in it, with a move code, to 127.0.0.1'])
  assert.equal((await call('GET', `/migration/bundle?token=${token}`)).status, 404, 'a used code gives nothing')
  assert.equal(logs.length, 1)
  // Codes that never reached this server (it could not be reached) took nothing.
  const codes = []
  for (let i = 0; i < 6; i++) { const r = await offer(); assert.equal(r.status, 200); codes.push(JSON.parse(Buffer.from(r.body.code.split('.')[1], 'base64url').toString()).t) }
  assert.equal((await call('GET', `/migration/bundle?token=${codes[0]}`)).status, 200)
  assert.equal((await call('GET', `/migration/bundle?token=${codes[1]}`)).status, 200)
  const fourth = await call('GET', `/migration/bundle?token=${codes[2]}`)
  assert.equal(fourth.status, 429)
  assert.equal(fourth.body.error, 'You’ve used 3 move codes in the last hour. Wait a while, then try again.')
  assert.equal(logs.length, 3, 'the refused one took no keys')
  assert.equal((await call('GET', `/migration/bundle?token=${codes[2]}`)).status, 429, 'and was not used up')
  const next = await offer()
  assert.equal(next.status, 429)
  assert.equal(next.body.message, 'You’ve used 3 move codes in the last hour. Wait a while, then try again.')
})

test('a move that fails while the old server packs the keys does not count', async (t) => {
  let broken = true
  stubKit(t, async (...a) => { if (broken) throw new Error('disk'); return okKit(...a) })
  const { call, logs } = setup(t, { sync: { publicBaseUrl: 'https://old.example.com' }, entries: [{ id: 'e1', encryptedSecret: 'a' }] })
  const go = async () => {
    const made = await call('POST', '/settings/migration/offer')
    if (made.status !== 200) return made.status
    return (await call('GET', `/migration/bundle?token=${JSON.parse(Buffer.from(made.body.code.split('.')[1], 'base64url').toString()).t}`)).status
  }
  for (let i = 0; i < 4; i++) assert.equal(await go(), 500)
  broken = false
  assert.equal(await go(), 200)
  assert.equal(logs.length, 1)
})

test('a move code works on an instance with a login: nothing is asked of a route that needs a session', async (t) => {
  const asked = []
  const { call } = setup(t, {
    sync: { publicBaseUrl: 'https://old.example.com' }, entries: [{ id: 'e1', name: 'Key', encryptedSecret: 'a' }],
    buildConfigExportPayload: async (req) => { asked.push(req.appAccountId); return { users: [], groups: [], addons: [] } },
  })
  const { body } = await call('POST', '/settings/migration/offer')
  const { t: token, k: passphrase } = JSON.parse(Buffer.from(body.code.split('.')[1], 'base64url').toString())
  const got = await call('GET', `/migration/bundle?token=${token}`)
  assert.equal(got.status, 200)
  assert.deepEqual(asked, ['acc'])
  const { scryptKey, aesGcmDecrypt } = require('../server/utils/encryption')
  const bundle = JSON.parse(aesGcmDecrypt(await scryptKey(passphrase, Buffer.from(got.body.kit.salt, 'base64')), got.body.kit.payload))
  assert.equal(bundle.vault[0].secret, 'a')
  assert.deepEqual(bundle.config, { users: [], groups: [], addons: [] })
})
