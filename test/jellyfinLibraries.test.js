// Which Jellyfin libraries each group sees (server/utils/jellyfinHouseholdServers.js),
// against a stand-in Jellyfin server and database.
const test = require('node:test')
const assert = require('node:assert/strict')

const enc = require('../server/utils/encryption')
enc.encrypt = (t) => `enc:${t}`
enc.decrypt = (t) => String(t).replace(/^enc:/, '')
require('../server/utils/jellyfinConnect').rememberSignIn = async () => {}
const jfAuth = require('../server/providers/jellyfinAuth')
const servers = require('../server/utils/jellyfinHouseholdServers')

const URL = 'https://jf.example.invalid'
const LIBS = [
  { Name: 'Movies', ItemId: 'aaaaaaaa-0000-0000-0000-000000000001' },
  { Name: 'Shows', ItemId: 'aaaaaaaa-0000-0000-0000-000000000002' },
  { Name: 'Anime', ItemId: 'aaaaaaaa-0000-0000-0000-000000000003' },
]
const id = (n) => LIBS[n - 1].ItemId.replace(/-/g, '')

function fakeJellyfin() {
  const users = new Map()
  const writes = []
  let n = 0
  const add = (Name, { admin = false, password = '', policy = {} } = {}) => {
    const Id = `${(++n).toString(16).padStart(8, '0')}aaaabbbbccccddddeeeeffff`
    users.set(Id, { Id, Name, password, Policy: { IsAdministrator: admin, IsDisabled: false, AccessSchedules: [{ DayOfWeek: 'Sunday' }], EnableAllFolders: true, EnabledFolders: [], ...policy } })
    return Id
  }
  const state = { libs: LIBS }
  jfAuth.jfRequest = async (base, path, opts = {}) => {
    const method = opts.method || 'GET'
    let m
    if (path === '/Users' && method === 'GET') return [...users.values()].map((u) => ({ ...u, Policy: { ...u.Policy } }))
    if (path === '/Library/VirtualFolders') { if (state.libs instanceof Error) throw state.libs; return state.libs }
    if (path === '/Users/New' && method === 'POST') return users.get(add(opts.body.Name, { password: opts.body.Password }))
    if ((m = /^\/Users\/(\w+)$/.exec(path)) && method === 'GET') return { ...users.get(m[1]), Policy: { ...users.get(m[1]).Policy } }
    if ((m = /^\/Users\/(\w+)\/Policy$/.exec(path))) { users.get(m[1]).Policy = { ...opts.body }; writes.push({ id: m[1], body: opts.body }); return null }
    if ((m = /^\/QuickConnect\/Authorize/.exec(path))) return true
    throw new Error(`unexpected ${method} ${path}`)
  }
  jfAuth.authenticateByName = async (base, name, pw) => {
    const u = [...users.values()].find((x) => x.Name === name && x.password === pw)
    return { serverUrl: base, serverId: 'srv1', token: `tok-${u.Id}`, userId: u.Id, userName: u.Name, isAdmin: false }
  }
  jfAuth.quickConnectInitiate = async () => ({ code: '700000', secret: 's-700000', deviceId: 'd' })
  jfAuth.quickConnectAuthenticate = async (base) => ({ serverUrl: base, serverId: 'srv1', token: 'tok', userId: [...users.keys()][1], userName: 'x', isAdmin: false })
  return { users, add, writes, state }
}

function fakeDb(people, groups) {
  let sync = {}
  const creds = []
  const matches = (row, where) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k])
    if (v === null) return row[k] == null
    return row[k] === v
  })
  const prisma = {
    appAccount: {
      findUnique: async () => ({ sync: JSON.parse(JSON.stringify(sync)) }),
      update: async ({ data }) => { sync = JSON.parse(JSON.stringify(data.sync)) },
    },
    group: { findMany: async ({ where }) => groups.filter((g) => matches(g, where)) },
    user: { findMany: async ({ where }) => people.filter((p) => matches(p, where)) },
    userProviderCredential: {
      findMany: async ({ where }) => creds.filter((c) => matches(c, where)),
      findUnique: async ({ where }) => creds.find((c) => c.id === where.id) || null,
      create: async ({ data }) => { creds.push({ id: `c${creds.length}`, ...data }) },
      update: async ({ where, data }) => Object.assign(creds.find((c) => c.id === where.id), data),
      deleteMany: async () => {},
    },
  }
  return { prisma, get sync() { return sync }, set sync(v) { sync = v } }
}

const person = (pid, username) => ({ id: pid, username, accountId: 'acc', isActive: true, expiresAt: null, providerType: 'stremio' })
const group = (gid, ...ids) => ({ id: gid, accountId: 'acc', isActive: true, userIds: JSON.stringify(ids) })

function setup({ libraries, alsoExisting } = {}) {
  const jf = fakeJellyfin()
  jf.add('owner', { admin: true, password: 'x' })
  const garyId = jf.add('Gary', { password: 'his-own' })
  const people = [person('p-sarah', 'Sarah'), person('p-gary', 'gary'), person('p-lee', 'Lee')]
  const groups = [group('g-kids', 'p-sarah', 'p-gary'), group('g-adults', 'p-lee', 'p-sarah')]
  const db = fakeDb(people, groups)
  db.sync = { jellyfinHouseholdServers: { s1: { id: 's1', name: 'Home', url: URL, serverId: 'srv1', key: 'enc:KEY', groupIds: ['g-kids', 'g-adults'], accounts: {}, libraries, alsoExisting, libraryManaged: !!libraries } } }
  return { jf, db, garyId }
}
const policyOf = (jf, name) => [...jf.users.values()].find((u) => u.Name === name).Policy

test('a group with a pick limits the accounts SlickSync makes; a group on all keeps them on all', async () => {
  const { jf, db } = setup({ libraries: { 'g-kids': [id(1), id(2)] } })
  await servers.syncServer(db.prisma, 'acc', 's1')
  assert.equal(policyOf(jf, 'Lee').EnableAllFolders, true)
  // Sarah is in both groups: one is "all", so she sees everything.
  assert.equal(policyOf(jf, 'Sarah').EnableAllFolders, true)
})

test('someone in two groups with picks sees both; other policy fields are kept', async () => {
  const { jf, db } = setup({ libraries: { 'g-kids': [id(1)], 'g-adults': [id(2)] } })
  await servers.syncServer(db.prisma, 'acc', 's1')
  const sarah = policyOf(jf, 'Sarah')
  assert.equal(sarah.EnableAllFolders, false)
  assert.deepEqual([...sarah.EnabledFolders].sort(), [LIBS[0].ItemId, LIBS[1].ItemId])
  assert.deepEqual(sarah.AccessSchedules, [{ DayOfWeek: 'Sunday' }])
  assert.equal(sarah.IsDisabled, false)
  assert.deepEqual(policyOf(jf, 'Lee').EnabledFolders, [LIBS[1].ItemId])
})

test('a library added later is off for a pick; a changed account is put back on the next pass', async () => {
  const { jf, db } = setup({ libraries: { 'g-kids': [id(1)], 'g-adults': [id(1)] } })
  await servers.syncServer(db.prisma, 'acc', 's1')
  jf.state.libs = [...LIBS, { Name: 'Music', ItemId: 'aaaaaaaa-0000-0000-0000-000000000004' }]
  assert.deepEqual(policyOf(jf, 'Lee').EnabledFolders, [LIBS[0].ItemId])
  // Someone widens it on the Jellyfin dashboard.
  const lee = [...jf.users.values()].find((u) => u.Name === 'Lee')
  lee.Policy.EnableAllFolders = true
  const before = jf.writes.length
  const changes = await servers.syncServer(db.prisma, 'acc', 's1', { add: false })
  assert.equal(policyOf(jf, 'Lee').EnableAllFolders, false)
  assert.deepEqual(policyOf(jf, 'Lee').EnabledFolders, [LIBS[0].ItemId])
  assert.deepEqual(changes.filter((c) => c.action === 'libraries').map((c) => c.name), ['Lee'])
  assert.equal(jf.writes.length, before + 1)
  // Nothing wrong now: no further writes.
  assert.deepEqual((await servers.syncServer(db.prisma, 'acc', 's1', { add: false })).filter((c) => c.action === 'libraries'), [])
  assert.equal((await servers.listServers(db.prisma, 'acc'))[0].libraryCount, 4)
})

test('an account that was already there is left alone unless the switch is on', async () => {
  const off = setup({ libraries: { 'g-kids': [id(1)], 'g-adults': [id(1)] } })
  await servers.syncServer(off.db.prisma, 'acc', 's1')
  assert.equal(policyOf(off.jf, 'Gary').EnableAllFolders, true)

  const on = setup({ libraries: { 'g-kids': [id(1)], 'g-adults': [id(1)] }, alsoExisting: true })
  await servers.syncServer(on.db.prisma, 'acc', 's1')
  assert.deepEqual(policyOf(on.jf, 'Gary').EnabledFolders, [LIBS[0].ItemId])
  // Never an administrator.
  assert.equal(policyOf(on.jf, 'owner').EnableAllFolders, true)
})

test('updateServer keeps picks only for groups it is given to, and refuses an empty pick', async () => {
  const { db } = setup()
  await servers.updateServer(db.prisma, 'acc', 's1', { libraries: { 'g-kids': [LIBS[0].ItemId], 'g-adults': null }, alsoExisting: true })
  let s = db.sync.jellyfinHouseholdServers.s1
  assert.deepEqual(s.libraries, { 'g-kids': [id(1)] })
  assert.equal(s.alsoExisting, true)
  await assert.rejects(servers.updateServer(db.prisma, 'acc', 's1', { libraries: { 'g-kids': [] } }), /At least one library stays on/)
  await servers.updateServer(db.prisma, 'acc', 's1', { groupIds: ['g-adults'] })
  s = db.sync.jellyfinHouseholdServers.s1
  assert.deepEqual(s.libraries, {})
  const listed = await servers.listServers(db.prisma, 'acc')
  assert.deepEqual(listed[0].libraries, {})
})

test('picks that point at libraries now gone never lock someone out; the list is read from the server', async () => {
  const { jf, db } = setup({ libraries: { 'g-kids': ['deadbeef'], 'g-adults': ['deadbeef'] } })
  await servers.syncServer(db.prisma, 'acc', 's1')
  assert.equal(policyOf(jf, 'Lee').EnableAllFolders, true)
  assert.deepEqual(await servers.serverLibraries(db.prisma, 'acc', 's1'), LIBS.map((l) => ({ id: l.ItemId, name: l.Name })))
  assert.equal(db.sync.jellyfinHouseholdServers.s1.libraryCount, 3)
})

test('before any pick is made, library access is left alone', async () => {
  const { jf, db } = setup()
  const lee = jf.add('Lee', { password: 'x', policy: { EnableAllFolders: false, EnabledFolders: [LIBS[2].ItemId] } })
  await servers.syncServer(db.prisma, 'acc', 's1')
  assert.deepEqual(jf.users.get(lee).Policy.EnabledFolders, [LIBS[2].ItemId])
  assert.equal(jf.writes.length, 0)
})
