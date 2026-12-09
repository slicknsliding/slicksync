// After someone joins, the join page says their addons are in Stremio (or
// Nuvio) only when joining really put addons there, and otherwise promises
// nothing. The server answers that from the sync history, both right after
// sign-in and on the later status checks the page makes.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')

// Names imported inside the route are replaced before it loads.
const stremio = require('../server/utils/stremio')
stremio.validateStremioAuthKey = async (key) => ({ user: { email: `${String(key).toLowerCase()}@example.com` }, addons: [] })
const database = require('../server/utils/helpers/database')
database.assignUserToGroup = async () => {}
const users = require('../server/routes/users')
// What a sync on join leaves in the sync history; set per test.
let syncOnJoin = async () => ({ success: true })
users.syncUserAddons = (...args) => syncOnJoin(...args)
const makeInvitationsRouter = require('../server/routes/invitations')

const realFetch = global.fetch

function inMemory() {
  let n = 0
  const db = { invitations: [], requests: [], users: [], groups: [], syncLogs: [] }
  const same = (v, want) => (want && typeof want === 'object' && 'not' in want ? v !== want.not && v !== undefined : v === want)
  const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => same(row[k], v))
  const withInvitation = (r) => (r ? { ...r, invitation: db.invitations.find((i) => i.id === r.invitationId) } : null)
  const prisma = {
    appAccount: { findUnique: async () => ({ sync: null }) },
    group: { findFirst: async ({ where }) => db.groups.find((g) => matches(g, where)) || null },
    invitation: {
      findUnique: async ({ where }) => db.invitations.find((i) => matches(i, where)) || null,
      findFirst: async ({ where }) => db.invitations.find((i) => matches(i, where)) || null,
      create: async ({ data }) => { const row = { id: `inv${++n}`, createdAt: new Date(), ...data }; db.invitations.push(row); return { ...row } },
      update: async ({ where, data }) => {
        const row = db.invitations.find((i) => i.id === where.id)
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment
          else row[k] = v
        }
        return { ...row }
      },
    },
    inviteRequest: {
      findFirst: async ({ where }) => withInvitation(db.requests.find((r) => matches(r, where))),
      findUnique: async ({ where }) => withInvitation(db.requests.find((r) => matches(r, where))),
      create: async ({ data }) => { const row = { id: `req${++n}`, createdAt: new Date(), ...data }; db.requests.push(row); return { ...row } },
      update: async ({ where, data }) => { const row = db.requests.find((r) => r.id === where.id); Object.assign(row, data); return { ...row } },
    },
    user: {
      findFirst: async ({ where }) => db.users.find((u) => matches(u, where)) || null,
      create: async ({ data }) => { const row = { id: `usr${++n}`, ...data }; db.users.push(row); return { ...row } },
    },
    syncLog: { findFirst: async ({ where }) => db.syncLogs.find((l) => matches(l, where)) || null },
  }
  return { db, prisma }
}

async function serve(t, prisma) {
  const app = express()
  app.use(express.json())
  app.use('/api/invitations', makeInvitationsRouter({ prisma, getAccountId: () => 'acc1', INSTANCE_TYPE: 'private', encrypt: (v) => v, decrypt: (v) => v, assignUserToGroup: async () => {} }))
  app.use('/invite', makeInvitationsRouter.createPublicRouter({ prisma, encrypt: (v) => v, decrypt: (v) => v, assignUserToGroup: async () => {} }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  return async (method, route, body) => {
    const res = await realFetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    let json = null
    try { json = await res.json() } catch {}
    return { status: res.status, body: json }
  }
}

const join = (call, code, name) => call('POST', `/invite/${code}/request`, { username: name, authKey: name })
const status = (call, code, name) => call('GET', `/invite/${code}/status?email=${name}@example.com&username=${name}`)

// A sync on join that put addons on the account, as the real one records it.
const sends = (db, added = '["Torrentio"]') => async (_prisma, userId) => {
  db.syncLogs.push({ userId, provider: 'stremio', source: 'invite', ok: true, added })
  return { success: true }
}

test('a group with Sync on join: the reply right after sign-in says the addons are in Stremio', async (t) => {
  const { prisma, db } = inMemory()
  db.groups.push({ id: 'g1', accountId: 'acc1', name: 'Family' })
  syncOnJoin = sends(db)
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3, groupName: 'Family', syncOnJoin: true })).body
  const res = await join(call, inv.inviteCode, 'alice')
  assert.equal(res.body.status, 'completed')
  assert.equal(res.body.addonsIn, 'stremio')
  assert.equal((await status(call, inv.inviteCode, 'alice')).body.addonsIn, 'stremio')
})

test('Sync on join off: in, and nothing promised', async (t) => {
  const { prisma, db } = inMemory()
  db.groups.push({ id: 'g1', accountId: 'acc1', name: 'Family' })
  let synced = false
  syncOnJoin = async () => { synced = true; return { success: true } }
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3, groupName: 'Family' })).body
  const res = await join(call, inv.inviteCode, 'bob')
  assert.equal(res.body.status, 'completed')
  assert.equal(synced, false)
  assert.equal(res.body.addonsIn, null)
  assert.equal((await status(call, inv.inviteCode, 'bob')).body.addonsIn, null)
})

test('no group on the invitation: nothing promised', async (t) => {
  const { prisma } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3, syncOnJoin: true })).body
  const res = await join(call, inv.inviteCode, 'carol')
  assert.equal(res.body.status, 'completed')
  assert.equal(res.body.addonsIn, null)
})

test('a sync on join that failed or changed nothing promises nothing', async (t) => {
  const { prisma, db } = inMemory()
  db.groups.push({ id: 'g1', accountId: 'acc1', name: 'Family' })
  syncOnJoin = async (_p, userId) => { db.syncLogs.push({ userId, provider: 'stremio', source: 'invite', ok: false, added: null, error: 'Stremio said no' }); return { success: false, error: 'Stremio said no' } }
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3, groupName: 'Family', syncOnJoin: true })).body
  assert.equal((await join(call, inv.inviteCode, 'dave')).body.addonsIn, null)
  // A sync that added nothing leaves no row at all.
  syncOnJoin = async () => ({ success: true })
  assert.equal((await join(call, inv.inviteCode, 'erin')).body.addonsIn, null)
})

test('an addon sync from somewhere else is not taken for joining', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })).body
  await join(call, inv.inviteCode, 'fay')
  db.syncLogs.push({ userId: db.users[0].id, provider: 'stremio', source: 'manual', ok: true, added: '["Torrentio"]' })
  assert.equal((await status(call, inv.inviteCode, 'fay')).body.addonsIn, null)
})

test('approved later by the admin: the status check carries the answer', async (t) => {
  const { prisma, db } = inMemory()
  db.groups.push({ id: 'g1', accountId: 'acc1', name: 'Family' })
  syncOnJoin = sends(db)
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { maxUses: 3, groupName: 'Family', syncOnJoin: true })).body
  const waiting = await join(call, inv.inviteCode, 'gus')
  assert.equal(waiting.body.status, 'pending')
  assert.equal(waiting.body.addonsIn, null)
  assert.equal((await status(call, inv.inviteCode, 'gus')).body.addonsIn, null)
  await call('POST', `/api/invitations/requests/${waiting.body.id}/accept`, {})
  assert.equal((await status(call, inv.inviteCode, 'gus')).body.addonsIn, 'stremio')
})

test('the sign-in that joined decides the app: a Nuvio row is not read for a Stremio join', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })).body
  await join(call, inv.inviteCode, 'hal')
  db.syncLogs.push({ userId: db.users[0].id, provider: 'nuvio', source: 'invite', ok: true, added: '["Torrentio"]' })
  assert.equal((await status(call, inv.inviteCode, 'hal')).body.addonsIn, null)
  // The same row read for a Nuvio join says Nuvio.
  db.requests[0].providerType = 'nuvio'
  db.users[0].providerType = 'nuvio'
  assert.equal((await status(call, inv.inviteCode, 'hal')).body.addonsIn, 'nuvio')
})

test('a Jellyfin sign-in never hears about addons', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })).body
  await join(call, inv.inviteCode, 'ivy')
  db.requests[0].providerType = 'jellyfin'
  db.users[0].providerType = 'jellyfin'
  db.syncLogs.push({ userId: db.users[0].id, provider: 'jellyfin', source: 'invite', ok: true, added: '["x"]' })
  assert.equal((await status(call, inv.inviteCode, 'ivy')).body.addonsIn, null)
})
