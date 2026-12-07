// GET /api/users/needs: the Dashboard's Needs you tiles in one small answer.
// - only the caller's account is ever read (a second household never leaks in)
// - each person's app is there (the Now Playing banners need it)
// - failing sign-ins, waiting join requests and the Vault fields judgeEntry reads
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const makeUsersRouter = require('../server/routes/users')

const match = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v)
function fakePrisma(tables) {
  const model = (name) => ({
    findMany: async ({ where = {}, select } = {}) => (tables[name] || []).filter((r) => match(r, where)).map((r) => {
      if (!select) return { ...r }
      const out = {}
      for (const [k, v] of Object.entries(select)) {
        if (v === true) out[k] = r[k]
        else if (v && v.select) out[k] = r[k] ? Object.fromEntries(Object.keys(v.select).map((c) => [c, r[k][c]])) : null
      }
      return out
    }),
  })
  return { user: model('user'), inviteRequest: model('inviteRequest'), vaultEntry: model('vaultEntry') }
}

const DB = {
  user: [
    { id: 'u1', accountId: 'A', username: 'Ann', email: 'ann@x.test', providerType: 'nuvio', providerConnectionError: null, colorIndex: 1, avatarUrl: null, useGravatar: false, stremioAuthKey: 'SECRET' },
    { id: 'u2', accountId: 'A', username: 'Bo', email: 'bo@x.test', providerType: null, providerConnectionError: 'expired', colorIndex: 2, avatarUrl: '/uploads/avatars/b.png', useGravatar: true, stremioAuthKey: 'SECRET' },
    { id: 'u3', accountId: 'B', username: 'Other', email: 'o@y.test', providerType: 'stremio', providerConnectionError: 'expired', colorIndex: 0, avatarUrl: null, useGravatar: false },
  ],
  inviteRequest: [
    { id: 'r1', accountId: 'A', invitationId: 'i1', username: 'Cy', email: 'cy@x.test', status: 'pending', createdAt: new Date(), stremioAuthKey: 'SECRET', invitation: { groupName: 'Family' } },
    { id: 'r2', accountId: 'A', invitationId: 'i1', username: 'Di', email: 'di@x.test', status: 'accepted', createdAt: new Date(), invitation: { groupName: 'Family' } },
    { id: 'r3', accountId: 'B', invitationId: 'i9', username: 'Ed', email: 'ed@y.test', status: 'pending', createdAt: new Date(), invitation: { groupName: 'Theirs' } },
  ],
  vaultEntry: [
    { id: 'v1', accountId: 'A', name: 'RD', category: 'debrid', costCycle: 'monthly', expiresAt: null, autoRenew: false, snoozedUntil: null, notifyDaysBefore: 7, lastCheckStatus: 'error', lastCheckMessage: 'bad key', isActive: true, testType: 'real_debrid', position: 0, updatedAt: new Date(), encryptedSecret: 'SECRET' },
    { id: 'v2', accountId: 'A', name: 'Idle', category: 'custom', costCycle: 'monthly', expiresAt: null, autoRenew: false, snoozedUntil: null, notifyDaysBefore: 7, lastCheckStatus: null, lastCheckMessage: null, isActive: false, testType: 'manual', position: 1, updatedAt: new Date() },
    { id: 'v3', accountId: 'A', name: 'AI', category: 'ai', costCycle: 'free', expiresAt: null, autoRenew: false, snoozedUntil: null, notifyDaysBefore: 7, lastCheckStatus: null, lastCheckMessage: null, isActive: true, testType: 'manual', position: 2, updatedAt: new Date() },
    { id: 'v4', accountId: 'B', name: 'Theirs', category: 'debrid', costCycle: 'monthly', expiresAt: null, autoRenew: false, snoozedUntil: null, notifyDaysBefore: 7, lastCheckStatus: 'error', lastCheckMessage: 'x', isActive: true, testType: 'torbox', position: 0, updatedAt: new Date() },
  ],
}

async function get(accountId) {
  const scopedWhere = (req, extra = {}) => (req.appAccountId ? { accountId: req.appAccountId, ...extra } : { id: 'impossible-match' })
  const router = makeUsersRouter({ prisma: fakePrisma(DB), getAccountId: (req) => req.appAccountId || null, scopedWhere })
  const app = express()
  app.use((req, _res, next) => { if (accountId) req.appAccountId = accountId; next() })
  app.use('/users', router)
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/users/needs`)
    return { status: res.status, body: await res.json() }
  } finally {
    server.close()
  }
}

test('needs answers with only what the tiles use, for the caller account', async () => {
  const { status, body } = await get('A')
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(body).sort(), ['failing', 'people', 'requests', 'vault'])
  // every person's app, defaulting to stremio like the Users list does
  assert.deepEqual(body.people, [{ id: 'u1', providerType: 'nuvio' }, { id: 'u2', providerType: 'stremio' }])
  // the failing sign-in carries what its tile shows and nothing secret
  assert.equal(body.failing.length, 1)
  assert.deepEqual(body.failing[0], { id: 'u2', username: 'Bo', email: 'bo@x.test', providerType: 'stremio', providerConnectionError: 'expired', colorIndex: 2, avatarUrl: '/uploads/avatars/b.png', useGravatar: true })
  // only the waiting request, with its invitation's group
  assert.deepEqual(body.requests.map((r) => [r.id, r.invitationId, r.groupName, r.status]), [['r1', 'i1', 'Family', 'pending']])
  // active entries only, with the fields judgeEntry reads; the AI entry's check type is read like the Vault list does
  assert.deepEqual(body.vault.map((e) => e.id), ['v1', 'v3'])
  assert.equal(body.vault[0].lastCheckStatus, 'error')
  assert.equal(body.vault[0].lastCheckMessage, 'bad key')
  assert.equal(body.vault[1].testType, 'openai_compatible')
  const wanted = ['id', 'name', 'category', 'costCycle', 'expiresAt', 'autoRenew', 'snoozedUntil', 'notifyDaysBefore', 'lastCheckStatus', 'lastCheckMessage', 'isActive', 'testType']
  assert.deepEqual(Object.keys(body.vault[0]).sort(), [...wanted].sort())
  assert.ok(!JSON.stringify(body).includes('SECRET'))
})

test('one household never sees another in the answer', async () => {
  const a = JSON.stringify((await get('A')).body)
  const b = (await get('B')).body
  for (const theirs of ['u3', 'Other', 'r3', 'Ed', 'v4', 'Theirs']) assert.ok(!a.includes(theirs), `A sees ${theirs}`)
  assert.deepEqual(b.people.map((p) => p.id), ['u3'])
  assert.deepEqual(b.requests.map((r) => r.id), ['r3'])
  assert.deepEqual(b.vault.map((e) => e.id), ['v4'])
})

test('no account means no answer', async () => {
  const { status } = await get(null)
  assert.equal(status, 401)
})
