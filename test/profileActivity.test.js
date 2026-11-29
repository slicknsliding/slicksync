// Watch time and "last seen" on the profile cards of the Users page
// (server/utils/profileActivity.js). A profile's plays are kept under the
// person it counts for, with the profile's name, so both numbers come from
// that person's rows carrying that name - never from the person's other plays.
const test = require('node:test')
const assert = require('node:assert/strict')
const { profileActivity, keyOf } = require('../server/utils/profileActivity')

const NOW = Date.now()
const ago = (mins) => new Date(NOW - mins * 60000)

// groupBy over in-memory rows, the way Prisma answers it: several `by`
// fields, _sum and _max, and the `in` filters profileActivity uses.
function table(rows, calls) {
  return {
    groupBy: async ({ by, where, _sum = {}, _max = {} }) => {
      calls.push(where)
      const groups = new Map()
      for (const r of rows) {
        if (where.accountId && r.accountId !== where.accountId) continue
        if (where.userId?.in && !where.userId.in.includes(r.userId)) continue
        if (where.profileLabel?.in && !where.profileLabel.in.includes(r.profileLabel)) continue
        const k = by.map((f) => r[f]).join('|')
        if (!groups.has(k)) groups.set(k, { ...Object.fromEntries(by.map((f) => [f, r[f]])), _sum: {}, _max: {} })
        const g = groups.get(k)
        for (const f of Object.keys(_sum)) g._sum[f] = (g._sum[f] || 0) + (r[f] || 0)
        for (const f of Object.keys(_max)) if (!g._max[f] || r[f] > g._max[f]) g._max[f] = r[f]
      }
      return [...groups.values()]
    },
  }
}

function prismaWith(overrides = {}) {
  const calls = []
  const prisma = {
    watchActivity: table([
      { accountId: 'acc', userId: 'sam', profileLabel: 'Kids', watchTimeSeconds: 1800, createdAt: ago(300) },
      { accountId: 'acc', userId: 'sam', profileLabel: 'Kids', watchTimeSeconds: 1250, createdAt: ago(200) },
      // Sam's own plays, and the same name on someone else: neither is the Kids profile.
      { accountId: 'acc', userId: 'sam', profileLabel: null, watchTimeSeconds: 9000, createdAt: ago(1) },
      { accountId: 'acc', userId: 'alex', profileLabel: 'Kids', watchTimeSeconds: 600, createdAt: ago(2) },
      // Another account's rows never count.
      { accountId: 'other', userId: 'sam', profileLabel: 'Kids', watchTimeSeconds: 99999, createdAt: ago(0) },
    ], calls),
    movieWatchHistory: table([
      { accountId: 'acc', userId: 'sam', profileLabel: 'Kids', watchedAt: ago(90) },
    ], calls),
    episodeWatchHistory: table([
      { accountId: 'acc', userId: 'sam', profileLabel: 'Grandma', watchedAt: ago(3 * 24 * 60) },
    ], calls),
    ...overrides,
  }
  return { prisma, calls }
}

test('sums the profile\'s own watch time and takes its newest record from every source', async () => {
  const { prisma } = prismaWith()
  const out = await profileActivity(prisma, 'acc', [
    { userId: 'sam', label: 'Kids' },
    { userId: 'sam', label: 'Grandma' },
    { userId: 'alex', label: 'Kids' },
  ])
  // 1800 + 1250 seconds, about 51 minutes; the newest is the movie, 90 minutes ago.
  assert.deepEqual(out.get(keyOf('sam', 'Kids')), { watchMinutes: 51, lastSeen: ago(90).toISOString() })
  // Only an episode: seen, but no watch time.
  assert.deepEqual(out.get(keyOf('sam', 'Grandma')), { watchMinutes: 0, lastSeen: ago(3 * 24 * 60).toISOString() })
  // The same name on another person is that person's profile.
  assert.deepEqual(out.get(keyOf('alex', 'Kids')), { watchMinutes: 10, lastSeen: ago(2).toISOString() })
})

test('a profile nothing was recorded for shows no time and Never seen', async () => {
  const { prisma } = prismaWith()
  const out = await profileActivity(prisma, 'acc', [{ userId: 'sam', label: 'Teens' }])
  assert.deepEqual(out.get(keyOf('sam', 'Teens')), { watchMinutes: 0, lastSeen: null })
})

test('without an account the person alone decides (household owners are found by id)', async () => {
  const { prisma, calls } = prismaWith()
  const out = await profileActivity(prisma, null, [{ userId: 'sam', label: 'Kids' }])
  assert.equal(calls.every((w) => !('accountId' in w)), true)
  // The other account's row is now in: its id is the same person.
  assert.equal(out.get(keyOf('sam', 'Kids')).lastSeen, ago(0).toISOString())
})

test('a source that fails leaves the others', async () => {
  const { prisma } = prismaWith({ watchActivity: { groupBy: async () => { throw new Error('no such table') } } })
  const warn = console.warn
  console.warn = () => {}
  try {
    const out = await profileActivity(prisma, 'acc', [{ userId: 'sam', label: 'Kids' }])
    assert.deepEqual(out.get(keyOf('sam', 'Kids')), { watchMinutes: 0, lastSeen: ago(90).toISOString() })
  } finally {
    console.warn = warn
  }
})

test('nothing to ask about asks nothing', async () => {
  const { prisma, calls } = prismaWith()
  const out = await profileActivity(prisma, 'acc', [{ userId: 'sam', label: '' }, { userId: null, label: 'Kids' }])
  assert.equal(out.size, 0)
  assert.equal(calls.length, 0)
})
