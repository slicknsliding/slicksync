// A person deleted while drifted left their "Addons changed outside
// SlickSync" alert behind for good: Health stayed on "attention" about
// someone who no longer existed (seen on a private instance, Dec 2026).
const test = require('node:test')
const assert = require('node:assert/strict')
const { dropAlertsOfGone, checkAccount } = require('../server/utils/syncGuardian')

function fakePrisma({ users, notifications }) {
  const db = { users: [...users], notifications: [...notifications] }
  const keyMatches = (n, where) => {
    if (where.accountId && n.accountId !== where.accountId) return false
    if (where.id?.in && !where.id.in.includes(n.id)) return false
    if (where.OR) return where.OR.some((w) => (n.dedupeKey || '').startsWith(w.dedupeKey.startsWith))
    return true
  }
  return {
    db,
    notification: {
      findMany: async ({ where }) => db.notifications.filter((n) => keyMatches(n, where)),
      deleteMany: async ({ where }) => {
        const before = db.notifications.length
        db.notifications = db.notifications.filter((n) => !keyMatches(n, where))
        return { count: before - db.notifications.length }
      },
    },
    user: {
      findMany: async ({ where }) => db.users.filter((u) => u.accountId === where.accountId
        && (!where.id?.in || where.id.in.includes(u.id))
        && (where.isActive === undefined || u.isActive === where.isActive)),
    },
    group: { findMany: async () => [] },
  }
}

const alert = (id, accountId, dedupeKey) => ({ id, accountId, dedupeKey, type: 'sync' })

test('drift and Account Guard alerts of a person who is gone are dropped', async () => {
  const prisma = fakePrisma({
    users: [{ id: 'here', accountId: 'a', isActive: true }],
    notifications: [
      alert('n1', 'a', 'sync-guardian-gone'),
      alert('n2', 'a', 'guard:gone:abc123'),
      alert('n3', 'a', 'sync-guardian-here'),
      alert('n4', 'a', 'guard:here:def456'),
      alert('n5', 'a', 'update-available'),
      alert('n6', 'a', null),
    ],
  })
  assert.equal(await dropAlertsOfGone(prisma, 'a'), 2)
  assert.deepEqual(prisma.db.notifications.map((n) => n.id).sort(), ['n3', 'n4', 'n5', 'n6'])
})

test('a person who is only switched off keeps their alert', async () => {
  const prisma = fakePrisma({
    users: [{ id: 'paused', accountId: 'a', isActive: false }],
    notifications: [alert('n1', 'a', 'sync-guardian-paused')],
  })
  assert.equal(await dropAlertsOfGone(prisma, 'a'), 0)
  assert.equal(prisma.db.notifications.length, 1)
})

test('only the account being checked is touched', async () => {
  const prisma = fakePrisma({
    users: [{ id: 'p1', accountId: 'b', isActive: true }],
    notifications: [alert('n1', 'a', 'sync-guardian-p1'), alert('n2', 'b', 'sync-guardian-gone')],
  })
  assert.equal(await dropAlertsOfGone(prisma, 'a'), 1)
  assert.deepEqual(prisma.db.notifications.map((n) => n.id), ['n2'])
})

test('the regular check clears them, even on an account with nobody left', async () => {
  const prisma = fakePrisma({ users: [], notifications: [alert('n1', 'a', 'sync-guardian-gone')] })
  await checkAccount(prisma, 'a', {})
  assert.equal(prisma.db.notifications.length, 0)
})
