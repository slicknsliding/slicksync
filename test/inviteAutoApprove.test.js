// An invitation can let people in right away. It is off by default, it can only
// be on when something ends the invitation (a use limit or an end date), and
// the request is then approved by the very code the Approve button runs - so a
// full, expired or switched-off link still lets nobody in.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const express = require('express')

// The sign-in check is imported by name inside the route, so it has to be
// replaced before the route file loads.
const stremio = require('../server/utils/stremio')
stremio.validateStremioAuthKey = async (key) => ({ user: { email: `${String(key).toLowerCase()}@example.com` }, addons: [] })
const makeInvitationsRouter = require('../server/routes/invitations')

const realFetch = global.fetch

function inMemory() {
  let n = 0
  const db = { invitations: [], requests: [], users: [] }
  const withInvitation = (r) => (r ? { ...r, invitation: db.invitations.find((i) => i.id === r.invitationId) } : null)
  const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v)
  const prisma = {
    appAccount: { findUnique: async () => ({ sync: null }) },
    group: { findFirst: async () => null },
    invitation: {
      findUnique: async ({ where }) => db.invitations.find((i) => matches(i, where)) || null,
      findFirst: async ({ where }) => db.invitations.find((i) => matches(i, where)) || null,
      create: async ({ data }) => { const row = { id: `inv${++n}`, createdAt: new Date(), ...data }; db.invitations.push(row); return { ...row } },
      update: async ({ where, data }) => {
        const row = db.invitations.find((i) => i.id === where.id)
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment
          else if (v && typeof v === 'object' && 'decrement' in v) row[k] -= v.decrement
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

const DAY = 24 * 60 * 60 * 1000
const soon = () => new Date(Date.now() + 7 * DAY).toISOString()

async function join(call, code, name) {
  return call('POST', `/invite/${code}/request`, { username: name, authKey: name })
}

test('both schemas carry the switch, off by default', () => {
  for (const file of ['schema.sqlite.prisma', 'schema.postgres.prisma']) {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', file), 'utf8')
    const start = schema.indexOf('\nmodel Invitation {')
    const body = schema.slice(start, schema.indexOf('\n}', start))
    assert.match(body, /autoApprove\s+Boolean\s+@default\(false\)/, file)
  }
})

test('the switch is refused when nothing ends the invitation', async (t) => {
  const { prisma } = inMemory()
  const call = await serve(t, prisma)
  for (const body of [{ autoApprove: true }, { autoApprove: true, maxUses: 0 }, { autoApprove: true, maxUses: '', expiresAt: null }]) {
    const res = await call('POST', '/api/invitations', body)
    assert.equal(res.status, 400)
    assert.match(res.body.error, /Max uses or an end date/)
  }
})

test('the switch is allowed with a use limit or an end date', async (t) => {
  const { prisma } = inMemory()
  const call = await serve(t, prisma)
  const limited = await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })
  assert.equal(limited.status, 200)
  assert.equal(limited.body.autoApprove, true)
  const dated = await call('POST', '/api/invitations', { autoApprove: true, expiresAt: soon() })
  assert.equal(dated.status, 200)
  assert.equal(dated.body.autoApprove, true)
  const plain = await call('POST', '/api/invitations', {})
  assert.equal(plain.status, 200)
  assert.equal(plain.body.autoApprove, false)
})

test('an edit cannot leave the switch on with no limit and no end date', async (t) => {
  const { prisma } = inMemory()
  const call = await serve(t, prisma)
  const made = await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })
  const cleared = await call('PATCH', `/api/invitations/${made.body.id}`, { maxUses: null })
  assert.equal(cleared.status, 400)
  const turnedOnWithout = await call('POST', '/api/invitations', {})
  const bad = await call('PATCH', `/api/invitations/${turnedOnWithout.body.id}`, { autoApprove: true })
  assert.equal(bad.status, 400)
  // Turning it off in the same edit that clears the limit is fine.
  const both = await call('PATCH', `/api/invitations/${made.body.id}`, { maxUses: null, autoApprove: false })
  assert.equal(both.status, 200)
  assert.equal(both.body.autoApprove, false)
})

test('the public check says whether the invitation lets people in right away', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const on = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 2 })).body
  const off = (await call('POST', '/api/invitations', { maxUses: 2 })).body
  assert.equal((await call('GET', `/invite/${on.inviteCode}/check`)).body.autoApprove, true)
  assert.equal((await call('GET', `/invite/${off.inviteCode}/check`)).body.autoApprove, false)
  // A stored row that holds the switch with no limit is not shown as on.
  db.invitations.find((i) => i.id === on.id).maxUses = 0
  assert.equal((await call('GET', `/invite/${on.inviteCode}/check`)).body.autoApprove, false)
})

test('a sign-in on an invitation with the switch on ends up approved, through the shared path', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 2, membershipDurationDays: 30 })).body
  const res = await join(call, inv.inviteCode, 'alice')
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'completed')
  assert.equal(res.body.stremioAuthKey, undefined, 'the stored sign-in stays on the server')
  assert.equal(db.users.length, 1)
  assert.equal(db.users[0].username, 'alice')
  assert.equal(db.users[0].inviteCode, inv.inviteCode)
  assert.ok(db.users[0].expiresAt instanceof Date, 'the end date is applied like an Approve')
  assert.equal(db.invitations[0].currentUses, 1)
  const status = await call('GET', `/invite/${inv.inviteCode}/status?email=alice@example.com&username=alice`)
  assert.equal(status.body.status, 'completed')
})

test('the Approve button runs the same code and gets the same result', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { maxUses: 2, membershipDurationDays: 30 })).body
  const waiting = await join(call, inv.inviteCode, 'bob')
  assert.equal(waiting.body.status, 'pending')
  assert.equal(db.users.length, 0)
  const approved = await call('POST', `/api/invitations/requests/${waiting.body.id}/accept`, {})
  assert.equal(approved.status, 200)
  assert.equal(approved.body.status, 'completed')
  assert.equal(db.users.length, 1)
  assert.ok(db.users[0].expiresAt instanceof Date)
  assert.equal(db.invitations[0].currentUses, 1)
})

test('with the switch off, a sign-in waits as it always did', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { maxUses: 5 })).body
  const res = await join(call, inv.inviteCode, 'carol')
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'pending')
  assert.equal(db.users.length, 0)
  assert.equal(db.invitations[0].currentUses, 0)
})

test('a full link lets nobody in, even with the switch on', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 1 })).body
  assert.equal((await join(call, inv.inviteCode, 'first')).body.status, 'completed')
  const second = await join(call, inv.inviteCode, 'second')
  assert.equal(second.status, 400)
  assert.equal(db.users.length, 1)
})

test('an expired or switched-off link lets nobody in, even with the switch on', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const expired = (await call('POST', '/api/invitations', { autoApprove: true, expiresAt: soon() })).body
  db.invitations.find((i) => i.id === expired.id).expiresAt = new Date(Date.now() - DAY)
  assert.equal((await join(call, expired.inviteCode, 'late')).status, 400)

  const off = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 3 })).body
  await call('PATCH', `/api/invitations/${off.id}/toggle-status`, { isActive: false })
  assert.equal((await join(call, off.inviteCode, 'locked')).status, 400)
  assert.equal(db.users.length, 0)
})

test('a request the shared path cannot approve is left waiting for the admin', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 1 })).body
  // The link fills up between the check and the approval.
  const original = prisma.inviteRequest.create
  prisma.inviteRequest.create = async (args) => { db.invitations[0].currentUses = 1; return original(args) }
  const res = await join(call, inv.inviteCode, 'racer')
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'pending')
  assert.equal(db.users.length, 0)
})

test('two people joining at once on the last seat: only one gets in, the other waits', async (t) => {
  const { prisma, db } = inMemory()
  // A real database takes a moment to make the person: long enough for the
  // second sign-in to read the use count before the first one raises it.
  const create = prisma.user.create
  prisma.user.create = async (args) => { await new Promise((r) => setTimeout(r, 60)); return create(args) }
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 1 })).body
  const [a, b] = await Promise.all([join(call, inv.inviteCode, 'first'), join(call, inv.inviteCode, 'second')])
  const statuses = [a.body?.status, b.body?.status].sort()
  assert.equal(db.users.length, 1, 'one seat, one person')
  assert.equal(db.invitations[0].currentUses, 1)
  assert.ok(statuses.includes('completed'), `one is in: ${statuses}`)
})

// An old-style request names only an email (no sign-in); it takes its seat
// when the person finishes joining (/complete). Let in right away, any number
// of them could be finished past the use limit.
const askByEmail = (call, code, name) => call('POST', `/invite/${code}/request`, { username: name, email: `${name}@example.com` })
const finish = (call, code, name) => call('POST', `/invite/${code}/complete`, { username: name, email: `${name}@example.com`, authKey: name })

test('a request with only an email waits for the admin, even with the switch on', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { autoApprove: true, maxUses: 1 })).body
  for (const name of ['m1', 'm2', 'm3']) {
    const res = await askByEmail(call, inv.inviteCode, name)
    assert.equal(res.status, 200)
    assert.equal(res.body.status, 'pending')
  }
  for (const name of ['m1', 'm2', 'm3']) assert.equal((await finish(call, inv.inviteCode, name)).status >= 400, true, `${name} cannot finish unapproved`)
  assert.equal(db.users.length, 0)
  assert.equal(db.invitations[0].currentUses, 0)
})

test('finishing an approved email-only request takes a seat, and a full link refuses the rest', async (t) => {
  const { prisma, db } = inMemory()
  const call = await serve(t, prisma)
  const inv = (await call('POST', '/api/invitations', { maxUses: 1 })).body
  for (const name of ['n1', 'n2']) {
    const asked = await askByEmail(call, inv.inviteCode, name)
    assert.equal((await call('POST', `/api/invitations/requests/${asked.body.id}/accept`, {})).body.status, 'accepted')
  }
  assert.equal(db.invitations[0].currentUses, 0, 'approving an email-only request takes no seat yet')
  assert.ok((await finish(call, inv.inviteCode, 'n1')).status < 300)
  const second = await finish(call, inv.inviteCode, 'n2')
  assert.equal(second.status, 400)
  assert.match(second.body.error, /maximum uses/)
  assert.equal(db.users.length, 1)
  assert.equal(db.invitations[0].currentUses, 1)
})
