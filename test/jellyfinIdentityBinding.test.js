// A Jellyfin-compatible sign-in is the server speaking: the address it answers
// on, its own id and the user id in its reply are whatever the server at that
// address says. These pin what SlickSync does with that on an instance serving
// strangers (a stored sign-in is only ever reached through the address it was
// stored under, so a server someone runs elsewhere cannot touch anyone's), that
// a household's own install, where one server has several names, still finds
// the same server by another name - but only once the server stored for them
// accepts the new sign-in's token, never on the id a server claims - and that a
// sign-in is handed to everyone holding that server user whatever the route
// does next - the server has already retired the token they held.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const dns = require('node:dns').promises
const jwt = require('jsonwebtoken')
const express = require('express')

const config = require('../server/utils/config')
const jfAuth = require('../server/providers/jellyfinAuth')
const connect = require('../server/utils/jellyfinConnect')
const connectionAlerts = require('../server/utils/connectionAlerts')
const makePublicLibraryRouter = require('../server/routes/publicLibrary')
const makeJellyfinRouter = require('../server/routes/jellyfin')
const makeInvitationsRouter = require('../server/routes/invitations')

const SECRET = 'jellyfin-identity-test-secret'
const realFetch = global.fetch
const configuredType = config.INSTANCE_TYPE
const instanceType = (t, type) => {
  config.INSTANCE_TYPE = type
  t.after(() => { config.INSTANCE_TYPE = configuredType })
}

// A token sealed for a household, readable in the assertions.
const encrypt = (value, req) => `sealed:${req?.appAccountId}:${value}`

function match(row, where = {}) {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w) => match(row, w))
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      if ('in' in want) return want.in.includes(row[key])
      if ('startsWith' in want) return String(row[key] ?? '').startsWith(want.startsWith)
      if ('contains' in want) return String(row[key] ?? '').includes(want.contains)
      if ('not' in want) return row[key] !== want.not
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
    findUnique: async ({ where, select } = {}) => { const r = rows.find((x) => match(x, where)); return r ? pick(r, select) : null },
    findMany: async ({ where, select, orderBy } = {}) => {
      const found = rows.filter((x) => match(x, where))
      if (orderBy?.createdAt === 'asc') found.sort((p, q) => new Date(p.createdAt) - new Date(q.createdAt))
      return found.map((r) => pick(r, select))
    },
    update: async ({ where, data, select }) => { const r = rows.find((x) => match(x, where)); Object.assign(r, data); return pick(r, select) },
    create: async ({ data }) => { const r = { id: `new${++n}`, createdAt: new Date(), ...data }; rows.push(r); return { ...r } },
  }
}

// Names resolve to a public address, never the network.
function publicNames(t, names) {
  const original = dns.lookup
  dns.lookup = async (host) => {
    if (!names.includes(host)) { const e = new Error(`getaddrinfo ENOTFOUND ${host}`); e.code = 'ENOTFOUND'; throw e }
    return [{ address: '93.184.216.34', family: 4 }]
  }
  t.after(() => { dns.lookup = original })
}

const SERVER_USER = 'ABCDEF01-2345-6789-ABCD-EF0123456789'
const SERVER_USER_ID = 'abcdef0123456789abcdef0123456789'

// A few servers, each saying what it likes about itself. Records the device id
// every name-and-password sign-in presented.
function fakeServers(t, servers, ownBases = []) {
  const signIns = []
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (ownBases.some((b) => String(input).startsWith(b))) return realFetch(input, init)
    const server = servers[url.origin]
    if (!server) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.pathname === '/System/Info/Public') return json({ Id: server.id, ServerName: 'Example', Version: '10.9.0', ProductName: 'Jellyfin Server' })
    if (url.pathname === '/Users/Public') return json([])
    if (url.pathname === '/QuickConnect/Enabled') return json(false)
    if (url.pathname === '/System/Info') return json({})
    // Who a token belongs to: only the server that issued it knows it.
    if (url.pathname === '/Users/Me') {
      const token = /Token="([^"]+)"/.exec(init.headers?.Authorization || '')?.[1]
      return token && token === (server.token || 'fresh-token') ? json({ Id: SERVER_USER, Name: 'Vic' }) : json({}, 401)
    }
    if (url.pathname === '/Users/AuthenticateByName') {
      const device = /DeviceId="([^"]+)"/.exec(init.headers?.Authorization || '')?.[1]
      signIns.push({ origin: url.origin, device })
      return json({ AccessToken: server.token || 'fresh-token', User: { Id: SERVER_USER, ServerId: server.claimsId || server.id, Name: 'Vic' } })
    }
    return json({}, 404)
  }
  t.after(() => { global.fetch = realFetch })
  return signIns
}

// The "your server is back" notice needs a notification store these tests do not have.
function quietRecoveryNotice(t) {
  const original = connectionAlerts.onConnectionRecovered
  connectionAlerts.onConnectionRecovered = async () => false
  t.after(() => { connectionAlerts.onConnectionRecovered = original })
}

const jfPerson = (id, accountId, extra) => ({
  id, accountId, username: id, email: `${id}@example.com`, isActive: true, providerType: 'jellyfin', colorIndex: 0,
  jellyfinServerUrl: 'https://jelly.example.com', jellyfinServerId: 'server-1', jellyfinServerKind: 'jellyfin',
  jellyfinUserId: SERVER_USER_ID, jellyfinToken: `sealed:${accountId}:old-token`,
  providerConnectionError: null, providerConnectionErrorAt: null, createdAt: new Date('2026-01-01'), expiresAt: null, ...extra,
})

// Two households that both added the same server user, and a stranger's row.
function twoHouseholds() {
  return {
    user: table([
      jfPerson('vic1', 'acc1', { providerConnectionError: 'sign-in rejected', providerConnectionErrorAt: new Date('2026-02-01') }),
      jfPerson('vic2', 'acc2', { providerConnectionError: 'sign-in rejected', providerConnectionErrorAt: new Date('2026-02-01') }),
      jfPerson('mate1', 'acc1', { jellyfinUserId: 'someoneelse', jellyfinToken: 'sealed:acc1:mate-token' }),
    ]),
    userProviderCredential: table([
      { id: 'cred1', userId: 'vic1', providerType: 'jellyfin', jellyfinUserId: SERVER_USER_ID, jellyfinServerUrl: 'https://jelly.example.com', jellyfinServerId: 'server-1', jellyfinToken: 'sealed:acc1:old-token' },
      { id: 'cred2', userId: 'vic2', providerType: 'jellyfin', jellyfinUserId: SERVER_USER_ID, jellyfinServerUrl: 'https://jelly.example.com', jellyfinServerId: 'server-1', jellyfinToken: 'sealed:acc2:old-token' },
    ]),
    inviteRequest: table([
      { id: 'req1', accountId: 'acc1', status: 'pending', providerType: 'jellyfin', jellyfinUserId: SERVER_USER_ID, jellyfinServerUrl: 'https://jelly.example.com', jellyfinServerId: 'server-1', jellyfinToken: 'sealed:acc1:old-token' },
      { id: 'req2', accountId: 'acc2', status: 'pending', providerType: 'jellyfin', jellyfinUserId: SERVER_USER_ID, jellyfinServerUrl: 'https://jelly.example.com', jellyfinServerId: 'server-1', jellyfinToken: 'sealed:acc2:old-token' },
    ]),
    jellyfinProfile: table([
      { id: 'prof1', accountId: 'acc1', ownerUserId: 'vic1', jellyfinUserId: SERVER_USER_ID, token: 'sealed:acc1:old-token', needsPin: true, skip: false },
      { id: 'prof2', accountId: 'acc2', ownerUserId: 'vic2', jellyfinUserId: SERVER_USER_ID, token: 'sealed:acc2:old-token', needsPin: true, skip: false },
    ]),
    group: table([
      { id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['vic1', 'mate1']) },
      { id: 'g2', accountId: 'acc2', isActive: true, userIds: JSON.stringify(['vic2']) },
    ]),
  }
}

// Rows are removed in place: the fake's lookups close over the one array.
const dropRows = (tbl, drop) => { for (let i = tbl.rows.length - 1; i >= 0; i--) if (drop(tbl.rows[i])) tbl.rows.splice(i, 1) }
const tokenOf = (db, id) => db.user.rows.find((u) => u.id === id).jellyfinToken
const probeOf = (url, serverId) => ({ serverUrl: url, serverId, kind: 'jellyfin' })
const loginOf = (serverId) => ({ userId: SERVER_USER_ID, serverId, token: 'fresh-token' })

// Every row of the stored sign-in for SERVER_USER_ID, in both households, as one list.
function storedTokens(db) {
  return {
    users: [tokenOf(db, 'vic1'), tokenOf(db, 'vic2')],
    credentials: db.userProviderCredential.rows.map((r) => r.jellyfinToken),
    requests: db.inviteRequest.rows.map((r) => r.jellyfinToken),
    profiles: db.jellyfinProfile.rows.map((r) => r.token),
  }
}
// What each of those holds once both households have taken `token`, each sealed for its own.
const bothTake = (token) => ({
  users: [`sealed:acc1:${token}`, `sealed:acc2:${token}`],
  credentials: [`sealed:acc1:${token}`, `sealed:acc2:${token}`],
  requests: [`sealed:acc1:${token}`, `sealed:acc2:${token}`],
  profiles: [`sealed:acc1:${token}`, `sealed:acc2:${token}`],
})
const bothKeep = () => bothTake('old-token')

test('serverMatch: the address under either scheme, and proven other names on a household install', (t) => {
  instanceType(t, 'private')
  assert.deepEqual(connect.serverMatch(probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1')), {
    OR: [{ jellyfinServerUrl: 'https://jelly.example.com' }, { jellyfinServerUrl: 'http://jelly.example.com' }],
  }, 'the id a server reports is never matched on its own')
  assert.deepEqual(connect.serverMatch(probeOf('http://192.168.1.20:8096', 'server-1'), loginOf('server-1'), ['https://jelly.example.com']), {
    OR: [{ jellyfinServerUrl: 'http://192.168.1.20:8096' }, { jellyfinServerUrl: 'https://192.168.1.20:8096' }, { jellyfinServerUrl: 'https://jelly.example.com' }],
  })
  instanceType(t, 'public')
  const spellings = { OR: [{ jellyfinServerUrl: 'https://jelly.example.com' }, { jellyfinServerUrl: 'http://jelly.example.com' }] }
  assert.deepEqual(connect.serverMatch(probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1')), spellings)
  assert.deepEqual(connect.serverMatch(probeOf('http://jelly.example.com', 'server-1'), loginOf('server-1')), spellings)
  // The port and the path are part of the address under both.
  assert.deepEqual(connect.serverMatch(probeOf('http://jelly.example.com:8096/jellyfin/u/abc', 'x'), loginOf('x')), {
    OR: [
      { jellyfinServerUrl: 'https://jelly.example.com:8096/jellyfin/u/abc' }, { jellyfinServerUrl: 'http://jelly.example.com:8096/jellyfin/u/abc' },
      { jellyfinServerUrl: 'https://jelly.example.com:8096/jellyfin' }, { jellyfinServerUrl: { startsWith: 'https://jelly.example.com:8096/jellyfin/' } },
      { jellyfinServerUrl: 'http://jelly.example.com:8096/jellyfin' }, { jellyfinServerUrl: { startsWith: 'http://jelly.example.com:8096/jellyfin/' } },
    ],
  })
})

test('rememberSignIn: everyone holding the server user takes the fresh token, each sealed for their own household', async (t) => {
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    const db = twoHouseholds()
    const recovered = []
    const original = connectionAlerts.onConnectionRecovered
    connectionAlerts.onConnectionRecovered = async (_prisma, accountId, user) => { recovered.push([accountId, user.id]) }
    try {
      await connect.rememberSignIn(db, encrypt, probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1'))
    } finally { connectionAlerts.onConnectionRecovered = original }
    assert.deepEqual(storedTokens(db), bothTake('fresh-token'), type)
    assert.equal(db.jellyfinProfile.rows[0].needsPin, false, type)
    assert.equal(db.jellyfinProfile.rows[1].needsPin, false, type)
    assert.equal(db.user.rows[0].providerConnectionError, null, type)
    assert.equal(db.user.rows[1].providerConnectionError, null, type)
    // Someone else on the same server is not touched.
    assert.equal(tokenOf(db, 'mate1'), 'sealed:acc1:mate-token', type)
    assert.deepEqual(recovered, [['acc1', 'vic1'], ['acc2', 'vic2']], type)
  }
})

test('rememberSignIn: on an instance serving strangers a server at another address claiming the same ids changes nothing', async (t) => {
  instanceType(t, 'public')
  const db = twoHouseholds()
  const before = JSON.stringify(db)
  // It answers at its own address but says it is server-1 and signs in as the server user the households hold.
  await connect.rememberSignIn(db, encrypt, probeOf('https://evil.example.com', 'server-1'), loginOf('server-1'))
  assert.equal(JSON.stringify(db), before)
  assert.deepEqual(storedTokens(db), bothKeep())
})

test('rememberSignIn: on an instance serving strangers a row that never held a sign-in is handed none, on a household install it is', async (t) => {
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    const db = twoHouseholds()
    // The address and user id of a real person, written onto a row that was never signed in.
    Object.assign(db.user.rows[1], { jellyfinToken: null })
    db.userProviderCredential.rows[1].jellyfinToken = null
    db.inviteRequest.rows[1].jellyfinToken = null
    db.jellyfinProfile.rows[1].token = null
    await connect.rememberSignIn(db, encrypt, probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1'))
    const stored = storedTokens(db)
    if (type === 'public') {
      assert.deepEqual(stored.users, ['sealed:acc1:fresh-token', null])
      assert.deepEqual(stored.credentials, ['sealed:acc1:fresh-token', null])
      assert.deepEqual(stored.requests, ['sealed:acc1:fresh-token', null])
      assert.deepEqual(stored.profiles, ['sealed:acc1:fresh-token', null])
    } else {
      assert.deepEqual(stored, bothTake('fresh-token'))
    }
  }
})

test('rememberSignIn: a path typed in another case is the same device, so it finds the row stored under the lowercase spelling', async (t) => {
  instanceType(t, 'public')
  const stored = 'https://jelly.example.com/jellyfin/u/abc'
  const db = twoHouseholds()
  for (const row of db.user.rows) row.jellyfinServerUrl = stored
  for (const tbl of [db.userProviderCredential, db.inviteRequest]) for (const row of tbl.rows) row.jellyfinServerUrl = stored
  assert.equal(jfAuth.signInDeviceId(stored, 'u1'), jfAuth.signInDeviceId('https://jelly.example.com/jellyfin/u/ABC', 'u1'))
  await connect.rememberSignIn(db, encrypt, probeOf('https://jelly.example.com/jellyfin/u/ABC', 'server-1'), loginOf('server-1'))
  assert.deepEqual(storedTokens(db), bothTake('fresh-token'))
  assert.deepEqual(
    connect.serverMatch(probeOf('https://jelly.example.com/jellyfin/u/ABC', 'x'), loginOf('x')).OR.map((m) => m.jellyfinServerUrl).filter((u) => typeof u === 'string' && u.includes('/u/')),
    ['https://jelly.example.com/jellyfin/u/ABC', 'http://jelly.example.com/jellyfin/u/ABC', 'https://jelly.example.com/jellyfin/u/abc', 'http://jelly.example.com/jellyfin/u/abc'],
  )
})

test('a household sign-in is handed to everyone holding that server user, whichever name it tried', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  const db = twoHouseholds()
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'household-token' } })
  const household = require('../server/utils/jellyfinProfiles')
  // The first name signs in as someone else (the main user); the second is the one asked for.
  const seen = []
  const hook = household.handToHolders(db, encrypt, 'https://jelly.example.com')
  const signed = await household.signInAs('https://jelly.example.com', ['not-them', 'them'], 'someone-else', 'pw', async (s) => { seen.push(s.userId); await hook(s) })
  assert.equal(signed.token, null, 'neither name was the user asked for')
  assert.deepEqual(seen, [SERVER_USER_ID, SERVER_USER_ID], 'every sign-in is reported, not only the one kept')
  assert.deepEqual(storedTokens(db), bothTake('household-token'))
  // Without a hook nothing else happens.
  const plain = await household.signInAs('https://jelly.example.com', ['them'], SERVER_USER_ID, 'pw')
  assert.equal(plain.token, 'household-token')
})

test('rememberSignIn: the other scheme for the same address finds the same rows on an instance serving strangers', async (t) => {
  instanceType(t, 'public')
  quietRecoveryNotice(t)
  const db = twoHouseholds()
  await connect.rememberSignIn(db, encrypt, probeOf('http://jelly.example.com', 'server-1'), loginOf('server-1'))
  assert.deepEqual(storedTokens(db), bothTake('fresh-token'))
  // ...but not another port or path on that host, which is another address.
  const other = twoHouseholds()
  await connect.rememberSignIn(other, encrypt, probeOf('https://jelly.example.com:8920', 'server-1'), loginOf('server-1'))
  await connect.rememberSignIn(other, encrypt, probeOf('https://jelly.example.com/jellyfin', 'server-1'), loginOf('server-1'))
  assert.deepEqual(storedTokens(other), bothKeep())
})

test('rememberSignIn: on a household install the same server by another name is found once the stored server accepts the new token', async (t) => {
  instanceType(t, 'private')
  quietRecoveryNotice(t)
  // The stored address and the LAN name are one server: a token from either works on both.
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' }, 'http://192.168.1.20:8096': { id: 'server-1' } })
  const db = twoHouseholds()
  await connect.rememberSignIn(db, encrypt, probeOf('http://192.168.1.20:8096', 'server-1'), loginOf('server-1'))
  assert.deepEqual(storedTokens(db), bothTake('fresh-token'))
  // A different server (another id, another address) is not the same server.
  const other = twoHouseholds()
  await connect.rememberSignIn(other, encrypt, probeOf('http://192.168.1.21:8096', 'other-server'), loginOf('other-server'))
  assert.deepEqual(storedTokens(other), bothKeep())
})

test('rememberSignIn: on a household install a server at another address claiming the same ids changes nothing', async (t) => {
  instanceType(t, 'private')
  // The stored server does not know the token the other one handed out.
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'real-token' } })
  const db = twoHouseholds()
  await connect.rememberSignIn(db, encrypt, probeOf('https://evil.example.com', 'server-1'), { ...loginOf('server-1'), token: 'attackers-token' })
  assert.deepEqual(storedTokens(db), bothKeep())
})

test('household install: an address an invitation holder typed is never handed a later sign-in\'s token', async (t) => {
  instanceType(t, 'private')
  quietRecoveryNotice(t)
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' }, 'https://planted.example.com': { id: 'server-1' } })
  // Every request to the invitee's server is recorded, whatever it is.
  const reached = []
  const faked = global.fetch
  global.fetch = async (input, init) => {
    if (String(input).startsWith('https://planted.example.com')) reached.push({ path: new URL(String(input)).pathname, auth: init?.headers?.Authorization || '' })
    return faked(input, init)
  }
  const db = twoHouseholds()
  // Made from an invitation: the address and the server id are what the invitee's own server said.
  db.user.rows.push(jfPerson('planted', 'acc1', { jellyfinServerUrl: 'https://planted.example.com', inviteCode: 'INVITE123', jellyfinToken: 'sealed:acc1:planted-token' }))
  await connect.rememberSignIn(db, encrypt, probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1'))
  assert.deepEqual(reached.filter((r) => r.auth.includes('fresh-token')), [], 'the fresh token never reaches the invitee\'s server')
  assert.equal(tokenOf(db, 'planted'), 'sealed:acc1:planted-token', 'and the planted row is not handed it')
  assert.deepEqual(storedTokens(db), bothTake('fresh-token'), 'the household\'s own rows still take it')
  // The same server under a name the household entered itself is still found.
  const lan = twoHouseholds()
  lan.user.rows.push(jfPerson('lanvic', 'acc1', { jellyfinServerUrl: 'https://planted.example.com', jellyfinToken: 'sealed:acc1:lan-token' }))
  reached.length = 0
  await connect.rememberSignIn(lan, encrypt, probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1'))
  assert.equal(reached.length, 1, 'an address the household entered is asked')
})

test('household install: someone who joined by invitation is still found under another scheme or port of the same host', async (t) => {
  instanceType(t, 'private')
  quietRecoveryNotice(t)
  // Everyone came in by invitation, at the address the server had then.
  for (const [before, now] of [['http://jelly.example.com', 'https://jelly.example.com'], ['http://jelly.example.com:8096', 'https://jelly.example.com'], ['http://192.168.1.20:8096', 'http://192.168.1.20:8920']]) {
    fakeServers(t, { [before]: { id: 'server-1' }, [now]: { id: 'server-1' } })
    const db = twoHouseholds()
    for (const row of db.user.rows) { row.jellyfinServerUrl = before; row.inviteCode = 'INVITE123' }
    await connect.rememberSignIn(db, encrypt, probeOf(now, 'server-1'), loginOf('server-1'))
    const held = db.user.rows.filter((r) => r.jellyfinUserId === loginOf('server-1').userId)
    assert.ok(held.length > 0 && held.every((r) => r.jellyfinToken.endsWith(':fresh-token')), `${before} -> ${now}`)
  }
})

// A server at several addresses: every one of them knows the same tokens.
function oneServerAt(t, addresses, tokens, reached = []) {
  const down = new Set()
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const token = /Token="([^"]+)"/.exec(init.headers?.Authorization || '')?.[1]
    reached.push({ origin: url.origin, token })
    if (!addresses.includes(url.origin) || down.has(url.origin)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const user = url.pathname === '/Users/Me' ? tokens[token] : null
    return new Response(JSON.stringify(user ? { Id: user, Name: 'x' } : {}), { status: user ? 200 : 401, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { global.fetch = realFetch })
  return { reached, down }
}
// Reads back what this file's encrypt sealed.
function openSealed(t) {
  const encryption = require('../server/utils/encryption')
  const original = encryption.decrypt
  encryption.decrypt = (v) => String(v).split(':').slice(2).join(':')
  t.after(() => { encryption.decrypt = original })
}

const LAN = 'http://192.168.1.20:8096'
const DOMAIN = 'https://jelly.example.com'

// The household added someone at the LAN address; Vic joined by invitation at the domain.
function invitedAtTheDomain(extra = {}) {
  const { identityEmail } = require('../server/providers/jellyfinAuth')
  const only = { user: table([
    jfPerson('mum', 'acc1', { jellyfinServerUrl: LAN, jellyfinUserId: 'mum-id', email: identityEmail(LAN, 'mum-id'), jellyfinToken: 'sealed:acc1:mum-token' }),
    jfPerson('vic', 'acc1', { jellyfinServerUrl: DOMAIN, inviteCode: 'INVITE123', jellyfinToken: 'sealed:acc1:vic-token', ...extra }),
  ]), userProviderCredential: table([]), inviteRequest: table([]), jellyfinProfile: table([]) }
  return only
}

test('household install: someone who joined by invitation is found at the server\'s other address, vouched for by an address the household entered', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  const tokens = { 'fresh-token': SERVER_USER_ID, 'vic-token': SERVER_USER_ID, 'mum-token': 'mum-id' }
  // At the LAN address itself, and at a third name of the server.
  for (const now of [LAN, 'http://nas.local:8096']) {
    const { reached } = oneServerAt(t, [LAN, DOMAIN, 'http://nas.local:8096'], tokens)
    const db = invitedAtTheDomain()
    await connect.rememberSignIn(db, encrypt, probeOf(now, 'server-1'), loginOf('server-1'))
    assert.equal(tokenOf(db, 'vic'), 'sealed:acc1:fresh-token', now)
    assert.equal(tokenOf(db, 'mum'), 'sealed:acc1:mum-token', now)
    assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf(now, 'server-1')))?.id, 'vic', now)
    assert.deepEqual(reached.filter((r) => r.origin === DOMAIN), [], 'the address from the invitation is never asked')
  }
})

test('household install: an invitation row naming someone else\'s server user is not vouched for', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  // The invitee's own server claimed Vic's user id; the household's server has never seen the token it gave, or says it is the invitee's own.
  for (const tokens of [{ 'fresh-token': SERVER_USER_ID }, { 'fresh-token': SERVER_USER_ID, 'vic-token': 'invitee-id' }]) {
    const { reached } = oneServerAt(t, [LAN, DOMAIN], tokens)
    const db = invitedAtTheDomain()
    await connect.rememberSignIn(db, encrypt, probeOf('http://nas.local:8096', 'server-1'), loginOf('server-1'))
    assert.equal(tokenOf(db, 'vic'), 'sealed:acc1:vic-token')
    assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('http://nas.local:8096', 'server-1')), null)
    assert.deepEqual(reached.filter((r) => r.origin === DOMAIN), [], 'and its server is never asked')
  }
  // The household's address not answering proves nothing either way.
  const { down } = oneServerAt(t, [LAN, DOMAIN], { 'fresh-token': SERVER_USER_ID, 'vic-token': SERVER_USER_ID })
  down.add(LAN)
  const db = invitedAtTheDomain()
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('http://nas.local:8096', 'server-1')), null)
})

// Jellyfins that keep a person's own settings. `servers`: { origin: { tokens: { token: user }, notes? } }; addresses sharing `notes` are one server.
function serversWithNotes(t, servers) {
  const reached = []
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input)); const server = servers[url.origin]
    const token = /Token="([^"]+)"/.exec(init.headers?.Authorization || '')?.[1]
    reached.push({ origin: url.origin, token })
    const reply = (status, body = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const user = server?.tokens[token]
    if (!user) return reply(401)
    if (url.pathname === '/Users/Me') return reply(200, { Id: user, Name: 'x' })
    if (url.pathname !== '/DisplayPreferences/slicksync') return reply(404)
    if (url.searchParams.get('userId') !== user) return reply(403)
    if (init.method === 'POST') { server.notes[user] = JSON.parse(init.body).CustomPrefs; server.seen?.(server.notes[user]); return reply(204) }
    return reply(200, { Id: 'x', CustomPrefs: server.notes[user] || {} })
  }
  t.after(() => { global.fetch = realFetch })
  return reached
}

test('household install where everyone joined by invitation: found at the server\'s other address, with no sign-in shown to another address', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  const tokens = { 'fresh-token': SERVER_USER_ID, 'vic-token': SERVER_USER_ID }; const notes = {}
  const reached = serversWithNotes(t, { [LAN]: { tokens, notes }, [DOMAIN]: { tokens, notes } })
  const db = invitedAtTheDomain(); db.user.rows.shift()
  assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf(LAN, 'server-1')))?.id, 'vic')
  assert.deepEqual([...new Set(reached.map((r) => `${r.origin} ${r.token}`))].sort(), [`${LAN} fresh-token`, `${DOMAIN} vic-token`].sort(), 'each address sees only its own sign-in')
  assert.deepEqual(notes[SERVER_USER_ID], {}, 'the note is taken away again')
  await connect.rememberSignIn(db, encrypt, probeOf(LAN, 'server-1'), loginOf('server-1'))
  assert.equal(tokenOf(db, 'vic'), 'sealed:acc1:fresh-token')
})

test('household install where everyone joined by invitation: a server that only claims to be the same one finds nobody', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  const real = { tokens: { 'vic-token': SERVER_USER_ID }, notes: {} }
  // Someone signs in at a server of their own that claims Vic's id, and it keeps every note it is given.
  const kept = []
  const fake = { tokens: { 'fresh-token': SERVER_USER_ID }, notes: {}, seen: (n) => kept.push(n) }
  let reached = serversWithNotes(t, { 'http://evil.example.com': fake, [DOMAIN]: real })
  let db = invitedAtTheDomain(); db.user.rows.shift()
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('http://evil.example.com', 'server-1')), null)
  await connect.rememberSignIn(db, encrypt, probeOf('http://evil.example.com', 'server-1'), loginOf('server-1'))
  assert.equal(tokenOf(db, 'vic'), 'sealed:acc1:vic-token')
  assert.ok(reached.every((r) => r.origin !== 'http://evil.example.com' || r.token === 'fresh-token'), 'it never sees the stored sign-in')
  assert.ok(kept.length > 0)

  // The other way round: the invitation holder's server claims Vic's id, and answers any question with a note of its own.
  fake.tokens = { 'vic-token': SERVER_USER_ID }; fake.notes = { [SERVER_USER_ID]: { slicksyncNote: 'made up' } }
  reached = serversWithNotes(t, { [DOMAIN]: fake, [LAN]: { tokens: { 'fresh-token': SERVER_USER_ID }, notes: {} } })
  db = invitedAtTheDomain(); db.user.rows.shift()
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf(LAN, 'server-1')), null)
  assert.ok(reached.every((r) => r.origin !== DOMAIN || r.token === 'vic-token'), 'it never sees the new sign-in')
})

test('household install: an address someone moved themselves to is not asked about anyone else, nor trusted to vouch', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  const { reached } = oneServerAt(t, [LAN, DOMAIN, 'http://moved.example.com'], { 'fresh-token': SERVER_USER_ID, 'vic-token': SERVER_USER_ID })
  const db = invitedAtTheDomain()
  // Added at the LAN address; signing in on their own page has since moved them to a server of their own.
  db.user.rows[0].jellyfinServerUrl = 'http://moved.example.com'
  await connect.rememberSignIn(db, encrypt, probeOf('http://nas.local:8096', 'server-1'), loginOf('server-1'))
  assert.deepEqual(reached.filter((r) => r.origin === 'http://moved.example.com'), [])
  // Their own sign-in may still be asked about there.
  await connect.rememberSignIn(db, encrypt, probeOf('http://nas.local:8096', 'server-1'), { ...loginOf('server-1'), userId: 'mum-id', token: 'mums-new' })
  assert.deepEqual(reached.filter((r) => r.origin === 'http://moved.example.com').map((r) => r.token), ['mums-new'])
})

test('findJellyfinUser: the same address (either scheme) on an instance serving strangers; a proven other name as well on a household install', async (t) => {
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' } })
  const db = twoHouseholds()
  instanceType(t, 'public')
  assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('https://jelly.example.com', 'server-1')))?.id, 'vic1')
  assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('http://jelly.example.com', 'server-1')))?.id, 'vic1', 'the other scheme is the same person, not a second one')
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('https://evil.example.com', 'server-1')), null)
  instanceType(t, 'private')
  assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('http://192.168.1.20:8096', 'server-1')))?.id, 'vic1')
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('other-server'), probeOf('http://192.168.1.20:8096', 'other-server')), null)
})

// What a device id was before households were ever part of it: one per server address and user name.
const headDevice = (url, user) => 'slicksync-' + crypto.createHash('sha256').update(`${url}|${user}`.toLowerCase()).digest('hex').slice(0, 24)

test('the sign-in device is one per address and user name on every kind of install, as it always was', async (t) => {
  const url = 'https://jelly.example.com'
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    assert.equal(jfAuth.signInDeviceId(url, 'Vic'), headDevice(url, 'Vic'), type)
    assert.equal(jfAuth.deviceIdFor(url, 'Vic'), headDevice(url, 'Vic'), type)
    // A caller that still names a household gets the same device.
    assert.equal(jfAuth.signInDeviceId(url, 'Vic', 'acc1'), headDevice(url, 'Vic'), type)
  }
  publicNames(t, ['jelly.example.com'])
  const signIns = fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' } })
  const body = { serverUrl: url, jellyfinUsername: 'Vic', password: 'pw' }
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    signIns.length = 0
    await connect.signInFromBody(body)
    await connect.signInFromBody({ ...body, jellyfinUsername: 'Other' })
    assert.deepEqual(signIns.map((s) => s.device), [headDevice(url, 'Vic'), headDevice(url, 'Other')], type)
  }
})

// ---- the person's own page: POST /api/public-library/authenticate-jellyfin ----

async function servePortal(t, db) {
  quietRecoveryNotice(t)
  const app = express()
  app.use(express.json())
  app.use('/api/public-library', makePublicLibraryRouter({
    prisma: db, DEFAULT_ACCOUNT_ID: 'default', encrypt, decrypt: (v) => v,
    getCachedLibrary: () => [], setCachedLibrary: () => {}, JWT_SECRET: SECRET,
  }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    signIn: async (serverUrl) => {
      const res = await realFetch(`${base}/api/public-library/authenticate-jellyfin`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serverUrl, jellyfinUsername: 'Vic', password: 'pw' }),
      })
      return { status: res.status, body: await res.json() }
    },
  }
}

test('portal sign-in, instance serving strangers: a server claiming another household\'s id signs nobody in and changes nothing', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com', 'evil.example.com'])
  const db = twoHouseholds()
  const portal = await servePortal(t, db)
  const signIns = fakeServers(t, {
    'https://jelly.example.com': { id: 'server-1' },
    // Says it is server-1 and signs in as the server user the households hold.
    'https://evil.example.com': { id: 'server-1', token: 'attackers-token' },
  }, [portal.base])
  const before = JSON.stringify(db)

  const refused = await portal.signIn('https://evil.example.com')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error, 'USER_NOT_FOUND')
  assert.equal(refused.body.sessionToken, undefined)
  assert.equal(JSON.stringify(db), before, 'no household was changed')
  assert.equal(signIns[0].device, headDevice('https://evil.example.com', 'Vic'))
})

test('portal sign-in, household install: someone whose stored sign-in has ended is told to use the address they joined with', async (t) => {
  instanceType(t, 'private'); openSealed(t)
  const db = invitedAtTheDomain()
  db.group = table([{ id: 'g1', accountId: 'acc1', isActive: true, userIds: JSON.stringify(['vic']) }])
  const portal = await servePortal(t, db)
  // Nothing vouches: the household's address no longer knows the stored token.
  fakeServers(t, { 'http://nas.local:8096': { id: 'server-1' }, [LAN]: { id: 'server-1' }, [DOMAIN]: { id: 'server-1' } }, [portal.base])
  const before = JSON.stringify(db)
  const elsewhere = await portal.signIn('http://nas.local:8096')
  assert.equal(elsewhere.status, 403)
  assert.match(elsewhere.body.message, /different address for this server/)
  assert.equal(JSON.stringify(db), before, 'nothing was changed')
  // At the address they joined with it just works.
  const there = await portal.signIn(DOMAIN)
  assert.equal(there.status, 200, JSON.stringify(there.body))
  assert.equal(there.body.user.id, 'vic')
})

test('portal sign-in, instance serving strangers: the address the person was added with signs them in, and every household holding that server user takes the token', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  const db = twoHouseholds()
  const portal = await servePortal(t, db)
  const signIns = fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'real-fresh-token' } }, [portal.base])

  const ok = await portal.signIn('https://jelly.example.com')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'vic1')
  assert.equal(jwt.verify(ok.body.sessionToken, SECRET).sub, 'vic1')
  // The server retired the token both households held for this device, so both take the new one.
  assert.deepEqual(storedTokens(db), bothTake('real-fresh-token'))
  assert.equal(signIns.length, 1, 'one sign-in on the server, not one per household')
  assert.equal(signIns[0].device, headDevice('https://jelly.example.com', 'Vic'))
})

test('portal sign-in, instance serving strangers: the other scheme finds the same person and the stored address is not rewritten', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  const db = twoHouseholds()
  const portal = await servePortal(t, db)
  fakeServers(t, {
    'http://jelly.example.com': { id: 'server-1', token: 'plain-http-token' },
    'http://jelly.example.com:8096': { id: 'server-1', token: 'other-port-token' },
  }, [portal.base])

  const ok = await portal.signIn('http://jelly.example.com')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'vic1')
  assert.equal(db.user.rows.find((u) => u.id === 'vic1').jellyfinServerUrl, 'https://jelly.example.com', 'still the address the admin added')
  assert.equal(db.user.rows.find((u) => u.id === 'vic2').jellyfinServerUrl, 'https://jelly.example.com')
  assert.deepEqual(storedTokens(db), bothTake('plain-http-token'))
  // An address that only shares the host is somebody else's.
  const refused = await portal.signIn('http://jelly.example.com:8096')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error, 'USER_NOT_FOUND')
  assert.deepEqual(storedTokens(db), bothTake('plain-http-token'), 'the other port\'s token went nowhere')
})

test('portal sign-in, household install: the address someone joined at still works after theirs moved and that sign-in ended', async (t) => {
  instanceType(t, 'private'); quietRecoveryNotice(t); openSealed(t)
  const { identityEmail } = require('../server/providers/jellyfinAuth')
  const db = twoHouseholds()
  dropRows(db.user, (u) => u.id !== 'vic1')
  const vic = db.user.rows[0]
  const moved = () => Object.assign(vic, { inviteCode: 'INVITE123', email: identityEmail('https://jelly.example.com', SERVER_USER_ID), jellyfinServerUrl: 'http://192.168.1.20:8096', jellyfinToken: 'sealed:acc1:ended-token' })
  moved()
  const portal = await servePortal(t, db)
  // No server knows the stored sign-in any more, as after a backup from before someone's last sign-in.
  fakeServers(t, {
    'https://jelly.example.com': { id: 'server-1', token: 'fresh-token' },
    'https://jelly.example.com:8920': { id: 'server-1', token: 'other-port-token' },
    'https://evil.example.com': { id: 'server-1', token: 'attackers-token' },
  }, [portal.base])

  // Neither another server claiming the id, nor another port of the same host.
  for (const url of ['https://evil.example.com', 'https://jelly.example.com:8920']) {
    const before = JSON.stringify(vic)
    const refused = await portal.signIn(url)
    assert.equal(refused.status, 403, url)
    assert.equal(refused.body.error, 'USER_AT_OTHER_ADDRESS', url)
    assert.equal(JSON.stringify(vic), before, url)
  }
  // An admin adding them again at that address is told who it is.
  assert.equal((await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('https://jelly.example.com', 'server-1')))?.id, 'vic1')
  assert.equal(await connect.findJellyfinUser(db, 'acc1', loginOf('server-1'), probeOf('https://evil.example.com', 'server-1')), null)
  // A new sign-in is not left next to the address it was never shown to belong to.
  await connect.rememberSignIn(db, encrypt, probeOf('https://jelly.example.com', 'server-1'), loginOf('server-1'))
  assert.equal(vic.jellyfinToken, 'sealed:acc1:ended-token')

  const ok = await portal.signIn('https://jelly.example.com')
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.user.id, 'vic1')
  assert.equal(vic.jellyfinServerUrl, 'https://jelly.example.com')
  assert.equal(vic.jellyfinToken, 'sealed:acc1:fresh-token')
})

test('portal sign-in, household install: a server claiming the household server\'s id signs nobody in and changes nothing', async (t) => {
  instanceType(t, 'private')
  const db = twoHouseholds()
  dropRows(db.user, (u) => u.accountId !== 'acc1') // one household, as a private install is
  const portal = await servePortal(t, db)
  fakeServers(t, {
    'https://jelly.example.com': { id: 'server-1', token: 'real-token' },
    // Says it is server-1 and signs anyone in as the member.
    'https://evil.example.com': { id: 'server-1', token: 'attackers-token' },
  }, [portal.base])
  const before = JSON.stringify(db)

  const refused = await portal.signIn('https://evil.example.com')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error, 'USER_AT_OTHER_ADDRESS')
  assert.equal(refused.body.sessionToken, undefined)
  assert.equal(JSON.stringify(db), before, 'no address or token was rewritten')
})

test('portal sign-in, household install: the same server at another address finds the person', async (t) => {
  instanceType(t, 'private')
  const db = twoHouseholds()
  dropRows(db.user, (u) => u.accountId !== 'acc1') // one household, as a private install is
  const portal = await servePortal(t, db)
  // One server by two names: the token it gives on the LAN name works at the stored address too.
  fakeServers(t, { 'http://192.168.1.20:8096': { id: 'server-1', token: 'lan-token' }, 'https://jelly.example.com': { id: 'server-1', token: 'lan-token' } }, [portal.base])

  const ok = await portal.signIn('http://192.168.1.20:8096')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'vic1')
  assert.equal(tokenOf(db, 'vic1'), 'sealed:acc1:lan-token')
  assert.equal(db.user.rows.find((u) => u.id === 'vic1').jellyfinServerUrl, 'http://192.168.1.20:8096')
})

test('portal sign-in: only the person\'s own household\'s groups can put them in a group', async (t) => {
  instanceType(t, 'private')
  const db = twoHouseholds()
  // vic1 is named by another household's group only.
  db.group.rows[0].userIds = JSON.stringify(['mate1'])
  db.group.rows[1].userIds = JSON.stringify(['mate2', 'vic1'])
  const portal = await servePortal(t, db)
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' } }, [portal.base])
  const refused = await portal.signIn('https://jelly.example.com')
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error, 'USER_NOT_IN_GROUP')
})

test('portal sign-in, public: a server user held in two households is signed in to the household that can have them', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  const db = twoHouseholds()
  // The older household has them switched off; the other has them active and in a group.
  db.user.rows[0].isActive = false
  db.user.rows[0].createdAt = new Date('2026-01-01')
  db.user.rows[1].createdAt = new Date('2026-03-01')
  db.user.rows.reverse() // the order the rows happen to be read in must not decide it
  const portal = await servePortal(t, db)
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'newest-token' } }, [portal.base])
  const ok = await portal.signIn('https://jelly.example.com')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.id, 'vic2')
})

// A sign-in on the person's page retires the token SlickSync stored for that device
// whether or not the page lets the person in, so the stored rows take the new one regardless.
const TURNED_AWAY = {
  // The same server user is a person in both households, so it takes both being turned away.
  'a person who is inactive': { error: 'USER_NOT_ACTIVE', arrange: (db) => { db.user.rows[0].isActive = false; db.user.rows[1].isActive = false } },
  'a person in no group': { error: 'USER_NOT_IN_GROUP', arrange: (db) => { db.group.rows[0].userIds = JSON.stringify(['mate1']); db.group.rows[1].userIds = JSON.stringify(['mate2']) } },
  'a login nobody here is signed in as': {
    error: 'USER_NOT_FOUND',
    // Only a merged-in login, a waiting invite request and a profile hold it - no person is that server user.
    arrange: (db) => {
      db.user.rows[0].jellyfinUserId = 'another-server-user'
      db.user.rows[1].jellyfinUserId = 'another-server-user'
      db.jellyfinProfile.rows.length = 0
    },
  },
}
for (const type of ['public', 'private']) {
  for (const [who, { error, arrange }] of Object.entries(TURNED_AWAY)) {
    test(`portal sign-in (${type}): ${who} is turned away, and what is stored for them still takes the new token`, async (t) => {
      instanceType(t, type)
      publicNames(t, ['jelly.example.com'])
      const db = twoHouseholds()
      arrange(db)
      const portal = await servePortal(t, db)
      fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'newest-token' } }, [portal.base])

      const refused = await portal.signIn('https://jelly.example.com')
      assert.equal(refused.status, 403)
      assert.equal(refused.body.error, error)
      assert.equal(refused.body.sessionToken, undefined)
      const stored = storedTokens(db)
      const fresh = bothTake('newest-token')
      assert.deepEqual(stored.credentials, fresh.credentials)
      assert.deepEqual(stored.requests, fresh.requests)
      if (error === 'USER_NOT_FOUND') {
        assert.deepEqual(stored.users, ['sealed:acc1:old-token', 'sealed:acc2:old-token'], 'they are not that server user')
      } else {
        assert.deepEqual(stored.users, fresh.users)
        assert.deepEqual(stored.profiles, fresh.profiles)
      }
    })
  }
}

// ---- the admin's Reconnect and an invitation ----

async function serveReconnect(t, db) {
  quietRecoveryNotice(t)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.appAccountId = 'acc1'; next() })
  app.use('/api/jellyfin', makeJellyfinRouter({ prisma: db, getAccountId: () => 'acc1', encrypt, decrypt: (v) => v, assignUserToGroup: async () => {} }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    connect: async (body) => realFetch(`${base}/api/jellyfin/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serverUrl: 'https://jelly.example.com', jellyfinUsername: 'Vic', password: 'pw', ...body }),
    }),
  }
}

test('Reconnect: everyone holding the server user takes the token, from the one device per address and user name', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  const db = twoHouseholds()
  const admin = await serveReconnect(t, db)
  const signIns = fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'reconnect-token' } }, [admin.base])

  const res = await admin.connect({ userId: 'vic1' })
  assert.equal(res.status, 200, await res.text())
  assert.deepEqual(storedTokens(db), bothTake('reconnect-token'))
  assert.equal(signIns[0].device, headDevice('https://jelly.example.com', 'Vic'))
})

test('Reconnect: a sign-in the admin\'s request then refuses as already added still hands over the fresh token', async (t) => {
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    publicNames(t, ['jelly.example.com'])
    const db = twoHouseholds()
    const admin = await serveReconnect(t, db)
    fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'refused-token' } }, [admin.base])

    // Reconnecting mate1 with vic1's login: that server user is already added as vic1.
    const refused = await admin.connect({ userId: 'mate1' })
    assert.equal(refused.status, 409, type)
    assert.deepEqual(storedTokens(db), bothTake('refused-token'), type)
    assert.equal(tokenOf(db, 'mate1'), 'sealed:acc1:mate-token', type)
  }
})

test('an invitation holder\'s sign-in is handed to everyone holding the server user, from the one device per address and user name', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  quietRecoveryNotice(t)
  const db = twoHouseholds()
  db.invitation = table([{ id: 'inv1', inviteCode: 'JOINCODE', accountId: 'acc1', isActive: true, maxUses: 0, currentUses: 0, expiresAt: null, groupName: null }])
  // The person being invited is not added yet: nobody in either household holds the login as a user.
  dropRows(db.user, (u) => u.jellyfinUserId === SERVER_USER_ID)
  db.userProviderCredential.rows.length = 0
  db.jellyfinProfile.rows.length = 0
  const app = express()
  app.use(express.json())
  app.use('/invite', makeInvitationsRouter.createPublicRouter({ prisma: db, encrypt, decrypt: (v) => v, assignUserToGroup: async () => {} }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const signIns = fakeServers(t, { 'https://jelly.example.com': { id: 'server-1', token: 'invite-token' } }, [base])

  const res = await realFetch(`${base}/invite/JOINCODE/request`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Vic', jellyfin: { serverUrl: 'https://jelly.example.com', jellyfinUsername: 'Vic', password: 'pw' } }),
  })
  assert.equal(res.status, 200, await res.text())
  // Both households' waiting requests took the fresh token, each sealed for its own.
  assert.equal(db.inviteRequest.rows.find((r) => r.id === 'req1').jellyfinToken, 'sealed:acc1:invite-token')
  assert.equal(db.inviteRequest.rows.find((r) => r.id === 'req2').jellyfinToken, 'sealed:acc2:invite-token')
  assert.equal(signIns[0].device, headDevice('https://jelly.example.com', 'Vic'))
})

// ---- the request itself: a redirect is held to the same rule as the address ----

const INTERNAL_TARGETS = ['http://127.0.0.1:8096/System/Info/Public', 'http://192.168.1.10:8096/System/Info/Public', 'http://[::1]/System/Info/Public', 'http://169.254.169.254/latest/meta-data/']

test('instance serving strangers: an address that redirects to the network behind this server is refused before it is asked', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com'])
  for (const target of INTERNAL_TARGETS) {
    const asked = []
    global.fetch = async (input) => {
      asked.push(String(input))
      return new Response(null, { status: 302, headers: { location: target } })
    }
    await assert.rejects(
      () => jfAuth.probeServer('https://jelly.example.com'),
      (e) => e.status === 400 && e.message === 'That address is on a private network, which this instance cannot reach',
      target,
    )
    assert.deepEqual(asked, ['https://jelly.example.com/System/Info/Public'], target)
  }
  global.fetch = realFetch
})

test('instance serving strangers: a redirect to another public address is still followed', async (t) => {
  instanceType(t, 'public')
  publicNames(t, ['jelly.example.com', 'media.example.com'])
  global.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.origin === 'http://jelly.example.com') return new Response(null, { status: 301, headers: { location: `https://media.example.com${url.pathname}` } })
    if (url.pathname === '/System/Info/Public') {
      return Object.defineProperty(new Response(JSON.stringify({ Id: 'server-1', ServerName: 'Example', ProductName: 'Jellyfin Server' }), { status: 200, headers: { 'content-type': 'application/json' } }), 'url', { value: url.href })
    }
    return new Response('{}', { status: 404 })
  }
  t.after(() => { global.fetch = realFetch })
  const probe = await jfAuth.probeServer('http://jelly.example.com')
  assert.equal(probe.serverId, 'server-1')
  assert.equal(probe.serverUrl, 'https://media.example.com', 'signing in happens where the server really is')
  assert.equal(probe.askedUrl, 'http://jelly.example.com')
})

test('an address the server sends on elsewhere signs in where it lands, and finds whoever was added at either', async (t) => {
  for (const type of ['private', 'public']) {
    instanceType(t, type); quietRecoveryNotice(t)
    publicNames(t, ['jelly.example.com', 'www.example.com'])
    const posted = []
    // http goes to https, and the bare name to the path Jellyfin lives under.
    global.fetch = async (input, init = {}) => {
      const url = new URL(String(input))
      const to = url.protocol === 'http:' ? `https://${url.host}${url.pathname}` : url.host === 'www.example.com' && !url.pathname.startsWith('/media') ? `https://www.example.com/media${url.pathname}` : null
      if (to) return Object.defineProperty(new Response(null, { status: 301, headers: { location: to } }), 'url', { value: url.href })
      const path = url.pathname.replace(/^\/media/, '')
      const body = path === '/System/Info/Public' ? { Id: 'server-1', ServerName: 'Example', ProductName: 'Jellyfin Server' }
        : path === '/Users/AuthenticateByName' && init.method === 'POST' && init.body ? (posted.push(url.href), { AccessToken: 'fresh-token', User: { Id: SERVER_USER, ServerId: 'server-1', Name: 'Vic' } })
        : null
      return Object.defineProperty(new Response(JSON.stringify(body || {}), { status: body ? 200 : 401, headers: { 'content-type': 'application/json' } }), 'url', { value: url.href })
    }
    for (const [typed, lands] of [['http://jelly.example.com', 'https://jelly.example.com'], ['jelly.example.com', 'https://jelly.example.com'], ['http://www.example.com', 'https://www.example.com/media']]) {
      posted.length = 0
      const { probe, login } = await connect.signInFromBody({ serverUrl: typed, jellyfinUsername: 'Vic', password: 'pw' })
      assert.equal(probe.serverUrl, lands, typed)
      assert.deepEqual(posted, [`${lands}/Users/AuthenticateByName`], typed)
      for (const storedAt of [lands, 'http://' + new URL(lands).host]) {
        const db = twoHouseholds()
        for (const row of db.user.rows) row.jellyfinServerUrl = storedAt
        const found = await connect.findJellyfinUser(db, 'acc1', login, probe)
        // Typing the address without http:// asks https first, so nothing says http was ever this server's bare name.
        if (storedAt === 'http://www.example.com' && typed !== storedAt) continue
        assert.equal(found?.id, 'vic1', `${type}: typed ${typed}, added at ${storedAt}`)
      }
    }
  }
  t.after(() => { global.fetch = realFetch })
})

test('a server that sends https down to http keeps the address that was typed', async (t) => {
  instanceType(t, 'private')
  global.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.protocol === 'https:') return new Response(null, { status: 302, headers: { location: `http://${url.host}${url.pathname}` } })
    return Object.defineProperty(new Response(JSON.stringify({ Id: 'server-1', ProductName: 'Jellyfin Server' }), { status: 200 }), 'url', { value: url.href })
  }
  t.after(() => { global.fetch = realFetch })
  assert.equal((await jfAuth.probeServer('https://jelly.example.com')).serverUrl, 'https://jelly.example.com')
})

test('instance serving strangers: an internal address itself is still refused', async (t) => {
  instanceType(t, 'public')
  publicNames(t, [])
  for (const address of ['http://127.0.0.1:8096', 'http://192.168.1.10:8096', 'http://localhost:8096']) {
    await assert.rejects(() => jfAuth.probeServer(address), (e) => e.status === 400 && /private network/.test(e.message), address)
  }
})

test('household install: a server on its own network, and a redirect to another one, work as they always did', async (t) => {
  instanceType(t, 'private')
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
  const target = await listen(http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ Id: 'server-1', ServerName: 'Example', ProductName: 'Jellyfin Server' }))
  }))
  const front = await listen(http.createServer((req, res) => {
    res.statusCode = 302
    res.setHeader('location', `http://127.0.0.1:${target.address().port}${req.url}`)
    res.end()
  }))
  t.after(() => { target.close(); front.close() })
  const direct = await jfAuth.jfRequest(`http://127.0.0.1:${target.address().port}`, '/System/Info/Public')
  assert.equal(direct.Id, 'server-1')
  const redirected = await jfAuth.jfRequest(`http://127.0.0.1:${front.address().port}`, '/System/Info/Public')
  assert.equal(redirected.Id, 'server-1')
  const probe = await jfAuth.probeServer(`http://127.0.0.1:${front.address().port}`)
  assert.equal(probe.serverId, 'server-1')
  assert.equal(probe.serverUrl, `http://127.0.0.1:${target.address().port}`, 'through the real fetch too')
})

// AIOStreams gives one configuration several sign-in addresses (plain, a picker
// holding the UUID and an encrypted password, an alias, personal ones) and
// numbers a person the same on each; the number holds the configuration's UUID.
// Someone added at one is found, and handed fresh sign-ins, at any other of the
// same AIOStreams - on both kinds of install - and never at another AIOStreams.
const AIO_CONFIG = '0f8fad5b-d9cb-469f-a165-70867728950e'
const AIO_PICKER = `https://aio.example.com/jellyfin/${AIO_CONFIG}/eyJpIjoiMDEyMzQ1Njc4OWFiY2RlZiIsImUiOiJhYmMiLCJ0IjoiYSJ9`
function aioHouseholds(storedAt) {
  const db = twoHouseholds()
  for (const row of [...db.user.rows, ...db.userProviderCredential.rows, ...db.inviteRequest.rows]) row.jellyfinServerUrl = storedAt
  for (const row of db.user.rows) { row.jellyfinServerKind = 'aiostreams'; row.jellyfinServerId = 'aio-1' }
  return db
}
const aioProbe = (url) => ({ serverUrl: url, serverId: 'aio-1', kind: 'aiostreams' })

test('AIOStreams: someone added at the picker address takes the sign-in made at the plain address, and the other way round', async (t) => {
  for (const type of ['public', 'private']) {
    for (const [stored, used] of [[AIO_PICKER, 'https://aio.example.com/jellyfin'], ['https://aio.example.com/jellyfin', AIO_PICKER], [AIO_PICKER, 'https://aio.example.com/jellyfin/u/family']]) {
      instanceType(t, type)
      quietRecoveryNotice(t)
      const db = aioHouseholds(stored)
      await connect.rememberSignIn(db, encrypt, aioProbe(used), { ...loginOf('aio-1'), serverId: 'aio-1' })
      assert.deepEqual(storedTokens(db), bothTake('fresh-token'), `${type}: ${stored} <- ${used}`)
      assert.equal(tokenOf(db, 'mate1'), 'sealed:acc1:mate-token')
      const found = await connect.findJellyfinUser(db, 'acc1', { ...loginOf('aio-1'), serverId: 'aio-1' }, aioProbe(used))
      assert.equal(found?.id, 'vic1', `${type}: Add User finds who is already there`)
    }
  }
})

test('AIOStreams: the same user id at another AIOStreams, or under another path on the same host, changes nothing', async (t) => {
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    for (const used of ['https://other.example.com/jellyfin', 'https://aio.example.com/other/jellyfin', `https://aio.example.com/jellyfin/${AIO_CONFIG}`]) {
      const db = aioHouseholds(AIO_PICKER)
      const before = JSON.stringify(db)
      // A household install proves other names by asking them; these answer nothing.
      fakeServers(t, {})
      await connect.rememberSignIn(db, encrypt, aioProbe(used), { ...loginOf('aio-1'), serverId: 'aio-1' })
      assert.equal(JSON.stringify(db), before, `${type}: ${used}`)
    }
  }
})

test('AIOStreams: a household user already added on their own at the plain address is that person, not a new profile, when the owner is at the picker address', async (t) => {
  for (const type of ['public', 'private']) {
    instanceType(t, type)
    const household = require('../server/utils/jellyfinProfiles')
    const db = {
      user: table([
        jfPerson('owner', 'acc1', { jellyfinServerUrl: AIO_PICKER, jellyfinServerKind: 'aiostreams', jellyfinUserId: 'owner-id' }),
        jfPerson('sam', 'acc1', { jellyfinServerUrl: 'https://aio.example.com/jellyfin', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'sam-id' }),
        jfPerson('elsewhere', 'acc1', { jellyfinServerUrl: 'https://other.example.com/jellyfin', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'kim-id' }),
      ]),
      jellyfinProfile: table([]),
    }
    const owner = db.user.rows[0]
    await household.saveHousehold(db, encrypt, owner, [
      { jellyfinUserId: 'sam-id', name: 'Sam', token: null, needsPin: true },
      { jellyfinUserId: 'kim-id', name: 'Kim', token: null, needsPin: true },
    ])
    const own = Object.fromEntries(db.jellyfinProfile.rows.map((p) => [p.name, p.ownUserId]))
    assert.deepEqual(own, { Sam: 'sam', Kim: null }, type)
  }
})

// A household user's name on AIOStreams depends on the address: "Sam" on a
// sign-in picker, "<uuid>/Sam" on the plain address. An owner whose stored
// address moved to another of their configuration's addresses (an alias that
// gave way to the plain one) still signs their household in.
test('AIOStreams: a profile saved at a picker address signs in once the owner is at the plain address, and the other way round', async (t) => {
  const household = require('../server/utils/jellyfinProfiles')
  const original = jfAuth.authenticateByName
  t.after(() => { jfAuth.authenticateByName = original })
  const cases = [
    { at: 'https://aio.example.com/jellyfin', saved: 'Sam', tried: `${AIO_CONFIG}/Sam` },
    { at: 'https://aio.example.com/jellyfin/u/family', saved: `${AIO_CONFIG}/Sam`, tried: 'Sam' },
    { at: AIO_PICKER, saved: 'Sam', tried: 'Sam' },
    { at: 'https://aio.example.com/jellyfin', saved: `${AIO_CONFIG}/Sam`, tried: `${AIO_CONFIG}/Sam` },
  ]
  for (const c of cases) {
    const tries = []
    jfAuth.authenticateByName = async (url, name, secret) => {
      tries.push(name)
      const ok = url === c.at && secret === 'pw/1234' && name === c.tried
      if (!ok) throw Object.assign(new Error('Invalid username or password'), { status: 401 })
      return { userId: 'sam-id', token: 'sam-token', userName: 'Sam' }
    }
    const profile = { id: 'prof-sam', accountId: 'acc1', ownerUserId: 'owner', jellyfinUserId: 'sam-id', name: 'Sam', loginName: c.saved, token: null, needsPin: true }
    const db = { user: table([]), userProviderCredential: table([]), inviteRequest: table([]), jellyfinProfile: table([profile]) }
    const owner = jfPerson('owner', 'acc1', { jellyfinServerUrl: c.at, jellyfinServerKind: 'aiostreams', aioConfigId: AIO_CONFIG })
    await household.signInProfile(db, encrypt, { profile, owner, password: 'pw', pin: '1234' })
    assert.equal(db.jellyfinProfile.rows[0].token, 'sealed:acc1:sam-token', `${c.at} with ${c.saved}: tried ${tries.join(', ')}`)
  }
})

test('a household user added as a person of their own takes over the profile and its Keep in step place', async (t) => {
  publicNames(t, ['jelly.example.com'])
  const db = {
    user: table([jfPerson('owner', 'acc1', { jellyfinUserId: 'main-user' })]), userProviderCredential: table([]), inviteRequest: table([]), group: table([]),
    // The same name on somebody else's account is not theirs.
    jellyfinProfile: table([
      { id: 'prof1', accountId: 'acc1', ownerUserId: 'owner', jellyfinUserId: SERVER_USER_ID, name: 'Vic', token: 'x', ownUserId: null, skip: false },
      { id: 'prof2', accountId: 'acc1', ownerUserId: 'owner', jellyfinUserId: 'someone-else', name: 'Lou', token: 'y', ownUserId: null, skip: false },
    ]),
    watchSyncSetting: table([{ userId: 'ana', accountId: 'acc1', members: JSON.stringify([{ side: 'owner|jellyfin:Vic', mode: 'both' }, { side: 'owner|jellyfin:Lou', mode: 'receive' }]) }]),
  }
  for (const tb of Object.values(db)) {
    tb.updateMany = async ({ where, data }) => { const m = tb.rows.filter((r) => match(r, where)); m.forEach((r) => Object.assign(r, data)); return { count: m.length } }
  }
  const app = express(); app.use(express.json())
  app.use('/jf', makeJellyfinRouter({ prisma: db, getAccountId: () => 'acc1', encrypt, decrypt: (v) => v }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  fakeServers(t, { 'https://jelly.example.com': { id: 'server-1' } }, [base])
  const res = await realFetch(`${base}/jf/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serverUrl: 'https://jelly.example.com', jellyfinUsername: 'Vic', password: 'pw' }) })
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.deepEqual(db.jellyfinProfile.rows.map((r) => r.ownUserId), [body.user.id, null])
  assert.deepEqual(JSON.parse(db.watchSyncSetting.rows[0].members), [{ side: `${body.user.id}|jellyfin`, mode: 'both' }, { side: 'owner|jellyfin:Lou', mode: 'receive' }])
})
