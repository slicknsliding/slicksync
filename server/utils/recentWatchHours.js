// The household's watch hours over the last 30 days, for the Vault's cost per
// hour. The same figure as adding up those days of the all-time metrics feed
// (watchTime.byDay in metricsBuilder.js), without building the feed: the
// database sums each person's days, and only people who share an email with
// someone else (the only rows the dedup can touch) are read row by row.

const { findSharedEmailUserIds, dedupWatchActivityBySharedEmail } = require('./watchDedup')

const DAYS = 30

async function recentWatchHours(prisma, accountId, now = new Date()) {
  const users = await prisma.user.findMany({
    where: { accountId },
    select: { id: true, email: true, nuvioProfileId: true, excludeFromHouseholdStats: true },
  })
  // Watch time is dated by day, so the window starts at the start of its first day.
  const from = new Date(`${new Date(now.getTime() - DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00.000Z`)
  const where = { accountId, date: { gte: from } }
  const shared = findSharedEmailUserIds(users)
  const [sums, sharedRows] = await Promise.all([
    prisma.watchActivity.groupBy({ by: ['userId', 'date'], where, _sum: { watchTimeSeconds: true } }),
    shared.size
      ? prisma.watchActivity.findMany({
          where: { ...where, userId: { in: [...shared] } },
          select: { userId: true, itemId: true, date: true, watchTimeSeconds: true, profileLabel: true },
          orderBy: { date: 'asc' },
        })
      : [],
  ])

  // Only people who are still here and count toward the household's numbers.
  const counted = new Set(users.filter((u) => !u.excludeFromHouseholdStats).map((u) => u.id))
  const secondsByDay = new Map()
  const add = (userId, date, seconds) => {
    if (!counted.has(userId)) return
    const day = new Date(date).toISOString().slice(0, 10)
    secondsByDay.set(day, (secondsByDay.get(day) || 0) + (seconds || 0))
  }
  for (const s of sums) if (!shared.has(s.userId)) add(s.userId, s.date, s._sum?.watchTimeSeconds)
  for (const a of dedupWatchActivityBySharedEmail(sharedRows, shared)) add(a.userId, a.date, a.watchTimeSeconds)

  // Each day is rounded to two decimals before it is added, as the feed does,
  // so the total matches it to the last digit.
  return [...secondsByDay.keys()].sort()
    .reduce((sum, day) => sum + Math.round((secondsByDay.get(day) / 3600) * 100) / 100, 0)
}

module.exports = { recentWatchHours }
