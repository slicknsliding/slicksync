// The portal and identity paths: a Jellyfin session ends with
// the person's group membership, a household-only library is not served to
// anyone not proven, push devices are bounded, a household install still
// refuses link-local addresses on typed Jellyfin addresses, a Nuvio sign-in
// picks the row its own account proves, and the anonymous opt-out only deletes
// people whose stored sign-in is the same Stremio account.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const jwt = require('jsonwebtoken')

const stremio = require('../server/utils/stremio')
const stremioClient = require('stremio-api-client')
const accountDeletion = require('../server/utils/accountDeletion')
const nuvioAuth = require('../server/providers/nuvioAuth')
const makePublicLibraryRouter = require('../server/routes/publicLibrary')
const makeInvitationsRouter = require('../server/routes/invitations')

const SECRET = 'hardening-test-secret'
const realFetch = global.fetch

function match(row, where = {}) {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => match(row, w))
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      if ('in' in want) return want.in.includes(row[key])
      if ('contains' in want) return String(row[key] ?? '').includes(want.contains)
    }
    return row[key] === want
  })
}
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row })
function table(rows) {
  let n = 0
  return {
    rows,
    findFirst: async ({ where, select } = {}) => { const r = rows.find((x) => match(x, where)); return r ? pick(r, select) : null },
    findUnique: async ({ where, select } = {}) => {
      const w = where.userId_endpoint ? where.userId_endpoint : where
      const r = rows.find((x) => match(x, w)); return r ? pick(r, select) : null
    },
    findMany: async ({ where, select, orderBy } = {}) => {
      let out = rows.filter((x) => match(x, where))
      if (orderBy?.createdAt === 'asc') out = out.slice().sort((a, b) => a.createdAt - b.createdAt)
      return out.map((r) => pick(r, select))
    },
    update: async ({ where, data, select }) => { const r = rows.find((x) => match(x, where)); Object.assign(r, data); return pick(r, select) },
    upsert: async ({ where, create, update }) => {
      const w = where.userId_endpoint || where
      const r = rows.find((x) => match(x, w))
      if (r) { Object.assign(r, update); return { ...r } }
      const row = { id: `new${++n}`, createdAt: new Date(Date.now() + n), ...create }
      rows.push(row); return { ...row }
    },
    updateMany: async ({ where, data }) => { const hit = rows.filter((x) => match(x, where)); for (const r of hit) Object.assign(r, data); return { count: hit.length } },
    deleteMany: async ({ where }) => {
      const gone = rows.filter((x) => match(x, where))
      for (const g of gone) rows.splice(rows.indexOf(g), 1)
      return { count: gone.length }
    },
  }
}
const person = (id, accountId, extra) => ({
  id, accountId, username: id, email: `${id}@example.com`, isActive: true, providerType: 'stremio', colorIndex: 0,
  activityVisibility: 'private', createdAt: new Date('2026-01-01'), expiresAt: null, apiKey: null, stremioAuthKey: null,
  nuvioRefreshToken: null, nuvioUserId: null, protectedAddons: null, ...extra,
})

async function serve(t, router, mount) {
  const app = express()
  app.use(express.json())
  app.use(mount, router)
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}${mount}`
  return async (method, route, { key, body, query } = {}) => {
    const res = await realFetch(`${base}${route}${query ? `?${new URLSearchParams(query)}` : ''}`, {
      method, headers: { 'content-type': 'application/json', ...(key ? { 'x-stremio-auth': key } : {}) }, body: body ? JSON.stringify(body) : undefined,
    })
    let json = null
    try { json = await res.json() } catch {}
    return { status: res.status, body: json }
  }
}
const portal = (t, prisma, extra = {}) => serve(t, makePublicLibraryRouter({
  prisma, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v,
  getCachedLibrary: () => [{ _id: 'tt1', type: 'movie', name: 'A movie' }], setCachedLibrary: () => {}, JWT_SECRET: SECRET, ...extra,
}), '/api/public-library')
const session = (id, provider) => jwt.sign({ sub: id, provider }, SECRET, { expiresIn: '1h' })

test('a Jellyfin session ends once the person is in no active group', async (t) => {
  const data = {
    user: table([person('jA', 'acc1', { providerType: 'jellyfin', jellyfinToken: 'tok', jellyfinUserId: 'u1' })]),
    group: table([{ id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['jA']) }]),
  }
  const call = await portal(t, data)
  const key = session('jA', 'jellyfin')
  assert.equal((await call('GET', '/user-api-key-status', { key, query: { userId: 'jA' } })).status, 200)
  // A group in another household that lists the same id does not count.
  data.group.rows[0].accountId = 'acc2'
  assert.equal((await call('GET', '/user-api-key-status', { key, query: { userId: 'jA' } })).status, 401)
  assert.equal((await call('POST', '/validate-jellyfin', { key, body: { userId: 'jA' } })).status, 403)
  data.group.rows[0].accountId = 'acc1'
  data.group.rows[0].isActive = false
  assert.equal((await call('GET', '/user-api-key-status', { key, query: { userId: 'jA' } })).status, 401)
  assert.equal((await call('POST', '/validate-jellyfin', { key, body: { userId: 'jA' } })).body.error, 'USER_NOT_IN_GROUP')
})

test('household install: a group saved with no account still counts for its Jellyfin people', async (t) => {
  const data = {
    user: table([person('jH', 'default', { providerType: 'jellyfin', jellyfinToken: 'tok', jellyfinUserId: 'u1' })]),
    group: table([{ id: 'g1', accountId: null, isActive: true, userIds: JSON.stringify(['jH']) }]),
  }
  const call = await portal(t, data)
  const key = session('jH', 'jellyfin')
  assert.equal((await call('GET', '/user-api-key-status', { key, query: { userId: 'jH' } })).status, 200)
  assert.equal((await call('POST', '/validate-jellyfin', { key, body: { userId: 'jH' } })).status, 200)
})

test('a household-only library is not served to a caller who is not proven', async (t) => {
  const data = {
    user: table([
      person('sA', 'acc1', { stremioAuthKey: 'key-a', stremioConnected: true, activityVisibility: 'public' }),
      person('sB', 'acc1', { stremioAuthKey: 'key-b', activityVisibility: 'public' }),
    ]),
    group: table([{ id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['sA', 'sB']) }]),
  }
  const original = stremio.validateStremioAuthKey
  stremio.validateStremioAuthKey = async (k) => ({ user: { _id: `id-${k}`, email: k === 'key-a' ? 'sA@example.com' : 'sB@example.com' }, addons: [] })
  t.after(() => { stremio.validateStremioAuthKey = original })
  const call = await portal(t, data)
  const anon = await call('GET', '/library', { query: { userId: 'sA' } })
  assert.equal(anon.status, 403, 'nobody proven asking')
  const forged = await call('GET', '/library', { query: { userId: 'sA', requestingUserId: 'sB' } })
  assert.notEqual(forged.status, 200, 'an unproven requestingUserId')
})

test('push subscribe: size bounds and a quiet cap that drops the oldest device', async (t) => {
  const data = {
    user: table([person('sA', 'acc1', { providerType: 'jellyfin' })]),
    group: table([{ id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['sA']) }]),
    personPushSubscription: table([]),
  }
  const call = await portal(t, data)
  const key = session('sA', 'jellyfin')
  const sub = (n, extra = {}) => ({ userId: 'sA', subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'p', auth: 'a', ...extra } } })
  assert.equal((await call('POST', '/push/subscribe', { key, body: { userId: 'sA', subscription: { endpoint: `https://fcm.googleapis.com/${'x'.repeat(2000)}`, keys: { p256dh: 'p', auth: 'a' } } } })).status, 400)
  assert.equal((await call('POST', '/push/subscribe', { key, body: sub(0, { auth: 'a'.repeat(500) }) })).status, 400)
  for (let i = 1; i <= 15; i++) assert.equal((await call('POST', '/push/subscribe', { key, body: sub(i) })).status, 200)
  const rows = data.personPushSubscription.rows
  assert.equal(rows.length, 10)
  assert.ok(rows.some((r) => r.endpoint.endsWith('/15')), 'the newest is kept')
  assert.ok(!rows.some((r) => r.endpoint.endsWith('/1')), 'the oldest was dropped')
})

test('a household install refuses link-local typed addresses but keeps its LAN', async (t) => {
  const config = require('../server/utils/config')
  const original = config.INSTANCE_TYPE
  config.INSTANCE_TYPE = 'private'
  const seen = []
  global.fetch = async (url) => { seen.push(String(url)); return new Response('{"ServerName":"x"}', { status: 200 }) }
  t.after(() => { config.INSTANCE_TYPE = original; global.fetch = realFetch })
  const { jfRequest } = require('../server/providers/jellyfinAuth')
  for (const bad of ['http://169.254.169.254', 'http://[fe80::1]:8096', 'http://[::ffff:169.254.169.254]']) {
    await assert.rejects(() => jfRequest(bad, '/System/Info/Public'), (e) => e.status === 400, bad)
  }
  assert.deepEqual(seen, [], 'nothing was sent')
  await jfRequest('http://192.168.1.20:8096', '/System/Info/Public')
  assert.deepEqual(seen, ['http://192.168.1.20:8096/System/Info/Public'])
  // A redirect inward is refused as well.
  global.fetch = async (url) => String(url).startsWith('http://192.168.1.20')
    ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })
    : new Response('{}', { status: 200 })
  await assert.rejects(() => jfRequest('http://192.168.1.20:8096', '/System/Info/Public'), (e) => e.status === 400)
})

test('Nuvio sign-in: with the id shared across households, only a row its own account proves is chosen', async (t) => {
  const data = {
    user: table([
      // Planted first: a tenant's own backend claimed this id.
      person('planted', 'acc9', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'planted-token', createdAt: new Date('2026-01-01') }),
      person('real', 'acc1', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'real-token', createdAt: new Date('2026-02-01') }),
    ]),
    group: table([
      { id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['real']) },
      { id: 'g9', accountId: 'acc9', isActive: true, userIds: JSON.stringify(['planted']) },
    ]),
  }
  const claim = (sub) => ({ access_token: `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`, refresh_token: 'rotated' })
  const originals = { exchange: nuvioAuth.exchangeNuvioTvLogin, refresh: nuvioAuth.refreshNuvioToken }
  nuvioAuth.exchangeNuvioTvLogin = async () => ({ user: { id: 'nuvio-1' }, refreshToken: 'signer-token' })
  let proven = { 'real-token': true }
  nuvioAuth.refreshNuvioToken = async (token) => { if (!proven[token]) throw new Error('bad token'); return claim('nuvio-1') }
  t.after(() => { nuvioAuth.exchangeNuvioTvLogin = originals.exchange; nuvioAuth.refreshNuvioToken = originals.refresh })
  // The route destructures the exchange at require time, so load a fresh router.
  delete require.cache[require.resolve('../server/routes/publicLibrary')]
  const fresh = require('../server/routes/publicLibrary')
  const call = await serve(t, fresh({ prisma: data, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v, getCachedLibrary: () => [], setCachedLibrary: () => {}, JWT_SECRET: SECRET }), '/api/public-library')
  const body = { code: 'c', deviceNonce: 'n', anonToken: 't' }
  const ok = await call('POST', '/authenticate-nuvio', { body })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'real')
  assert.equal(data.user.rows.find((u) => u.id === 'planted').nuvioRefreshToken, 'planted-token', 'the planted row got nothing')
  assert.equal(data.user.rows.find((u) => u.id === 'real').nuvioRefreshToken, 'signer-token')
  // Nothing proven: refused.
  proven = {}
  data.user.rows.find((u) => u.id === 'real').nuvioRefreshToken = 'dead'
  assert.equal((await call('POST', '/authenticate-nuvio', { body })).status, 403)
  assert.equal(data.user.rows.find((u) => u.id === 'planted').nuvioRefreshToken, 'planted-token')
})

test('Nuvio sign-in: profiles sharing one sign-in keep a working one after the household is proven', async (t) => {
  const data = {
    user: table([
      person('planted', 'acc9', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'planted-token', createdAt: new Date('2026-01-01') }),
      person('main', 'acc1', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'real-token', createdAt: new Date('2026-02-01') }),
      person('kids', 'acc1', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'real-token', nuvioProfileId: 2, createdAt: new Date('2026-02-02') }),
    ]),
    group: table([
      { id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['main', 'kids']) },
      { id: 'g9', accountId: 'acc9', isActive: true, userIds: JSON.stringify(['planted']) },
    ]),
  }
  const claim = (sub) => ({ access_token: `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`, refresh_token: 'rotated' })
  const originals = { exchange: nuvioAuth.exchangeNuvioTvLogin, refresh: nuvioAuth.refreshNuvioToken }
  nuvioAuth.exchangeNuvioTvLogin = async () => ({ user: { id: 'nuvio-1' }, refreshToken: 'signer-token' })
  const asked = []
  nuvioAuth.refreshNuvioToken = async (token) => { asked.push(token); if (token !== 'real-token') throw new Error('bad token'); return claim('nuvio-1') }
  t.after(() => { nuvioAuth.exchangeNuvioTvLogin = originals.exchange; nuvioAuth.refreshNuvioToken = originals.refresh })
  delete require.cache[require.resolve('../server/routes/publicLibrary')]
  const fresh = require('../server/routes/publicLibrary')
  const call = await serve(t, fresh({ prisma: data, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v, getCachedLibrary: () => [], setCachedLibrary: () => {}, JWT_SECRET: SECRET }), '/api/public-library')
  const body = { code: 'c', deviceNonce: 'n', anonToken: 't' }
  const ok = await call('POST', '/authenticate-nuvio', { body })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'main')
  assert.equal(asked.filter((x) => x === 'real-token').length, 1, 'one ask per household, not one per profile')
  const rowOf = (id) => data.user.rows.find((u) => u.id === id)
  assert.equal(rowOf('kids').nuvioRefreshToken, 'rotated', 'the profile moved to the new sign-in, not left with the used-up one')
  assert.equal(rowOf('main').nuvioRefreshToken, 'signer-token')
  assert.equal(rowOf('planted').nuvioRefreshToken, 'planted-token')

  // Only one household holds the id (profiles included): nothing is asked.
  data.user.rows.splice(data.user.rows.indexOf(rowOf('planted')), 1)
  asked.length = 0
  const again = await call('POST', '/authenticate-nuvio', { body })
  assert.equal(again.status, 200)
  assert.equal(again.body.user.id, 'main')
  assert.equal(asked.length, 0)
})

// ---- opting out ----------------------------------------------------------

test('opting out deletes only people whose stored sign-in is the same Stremio account', async (t) => {
  const config = require('../server/utils/config')
  const instanceType = config.INSTANCE_TYPE
  config.INSTANCE_TYPE = 'public'
  t.after(() => { config.INSTANCE_TYPE = instanceType })
  const rows = [
    person('mine', 'acc1', { email: 'former@example.com', stremioAuthKey: 'key-ok' }),
    person('newerKey', 'acc2', { email: 'former@example.com', stremioAuthKey: 'older-key-same-account' }),
    person('labelled', 'acc3', { email: 'former@example.com', stremioAuthKey: 'key-of-someone-else' }),
    person('nokey', 'acc4', { email: 'former@example.com' }),
    person('dead', 'acc5', { email: 'former@example.com', stremioAuthKey: 'dead-key' }),
  ]
  const originals = { validate: stremio.validateStremioAuthKey, client: stremioClient.StremioAPIClient, cascade: accountDeletion.deleteUserCascade }
  const accounts = { 'key-ok': 'acct-1', 'older-key-same-account': 'acct-1', 'key-of-someone-else': 'acct-2' }
  stremio.validateStremioAuthKey = async (key) => {
    if (!accounts[key]) { const e = new Error('Invalid'); e.code = 1; throw e }
    return { user: { _id: accounts[key], email: 'Former@Example.com' } }
  }
  stremioClient.StremioAPIClient = class { async request(name) { return name === 'addonCollectionGet' ? { addons: [] } : {} } }
  const deleted = []
  accountDeletion.deleteUserCascade = async (_p, id) => { deleted.push(id) }
  t.after(() => { stremio.validateStremioAuthKey = originals.validate; stremioClient.StremioAPIClient = originals.client; accountDeletion.deleteUserCascade = originals.cascade })
  const call = await serve(t, makeInvitationsRouter.createPublicRouter({ prisma: { user: table(rows) }, encrypt: (v) => v, decrypt: (v) => v, assignUserToGroup: async () => {} }), '/invite')
  const res = await call('POST', '/delete-user', { body: { authKey: 'key-ok' } })
  assert.equal(res.status, 200)
  assert.deepEqual(deleted.sort(), ['mine', 'newerKey'])
})

test('opting out on a household install works for someone whose stored sign-in has expired', async (t) => {
  const config = require('../server/utils/config')
  const originals = { type: config.INSTANCE_TYPE, validate: stremio.validateStremioAuthKey, client: stremioClient.StremioAPIClient, cascade: accountDeletion.deleteUserCascade }
  config.INSTANCE_TYPE = 'private'
  const accounts = { 'key-ok': 'acct-1', 'key-of-someone-else': 'acct-2' }
  stremio.validateStremioAuthKey = async (key) => {
    if (key === 'stremio-is-down') throw new Error('fetch failed')
    if (!accounts[key]) { const e = new Error('Session does not exist'); e.code = 1; throw e }
    return { user: { _id: accounts[key], email: 'former@example.com' } }
  }
  stremioClient.StremioAPIClient = class { async request(name) { return name === 'addonCollectionGet' ? { addons: [] } : {} } }
  let deleted = []
  accountDeletion.deleteUserCascade = async (_p, id) => { deleted.push(id) }
  t.after(() => { config.INSTANCE_TYPE = originals.type; stremio.validateStremioAuthKey = originals.validate; stremioClient.StremioAPIClient = originals.client; accountDeletion.deleteUserCascade = originals.cascade })
  for (const [key, expected] of [['dead-key', ['p']], [undefined, ['p']], ['key-of-someone-else', []], ['stremio-is-down', []]]) {
    deleted = []
    const rows = [person('p', null, { email: 'former@example.com', stremioAuthKey: key })]
    const call = await serve(t, makeInvitationsRouter.createPublicRouter({ prisma: { user: table(rows) }, encrypt: (v) => v, decrypt: (v) => v, assignUserToGroup: async () => {} }), '/invite')
    const res = await call('POST', '/delete-user', { body: { authKey: 'key-ok' } })
    assert.equal(res.status, expected.length ? 200 : 404, String(key))
    assert.deepEqual(deleted, expected, String(key))
  }
})
