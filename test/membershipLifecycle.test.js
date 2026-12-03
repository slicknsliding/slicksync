'use strict'
// The membership lifecycle: the three-day warning, ended memberships waiting in
// Recently deleted, bringing someone back with a new end date, and the
// "Message the person" automation action.
const test = require('node:test')
const assert = require('node:assert/strict')

const DAY = 86400000

function fakePrisma({ users = [], sync = {} } = {}) {
  const state = { sync: JSON.parse(JSON.stringify(sync)), users: [...users], notes: [], trash: [], created: [] }
  const prisma = {
    appAccount: {
      findUnique: async () => ({ sync: state.sync }),
      findFirst: async () => ({ sync: state.sync }),
      update: async ({ data }) => { state.sync = typeof data.sync === 'string' ? JSON.parse(data.sync) : data.sync },
    },
    user: {
      findMany: async ({ where = {} } = {}) => state.users.filter((u) => {
        const e = where.expiresAt
        if (!e || !u.expiresAt) return false
        const t = new Date(u.expiresAt).getTime()
        return (!e.gt || t > e.gt.getTime()) && (!e.lte || t <= e.lte.getTime())
      }),
      findFirst: async ({ where }) => state.users.find((u) => u.id === where.id && (!where.accountId || u.accountId === where.accountId)) || null,
      findUnique: async ({ where }) => state.users.find((u) => u.id === where.id) || null,
      create: async ({ data }) => { state.users.push(data); state.created.push(data); return data },
      delete: async ({ where }) => { state.users = state.users.filter((u) => u.id !== where.id) },
    },
    notification: {
      upsert: async ({ create }) => { state.notes.push(create); return create },
    },
    automationRule: { findMany: async () => [] },
    userProviderCredential: { findMany: async () => [], create: async () => ({}) },
    group: { findMany: async () => [], findUnique: async () => null, update: async () => ({}) },
    trashItem: {
      create: async ({ data }) => { const row = { id: `t${state.trash.length + 1}`, deletedAt: new Date(), ...data }; state.trash.push(row); return row },
      findFirst: async ({ where }) => state.trash.find((t) => t.id === where.id && t.accountId === where.accountId) || null,
      findMany: async ({ where = {} } = {}) => state.trash.filter((t) => !where.id?.in || where.id.in.includes(t.id)),
      delete: async ({ where }) => { state.trash = state.trash.filter((t) => t.id !== where.id) },
    },
  }
  return { prisma, state }
}

const sam = (days) => ({ id: 'u1', accountId: 'acc', username: 'Sam', email: 'sam@example.invalid', providerType: 'stremio', expiresAt: new Date(Date.now() + days * DAY) })

test('the days are counted by calendar date on the account clock, not rounded up', async () => {
  const { warnExpiringUsers } = require('../server/utils/userExpiration')
  // Wednesday Dec 2, 10 PM in Los Angeles (Dec 3, 06:00 UTC).
  const now = new Date('2026-12-03T06:00:00Z')
  const at = (iso) => ({ ...sam(0), expiresAt: new Date(iso) })
  const cases = [
    ['2026-12-05T06:00:00Z', /ends in 2 days$/, 'Friday, December 4'], // Dec 4, 10 PM LA: two days off, though 48h exactly
    ['2026-12-05T08:00:00Z', /ends in 3 days$/, 'Saturday, December 5'], // Dec 5, midnight LA
    ['2026-12-06T07:00:00Z', /ends in 3 days$/, 'Saturday, December 5'], // Dec 5, 11 PM LA: still three calendar days
    ['2026-12-03T07:30:00Z', /ends in 1 day$/, 'Wednesday, December 2'], // later tonight: never "0 days"
  ]
  for (const [iso, title, day] of cases) {
    const { prisma, state } = fakePrisma({ users: [at(iso)], sync: { accountTimezone: 'America/Los_Angeles' } })
    assert.equal(await warnExpiringUsers(prisma, now), 1, iso)
    assert.match(state.notes[0].title, title, iso)
    assert.equal(state.notes[0].body, `Ends ${day}.`, iso)
  }
  // Four calendar days off is not warned about yet, even under 96 hours away.
  const { prisma, state } = fakePrisma({ users: [at('2026-12-07T09:00:00Z')], sync: { accountTimezone: 'America/Los_Angeles' } })
  assert.equal(await warnExpiringUsers(prisma, now), 0)
  assert.equal(state.notes.length, 0)
})

test('a membership ending in 3 days: one bell row, once per end date', async () => {
  const { warnExpiringUsers } = require('../server/utils/userExpiration')
  // Pinned: Wednesday Dec 2, 10 PM in Los Angeles, so the count can't drift with the hour.
  const now = new Date('2026-12-03T06:00:00Z')
  const { prisma, state } = fakePrisma({ users: [{ ...sam(0), expiresAt: new Date(now.getTime() + 2.5 * DAY) }], sync: { accountTimezone: 'America/Los_Angeles' } })
  assert.equal(await warnExpiringUsers(prisma, now), 1)
  assert.equal(state.notes.length, 1)
  assert.match(state.notes[0].title, /^Sam’s membership ends in 3 days$/)
  assert.match(state.notes[0].body, /^Ends \w+, \w+ \d+\.$/)
  assert.deepEqual(JSON.parse(state.notes[0].data).membership, 'ending')
  // A rerun (or a restart) says nothing more...
  assert.equal(await warnExpiringUsers(prisma, now), 0)
  assert.equal(state.notes.length, 1)
  // ...but a new end date is warned about afresh.
  state.users[0].expiresAt = new Date(now.getTime() + 1.5 * DAY)
  assert.equal(await warnExpiringUsers(prisma, now), 1)
  assert.equal(state.notes.length, 2)
  assert.match(state.notes[1].title, /ends in 2 days$/)
})

test('nobody is warned who is far off, has no end date, or is already past it', async () => {
  const { warnExpiringUsers } = require('../server/utils/userExpiration')
  const { prisma, state } = fakePrisma({ users: [sam(10), { ...sam(1), id: 'u2', expiresAt: null }, { ...sam(-1), id: 'u3' }] })
  assert.equal(await warnExpiringUsers(prisma), 0)
  assert.equal(state.notes.length, 0)
})

test('the nightly run archives an expired person into Recently deleted and keeps their history', async () => {
  const { deleteExpiredUsers } = require('../server/utils/userExpiration')
  const { prisma, state } = fakePrisma({ users: [{ ...sam(-1), isActive: false }] })
  prisma.movieWatchHistory = { deleteMany: async () => { throw new Error('history must not be wiped at expiry') } }
  prisma.episodeWatchHistory = { deleteMany: async () => { throw new Error('history must not be wiped at expiry') } }
  await deleteExpiredUsers(prisma, () => 'x', null, null)
  assert.equal(state.trash.length, 1)
  assert.equal(state.trash[0].kind, 'user')
  assert.equal(state.users.length, 0)
  const ended = state.notes.find((n) => /membership ended/.test(n.title))
  assert.equal(ended.title, 'Sam’s membership ended')
  assert.deepEqual(JSON.parse(ended.data), { membership: 'ended', userId: 'u1', name: 'Sam', trashId: state.trash[0].id })
})

test('an ended membership comes back only with a new end date, under the same id', async () => {
  const trash = require('../server/utils/trash')
  const { prisma, state } = fakePrisma({ users: [{ ...sam(-1), isActive: true }] })
  const held = await trash.archiveUserDelete(prisma, 'acc', 'u1')
  state.users = []

  const [row] = await trash.listTrash(prisma, 'acc')
  assert.equal(row.membershipEnded, true)

  await assert.rejects(() => trash.restoreTrashItem(prisma, 'acc', held.id), (e) => e.status === 400 && /new end date/.test(e.message))
  await assert.rejects(() => trash.restoreTrashItem(prisma, 'acc', held.id, { expiresAt: new Date(Date.now() - DAY).toISOString() }), (e) => e.status === 400)
  assert.equal(state.users.length, 0)

  const out = await trash.restoreTrashItem(prisma, 'acc', held.id, { days: 30 })
  assert.equal(out.kind, 'user')
  assert.equal(state.users[0].id, 'u1')
  const left = new Date(state.users[0].expiresAt).getTime() - Date.now()
  assert.ok(left > 29.9 * DAY && left < 30.1 * DAY)
  assert.equal(state.trash.length, 0)

  // Already brought back: said plainly.
  await assert.rejects(() => trash.restoreTrashItem(prisma, 'acc', held.id, { days: 30 }), (e) => e.status === 404 && /Already brought back/.test(e.message))
})

test('0 days brings them back with no end date; a person with a future end date needs nothing', async () => {
  const trash = require('../server/utils/trash')
  const a = fakePrisma({ users: [{ ...sam(-1) }] })
  const heldA = await trash.archiveUserDelete(a.prisma, 'acc', 'u1')
  a.state.users = []
  await trash.restoreTrashItem(a.prisma, 'acc', heldA.id, { days: 0 })
  assert.equal(a.state.users[0].expiresAt, null)

  const b = fakePrisma({ users: [sam(20)] })
  const heldB = await trash.archiveUserDelete(b.prisma, 'acc', 'u1')
  b.state.users = []
  assert.equal((await trash.listTrash(b.prisma, 'acc'))[0].membershipEnded, undefined)
  await trash.restoreTrashItem(b.prisma, 'acc', heldB.id)
  assert.equal(b.state.users.length, 1)
})

test('Message the person: a test run messages nobody; a real run says who it reached', async () => {
  const { ACTIONS, TRIGGERS, describeRegistry } = require('../server/utils/automation/registry')
  assert.ok(TRIGGERS['user.expiring'])
  assert.ok(describeRegistry().actions.some((a) => a.type === 'person.message'))
  const { prisma, state } = fakePrisma({ users: [sam(2)] })
  const run = ACTIONS['person.message'].run
  const config = { title: 'Heads up, {{username}}', message: 'Your access ends in {{daysLeft}} days.' }

  const dry = await run({ prisma, accountId: 'acc', config, payload: { userId: 'u1', username: 'Sam', daysLeft: 3 }, test: true })
  assert.match(dry, /Nobody was messaged/)
  assert.equal(state.sync.personMessages, undefined)

  const real = await run({ prisma, accountId: 'acc', config, payload: { userId: 'u1', username: 'Sam', daysLeft: 3 } })
  assert.match(real, /^Couldn’t reach Sam: no devices with notifications on, line added to their home page$/)
  assert.equal(state.sync.personMessages.u1[0].text, 'Your access ends in 3 days.')

  await assert.rejects(() => run({ prisma, accountId: 'acc', config, payload: {} }), /no person/)
  await assert.rejects(() => run({ prisma, accountId: 'acc', config, payload: { userId: 'gone' } }), /no longer here/)
})

test('the admin push for memberships follows its own switch, on unless turned off', () => {
  const { membershipPushOn } = require('../server/utils/userExpiration')
  assert.equal(membershipPushOn({}), true)
  assert.equal(membershipPushOn(null), true)
  assert.equal(membershipPushOn({ notifyOnInvite: false }), true)
  assert.equal(membershipPushOn({ notifyOnMembership: true }), true)
  assert.equal(membershipPushOn({ notifyOnMembership: false, notifyOnInvite: true }), false)
})
