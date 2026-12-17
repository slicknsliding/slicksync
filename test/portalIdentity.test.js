// The person's own portal (/api/public-library) trusts a credential the caller
// holds: their Stremio key, or the session token a Nuvio or Jellyfin sign-in
// handed back. These pin that a credential only ever speaks for the person it
// belongs to - not for anyone whose id the caller happens to know - for every
// provider, that the key travels in a header or body and never the address,
// and that an addon address is held to the install's rule.
const test = require('node:test')
const assert = require('node:assert/strict')
const dns = require('node:dns').promises
const jwt = require('jsonwebtoken')


// A Stremio key is "key-for-<email>" here (a later sign-in of the same
// account: "key2-for-<email>"); the real call goes to Stremio. "dead-..." is a
// key Stremio no longer accepts.
const stremio = require('../server/utils/stremio')
stremio.validateStremioAuthKey = async (key) => {
  const m = /^key\d*-for-(.+)$/.exec(String(key))
  if (!m) { const e = new Error('Invalid or expired Stremio auth key'); e.code = 1; throw e }
  return { user: { _id: `stremio-${m[1]}`, email: m[1] }, addons: [] }
}

const express = require('express')
const config = require('../server/utils/config')
const makePublicLibraryRouter = require('../server/routes/publicLibrary')

const SECRET = 'portal-identity-test-secret'
const realFetch = global.fetch
const configuredType = config.INSTANCE_TYPE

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
// Like Prisma: only the selected columns come back.
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row })
function table(rows) {
  return {
    rows,
    findFirst: async ({ where, select } = {}) => { const r = rows.find((x) => match(x, where)); return r ? pick(r, select) : null },
    findUnique: async ({ where, select } = {}) => { const r = rows.find((x) => match(x, where)); return r ? pick(r, select) : null },
    findMany: async ({ where, select } = {}) => rows.filter((x) => match(x, where)).map((r) => pick(r, select)),
    update: async ({ where, data, select }) => { const r = rows.find((x) => match(x, where)); Object.assign(r, data); return pick(r, select) },
  }
}

const person = (id, accountId, extra) => ({
  id, accountId, username: id, email: `${id}@example.com`, isActive: true, providerType: 'stremio', colorIndex: 0,
  activityVisibility: 'private', createdAt: new Date('2026-01-01'), expiresAt: null, apiKey: null, stremioAuthKey: null,
  nuvioRefreshToken: null, nuvioUserId: null, protectedAddons: null, discordWebhookUrl: null, notifyOnWatch: true,
  publicStatsEnabled: false, publicStatsSlug: null, providerConnectionErrorAt: null, ...extra,
})

function makeData() {
  return {
    user: table([
      // Household 1: two Stremio people and a Nuvio and two Jellyfin ones.
      person('sA', 'acc1', { email: 'a@example.com', stremioAuthKey: 'key-for-a@example.com' }),
      person('sB', 'acc1', { email: 'b@example.com', stremioAuthKey: 'key-for-b@example.com', apiKey: 'sealed-key-of-b', discordWebhookUrl: 'https://discord.example.com/api/webhooks/1/secret' }),
      person('nA', 'acc1', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'refresh-1' }),
      person('jA', 'acc1', { providerType: 'jellyfin' }),
      person('jB', 'acc1', { providerType: 'jellyfin' }),
      // Household 2 holds the same Stremio account and the same Nuvio account as sA and nA.
      person('sA2', 'acc2', { email: 'a@example.com', stremioAuthKey: 'key-for-a@example.com' }),
      person('sC', 'acc2', { email: 'c@example.com' }),
      person('nA2', 'acc2', { providerType: 'nuvio', nuvioUserId: 'nuvio-1', nuvioRefreshToken: 'refresh-1' }),
    ]),
    group: table([
      { id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['sA', 'sB', 'nA', 'jA', 'jB']) },
      { id: 'g2', accountId: 'acc2', isActive: true, userIds: JSON.stringify(['sA2', 'sC', 'nA2']) },
    ]),
    movieWatchHistory: table([]),
    episodeWatchHistory: table([]),
    watchlistItem: table([]),
    watchActivity: table([]),
  }
}

let server
let base
let data
let originalFetch = realFetch

test.before(async () => {
  data = makeData()
  const app = express()
  app.use(express.json())
  app.use('/api/public-library', makePublicLibraryRouter({
    prisma: data, DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v,
    getCachedLibrary: () => [], setCachedLibrary: () => {}, JWT_SECRET: SECRET,
  }))
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve) })
  base = `http://127.0.0.1:${server.address().port}/api/public-library`
})
test.after(() => {
  server.close()
})

const session = (id, provider) => jwt.sign({ sub: id, provider }, SECRET, { expiresIn: '1h' })
const stremioKey = (email) => `key-for-${email}`

async function call(method, route, { key, body, query } = {}) {
  const res = await realFetch(`${base}${route}${query ? `?${new URLSearchParams(query)}` : ''}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-stremio-auth': key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, body: json }
}

// Everything a person's own page asks the server, as [method, route, how to put the person's id].
const BY_ID_ROUTES = [
  ['GET', '/user-info'],
  ['GET', '/user-api-key'],
  ['POST', '/user-api-key'],
  ['GET', '/user-api-key-status'],
  ['GET', '/activity'],
  ['GET', '/export'],
]
const asking = (method, userId) => (method === 'GET' ? { query: { userId } } : { body: { userId } })

test('a Stremio key opens none of the six pages of a different person', async () => {
  const before = JSON.stringify(data.user.rows.find((u) => u.id === 'sB'))
  // sA's own key, asking about sB - who is in the same household and whose id is
  // visible in the group list.
  for (const [method, route] of BY_ID_ROUTES) {
    const res = await call(method, route, { key: stremioKey('a@example.com'), ...asking(method, 'sB') })
    assert.equal(res.status, 401, `${method} ${route}`)
    assert.equal(res.body?.apiKey, undefined, `${method} ${route} must not hand back a key`)
    assert.equal(res.body?.discordWebhookUrl, undefined, `${method} ${route} must not hand back a webhook`)
  }
  assert.equal(JSON.stringify(data.user.rows.find((u) => u.id === 'sB')), before, 'the other person was not changed')
})

test('the same key still opens its own person', async () => {
  const key = stremioKey('a@example.com')
  const info = await call('GET', '/user-info', { key, query: { userId: 'sA' } })
  assert.equal(info.status, 200)
  assert.equal(info.body.id, 'sA')
  assert.equal((await call('GET', '/user-api-key-status', { key, query: { userId: 'sA' } })).status, 200)
  assert.equal((await call('GET', '/export', { key, query: { userId: 'sA' } })).status, 200)
})

test('someone in another household holding the same Stremio account reaches their own page', async () => {
  const key = stremioKey('a@example.com')
  // sA2 is second in the table; a bare search by email finds sA first.
  const info = await call('GET', '/user-info', { key, query: { userId: 'sA2' } })
  assert.equal(info.status, 200)
  assert.equal(info.body.id, 'sA2')
  const changed = await call('PATCH', '/activity-visibility', { key, body: { userId: 'sA2', activityVisibility: 'public' } })
  assert.equal(changed.status, 200)
  assert.equal(data.user.rows.find((u) => u.id === 'sA2').activityVisibility, 'public')
  assert.equal(data.user.rows.find((u) => u.id === 'sA').activityVisibility, 'private', 'the other household was left alone')
  assert.equal((await call('POST', '/validate', { body: { authKey: key, userId: 'sA2' } })).status, 200)
})

test('a Nuvio session token speaks only for its own person, even when the Nuvio account is shared', async () => {
  // nA's token cannot open nA2, whose Nuvio account is the same one.
  assert.equal((await call('GET', '/user-info', { key: session('nA', 'nuvio'), query: { userId: 'nA2' } })).status, 401)
  assert.equal((await call('GET', '/user-info', { key: session('nA2', 'nuvio'), query: { userId: 'nA2' } })).status, 200)
  const changed = await call('PATCH', '/activity-visibility', { key: session('nA2', 'nuvio'), body: { userId: 'nA2', activityVisibility: 'public' } })
  assert.equal(changed.status, 200)
  assert.equal(data.user.rows.find((u) => u.id === 'nA2').activityVisibility, 'public')
  assert.equal(data.user.rows.find((u) => u.id === 'nA').activityVisibility, 'private')
  // A Stremio key is no use against a Nuvio person, nor a Nuvio token against a Stremio one.
  assert.equal((await call('GET', '/user-info', { key: stremioKey('a@example.com'), query: { userId: 'nA' } })).status, 401)
  assert.equal((await call('GET', '/user-info', { key: session('nA', 'nuvio'), query: { userId: 'sA' } })).status, 401)
})

test('a Jellyfin session token speaks only for its own person', async () => {
  assert.equal((await call('GET', '/user-info', { key: session('jA', 'jellyfin'), query: { userId: 'jB' } })).status, 401)
  assert.equal((await call('GET', '/user-api-key', { key: session('jA', 'jellyfin'), query: { userId: 'jB' } })).status, 401)
  assert.equal((await call('GET', '/user-info', { key: session('jA', 'jellyfin'), query: { userId: 'jA' } })).status, 200)
})

test('a request with no credential is refused', async () => {
  for (const [method, route] of BY_ID_ROUTES) {
    assert.equal((await call(method, route, asking(method, 'sA'))).status, 401, `${method} ${route}`)
  }
})

test('the key is read from the header or a body, never the address', async () => {
  const key = stremioKey('a@example.com')
  const inAddress = await call('GET', '/user-api-key-status', { query: { userId: 'sA', authKey: key } })
  assert.equal(inAddress.status, 401)
  const inHeader = await call('GET', '/user-api-key-status', { key, query: { userId: 'sA' } })
  assert.equal(inHeader.status, 200)
  assert.equal(inHeader.body.hasKey, false)
  // A call that has a body can still carry it there (the sign-in and the page's own key requests do).
  assert.equal((await call('POST', '/validate', { body: { authKey: key, userId: 'sA' } })).status, 200)
  assert.equal((await call('PATCH', '/activity-visibility', { body: { userId: 'sA', activityVisibility: 'private', authKey: key } })).status, 200)
  // The address is no way in for a Nuvio or Jellyfin token either.
  assert.equal((await call('GET', '/user-info', { query: { userId: 'jA', authKey: session('jA', 'jellyfin') } })).status, 401)
  assert.equal((await call('GET', '/user-info', { query: { userId: 'nA', authKey: session('nA', 'nuvio') } })).status, 401)
})

// ---- the person's API key ------------------------------------------------

const storedKey = (id) => data.user.rows.find((u) => u.id === id).apiKey

test('the API key: asking for one again hands back the one they have, and only rotate replaces it', async () => {
  const key = stremioKey('a@example.com')
  const first = await call('POST', '/user-api-key', { key, body: { userId: 'sA' } })
  assert.equal(first.status, 200)
  assert.match(first.body.apiKey, /^[a-f0-9]{32}$/)
  const stored = storedKey('sA')
  assert.ok(stored && !stored.includes(first.body.apiKey), 'kept sealed, not as typed')

  // A page that could not find a key to show asks again; whatever they use the key for keeps working.
  for (const extra of [{}, { rotate: false }, { rotate: 'true' }]) {
    const again = await call('POST', '/user-api-key', { key, body: { userId: 'sA', ...extra } })
    assert.equal(again.status, 200)
    assert.equal(again.body.apiKey, first.body.apiKey, JSON.stringify(extra))
    assert.equal(storedKey('sA'), stored, 'nothing was rewritten')
  }
  assert.deepEqual((await call('GET', '/user-api-key', { key, query: { userId: 'sA' } })).body, { hasKey: true, apiKey: first.body.apiKey })

  // Rotate is the person asking for a new one.
  const rotated = await call('POST', '/user-api-key', { key, body: { userId: 'sA', rotate: true } })
  assert.equal(rotated.status, 200)
  assert.match(rotated.body.apiKey, /^[a-f0-9]{32}$/)
  assert.notEqual(rotated.body.apiKey, first.body.apiKey)
  assert.deepEqual((await call('GET', '/user-api-key', { key, query: { userId: 'sA' } })).body, { hasKey: true, apiKey: rotated.body.apiKey })
})

test('the API key: one that can no longer be read counts as none, so asking makes a new one', async (t) => {
  t.mock.method(console, 'error', () => {})
  // sB holds a value that is not a key this server sealed.
  assert.equal(storedKey('sB'), 'sealed-key-of-b')
  assert.deepEqual((await call('GET', '/user-api-key', { key: stremioKey('b@example.com'), query: { userId: 'sB' } })).body, { hasKey: false, apiKey: null })
  const made = await call('POST', '/user-api-key', { key: stremioKey('b@example.com'), body: { userId: 'sB' } })
  assert.equal(made.status, 200)
  assert.match(made.body.apiKey, /^[a-f0-9]{32}$/)
  assert.deepEqual((await call('GET', '/user-api-key', { key: stremioKey('b@example.com'), query: { userId: 'sB' } })).body, { hasKey: true, apiKey: made.body.apiKey })
})

test('the API key: a different person\'s credential gets neither the key nor a new one', async () => {
  const before = storedKey('sA')
  const refused = await call('POST', '/user-api-key', { key: stremioKey('c@example.com'), body: { userId: 'sA', rotate: true } })
  assert.equal(refused.status, 401)
  assert.equal(refused.body.apiKey, undefined)
  assert.equal(storedKey('sA'), before)
})

// ---- the addon address -------------------------------------------------

// Names in these tests resolve to whatever the test says, never the network.
function resolveTo(t, table) {
  const original = dns.lookup
  dns.lookup = async (host) => {
    if (!(host in table)) { const e = new Error(`getaddrinfo ENOTFOUND ${host}`); e.code = 'ENOTFOUND'; throw e }
    return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
  t.after(() => { dns.lookup = original })
}

function stubFetch(t, handler) {
  const calls = []
  global.fetch = (url, init) => {
    if (String(url).startsWith(base)) return realFetch(url, init)
    calls.push(String(url))
    return Promise.resolve(handler(String(url), init))
  }
  t.after(() => { global.fetch = originalFetch })
  return calls
}

function instanceType(t, type) {
  config.INSTANCE_TYPE = type
  t.after(() => { config.INSTANCE_TYPE = configuredType })
}

const REFUSED = 'That addon address can’t be used'
const addAddon = (userId, addonUrl, extra = {}) =>
  call('POST', '/add-addon', { key: session(userId, userId.startsWith('j') ? 'jellyfin' : 'nuvio'), body: { userId, addonUrl, ...extra } })

test('add-addon: an instance serving strangers refuses every internal address', async (t) => {
  instanceType(t, 'public')
  resolveTo(t, { 'aiostreams': ['172.18.0.5'], 'addon.example.com': ['93.184.216.34'] })
  for (const url of ['http://192.168.1.10:7000/manifest.json', 'http://127.0.0.1:11470/manifest.json', 'http://aiostreams:3000/manifest.json',
    'http://169.254.169.254/latest/meta-data/', 'stremio://192.168.1.10:7000/manifest.json']) {
    const res = await addAddon('jA', url)
    assert.equal(res.status, 400, url)
    assert.equal(res.body.message, REFUSED, url)
  }
  // A public address gets past the check (this person's server has no addon list, which is the next thing asked).
  assert.equal((await addAddon('jA', 'https://addon.example.com/manifest.json')).body.error, 'NOT_SUPPORTED')
})

test('add-addon: a household install reaches its own network but never the link-local range', async (t) => {
  instanceType(t, 'private')
  resolveTo(t, { 'aiostreams': ['172.18.0.5'] })
  for (const url of ['http://192.168.1.10:7000/manifest.json', 'http://127.0.0.1:11470/manifest.json', 'http://aiostreams:3000/manifest.json']) {
    assert.equal((await addAddon('jA', url)).body.error, 'NOT_SUPPORTED', url)
  }
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://[fe80::1]/manifest.json', 'stremio://169.254.169.254/manifest.json']) {
    const res = await addAddon('jA', url)
    assert.equal(res.status, 400, url)
    assert.equal(res.body.message, REFUSED, url)
  }
})

test('add-addon: a name only the browser knows is let through on a household install when the page already read the manifest', async (t) => {
  instanceType(t, 'private')
  resolveTo(t, {})
  const manifest = { id: 'org.example.addon', name: 'Example Addon', version: '1.0.0', resources: ['catalog'] }
  assert.equal((await addAddon('jA', 'http://nas.local:7000/manifest.json', { manifestData: manifest })).body.error, 'NOT_SUPPORTED')
  // Nothing was handed over, so this server would be the one to fetch it, and it cannot.
  assert.equal((await addAddon('jA', 'http://nas.local:7000/manifest.json')).body.message, REFUSED)
  instanceType(t, 'public')
  assert.equal((await addAddon('jA', 'http://nas.local:7000/manifest.json', { manifestData: manifest })).body.message, REFUSED)
})

for (const type of ['public', 'private']) {
  test(`add-addon (${type}): the manifest is fetched from the rewritten address and a redirect inward is refused`, async (t) => {
    instanceType(t, type)
    resolveTo(t, { 'addon.example.com': ['93.184.216.34'] })
    const calls = stubFetch(t, (url) => (url.startsWith('https://addon.example.com/')
      ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
      : new Response('{}', { status: 200 })))
    const res = await addAddon('nA', 'stremio://addon.example.com/manifest.json')
    assert.equal(res.status, 400)
    assert.equal(res.body.message, REFUSED)
    // The first (and only) request went to the address that was checked, as https, and nothing followed the redirect.
    assert.deepEqual(calls, ['https://addon.example.com/manifest.json'])
  })
}

// A page reload restores the session through /validate-nuvio. It used to spend
// Nuvio's single-use refresh token each time, so two reloads close together
// signed the person out.
test('restoring a Nuvio session never spends the refresh token', async () => {
  const before = data.user.rows.find((u) => u.id === 'nA').nuvioRefreshToken
  const previousFetch = global.fetch
  let providerCalls = 0
  global.fetch = async () => { providerCalls++; throw new Error('provider unavailable') }
  try {
    const key = session('nA', 'nuvio')
    const results = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/validate-nuvio', { key, body: { userId: 'nA' } })))
    for (const r of results) {
      assert.equal(r.status, 200)
      assert.equal(jwt.verify(r.body.sessionToken, SECRET).sub, 'nA')
    }
    assert.equal(providerCalls, 0)
    assert.equal(data.user.rows.find((u) => u.id === 'nA').nuvioRefreshToken, before)
    assert.equal((await call('POST', '/validate-nuvio', { key: 'not-a-session', body: { userId: 'nA' } })).status, 401)
  } finally { global.fetch = previousFetch }
})

// Someone alone in their group is still in a group: the membership check used
// to count only the other members and answered 403 for them.
test('a person alone in their group still gets their page', async () => {
  data.user.rows.push(person('jSolo', 'acc1', { providerType: 'jellyfin' }))
  data.group.rows.push({ id: 'gSolo', name: 'Solo house', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['jSolo']) })
  try {
    const r = await call('GET', '/user-info', { key: session('jSolo', 'jellyfin'), query: { userId: 'jSolo' } })
    assert.equal(r.status, 200)
    // Their Settings page shows the group they are in.
    assert.equal(r.body.groupName, 'Solo house')
    // An inactive group does not count.
    data.group.rows.find((g) => g.id === 'gSolo').isActive = false
    assert.equal((await call('GET', '/user-info', { key: session('jSolo', 'jellyfin'), query: { userId: 'jSolo' } })).status, 403)
  } finally {
    data.user.rows.splice(data.user.rows.findIndex((u) => u.id === 'jSolo'), 1)
    data.group.rows.splice(data.group.rows.findIndex((g) => g.id === 'gSolo'), 1)
  }
})

test('a database outage keeps the sign-in: the check answers 503, not 401', async () => {
  const realFind = data.user.findUnique
  data.user.findUnique = async () => { throw Object.assign(new Error('Can\'t reach database server at db:5432'), { code: 'P1001' }) }
  try {
    for (const [route, id, provider] of [['/validate-nuvio', 'nA', 'nuvio'], ['/validate-jellyfin', 'jA', 'jellyfin']]) {
      const r = await call('POST', route, { key: session(id, provider), body: { userId: id } })
      assert.equal(r.status, 503, route)
      assert.equal(r.body.error, 'SERVICE_UNAVAILABLE')
      assert.ok(!JSON.stringify(r.body).includes('db:5432'), 'no database address in the answer')
    }
  } finally { data.user.findUnique = realFind }
  // A sign-in that is really wrong is still refused.
  assert.equal((await call('POST', '/validate-nuvio', { key: 'not-a-session', body: { userId: 'nA' } })).status, 401)
})

test('outage or refusal: what counts as could-not-check', () => {
  const { isOutage } = require('../server/utils/outage')
  assert.ok(isOutage(Object.assign(new Error('x'), { code: 'P1001' })))
  assert.ok(isOutage(Object.assign(new Error('x'), { name: 'PrismaClientInitializationError' })))
  assert.ok(isOutage(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })))
  assert.ok(isOutage(new Error('HTTP 503')))
  assert.ok(isOutage(Object.assign(new Error('x'), { status: 502 })))
  assert.ok(!isOutage(new Error('Invalid or expired Stremio auth key')))
  assert.ok(!isOutage(new Error('USER_NOT_FOUND')))
  assert.ok(!isOutage(Object.assign(new Error('x'), { code: 'P2025' })))
  assert.ok(!isOutage(Object.assign(new Error('x'), { status: 401 })))
})

test('a Stremio sign-in hands back a session token, and the browser needs nothing else', async () => {
  const signedIn = await call('POST', '/authenticate', { body: { authKey: stremioKey('b@example.com') } })
  assert.equal(signedIn.status, 200)
  const token = signedIn.body.sessionToken
  assert.ok(token && !token.includes('key-for-'), 'a SlickSync token, not the Stremio key')
  assert.equal((await call('GET', '/user-info', { key: token, query: { userId: 'sB' } })).status, 200)
  const again = await call('POST', '/validate', { body: { authKey: token, userId: 'sB' } })
  assert.equal(again.status, 200)
  assert.ok(again.body.sessionToken, 'validating hands back a fresh token')
})

test('a browser still holding the Stremio key swaps it for a token on validate', async () => {
  const res = await call('POST', '/validate', { body: { authKey: stremioKey('a@example.com'), userId: 'sA' } })
  assert.equal(res.status, 200)
  assert.equal(jwt.verify(res.body.sessionToken, SECRET).sub, 'sA')
})

test('a Stremio session token speaks only for its own person', async () => {
  assert.equal((await call('GET', '/user-info', { key: session('sA', 'stremio'), query: { userId: 'sB' } })).status, 401)
  assert.equal((await call('POST', '/validate', { body: { authKey: session('sA', 'stremio'), userId: 'sB' } })).status, 401)
  assert.equal((await call('GET', '/user-info', { key: session('nA', 'nuvio'), query: { userId: 'sA' } })).status, 401, 'a Nuvio token is no Stremio session')
  assert.equal((await call('GET', '/user-info', { key: jwt.sign({ sub: 'sA', provider: 'stremio' }, 'some-other-secret'), query: { userId: 'sA' } })).status, 401, 'a forged token')
})

test('a Stremio session token stops working when the person is switched off', async () => {
  const token = session('sB', 'stremio')
  const row = data.user.rows.find((u) => u.id === 'sB')
  row.isActive = false
  try {
    assert.ok([401, 403].includes((await call('GET', '/user-info', { key: token, query: { userId: 'sB' } })).status))
    assert.equal((await call('POST', '/validate', { body: { authKey: token, userId: 'sB' } })).status, 403)
  } finally {
    row.isActive = true
  }
})

// ---- Whose row a Stremio sign-in may write its key into ----------------------
// On an instance serving strangers anyone can add a person with someone else's
// email. A sign-in must never hand that household the signer's Stremio key.

function plant(t, rows, group) {
  data.user.rows.push(...rows)
  data.group.rows.push(group)
  t.after(() => {
    for (const r of rows) data.user.rows.splice(data.user.rows.indexOf(r), 1)
    data.group.rows.splice(data.group.rows.indexOf(group), 1)
  })
}

test('public: a person planted with someone else\'s email gets neither the sign-in nor the key', async (t) => {
  instanceType(t, 'public')
  const keyless = person('evil1', 'acc9', { email: 'victim@example.com', stremioAuthKey: null })
  const ownKey = person('evil2', 'acc9', { email: 'victim@example.com', stremioAuthKey: 'key-for-attacker@example.com' })
  const dead = person('evil3', 'acc9', { email: 'victim@example.com', stremioAuthKey: 'dead-key' })
  plant(t, [keyless, ownKey, dead], { id: 'g9', accountId: 'acc9', isActive: true, userIds: JSON.stringify(['evil1', 'evil2', 'evil3']) })
  const res = await call('POST', '/authenticate', { body: { authKey: stremioKey('victim@example.com') } })
  assert.equal(res.status, 403)
  assert.equal(res.body.error, 'USER_NOT_FOUND')
  assert.equal(keyless.stremioAuthKey, null)
  assert.equal(ownKey.stremioAuthKey, 'key-for-attacker@example.com')
  assert.equal(dead.stremioAuthKey, 'dead-key')
})

test('public: next to a planted row, the person lands in their own household and the planted row stays empty', async (t) => {
  instanceType(t, 'public')
  const planted = person('evil4', 'acc9', { email: 'v2@example.com', stremioAuthKey: null, createdAt: new Date('2025-01-01') })
  const own = person('own4', 'acc8', { email: 'v2@example.com', stremioAuthKey: 'key-for-v2@example.com' })
  plant(t, [planted], { id: 'g9', accountId: 'acc9', isActive: true, userIds: JSON.stringify(['evil4']) })
  plant(t, [own], { id: 'g8', accountId: 'acc8', isActive: true, userIds: JSON.stringify(['own4']) })
  const res = await call('POST', '/authenticate', { body: { authKey: stremioKey('v2@example.com') } })
  assert.equal(res.status, 200)
  assert.equal(res.body.user.id, 'own4')
  assert.equal(planted.stremioAuthKey, null)
})

test('public: a newer sign-in of the same Stremio account replaces the kept key', async (t) => {
  instanceType(t, 'public')
  const row = person('own5', 'acc8', { email: 'v3@example.com', stremioAuthKey: 'key-for-v3@example.com', providerConnectionErrorAt: null })
  plant(t, [row], { id: 'g8', accountId: 'acc8', isActive: true, userIds: JSON.stringify(['own5']) })
  const res = await call('POST', '/authenticate', { body: { authKey: 'key2-for-v3@example.com' } })
  assert.equal(res.status, 200)
  assert.equal(res.body.user.id, 'own5')
  assert.equal(row.stremioAuthKey, 'key2-for-v3@example.com')
})

test('a household install still mends a person whose kept key stopped working', async (t) => {
  instanceType(t, 'private')
  const row = person('own6', 'acc8', { email: 'v4@example.com', stremioAuthKey: 'dead-key' })
  plant(t, [row], { id: 'g8', accountId: 'acc8', isActive: true, userIds: JSON.stringify(['own6']) })
  const res = await call('POST', '/authenticate', { body: { authKey: stremioKey('v4@example.com') } })
  assert.equal(res.status, 200)
  assert.equal(row.stremioAuthKey, stremioKey('v4@example.com'))
})
