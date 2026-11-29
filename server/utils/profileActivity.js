// Watch time and "last seen" for profiles that count for someone - the profile
// cards on the Users page. A profile's plays are recorded under the person it
// counts for, carrying the profile's name (profileLabel), so both come from
// that person's rows with that name. A profile that is its own person shows
// that person's card instead, worked out like everyone else's.

const keyOf = (userId, label) => `${userId}\u0000${label}`

// A source that is missing or fails leaves its part out; the cards still show.
const safe = (fn) => Promise.resolve().then(fn).catch((error) => {
  console.warn('[ProfileActivity] a source failed:', error?.message)
  return []
})

/**
 * @param {object} prisma
 * @param {string|null} accountId  null: by person alone (their id is enough)
 * @param {{ userId: string, label: string }[]} pairs
 * @returns {Promise<Map<string, { watchMinutes: number, lastSeen: string|null }>>} keyed by profileActivity.keyOf(userId, label)
 */
async function profileActivity(prisma, accountId, pairs) {
  const out = new Map()
  const list = (pairs || []).filter((p) => p && p.userId && p.label)
  if (!list.length) return out
  const where = {
    ...(accountId ? { accountId } : {}),
    userId: { in: [...new Set(list.map((p) => p.userId))] },
    profileLabel: { in: [...new Set(list.map((p) => p.label))] },
  }
  const [activity, movies, episodes] = await Promise.all([
    safe(() => prisma.watchActivity.groupBy({ by: ['userId', 'profileLabel'], where, _sum: { watchTimeSeconds: true }, _max: { createdAt: true } })),
    safe(() => prisma.movieWatchHistory.groupBy({ by: ['userId', 'profileLabel'], where, _max: { watchedAt: true } })),
    safe(() => prisma.episodeWatchHistory.groupBy({ by: ['userId', 'profileLabel'], where, _max: { watchedAt: true } })),
  ])
  const seconds = new Map()
  const seen = new Map()
  const note = (row, when) => {
    if (!when) return
    const at = new Date(when)
    if (Number.isNaN(at.getTime())) return
    const k = keyOf(row.userId, row.profileLabel)
    const was = seen.get(k)
    if (!was || at > was) seen.set(k, at)
  }
  for (const row of activity) {
    const k = keyOf(row.userId, row.profileLabel)
    seconds.set(k, (seconds.get(k) || 0) + (row._sum?.watchTimeSeconds || 0))
    note(row, row._max?.createdAt)
  }
  for (const row of [...movies, ...episodes]) note(row, row._max?.watchedAt)
  for (const p of list) {
    const k = keyOf(p.userId, p.label)
    out.set(k, { watchMinutes: Math.round((seconds.get(k) || 0) / 60), lastSeen: seen.get(k)?.toISOString() || null })
  }
  return out
}

module.exports = { profileActivity, keyOf }
