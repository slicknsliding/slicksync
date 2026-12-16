// SlickTrax "Not interested" feedback - lets a user say "stop recommending
// this" from a For You row. Household-wide (no userId), matching how the
// recommendation engine's own scoring is account-scoped, not per-user - see
// NotInterestedItem's schema comment for why.

/**
 * Marks an item as not interested. Upsert so re-marking an already-marked
 * item (e.g. a stale client retry) is a no-op, not a duplicate-key error.
 */
async function markNotInterested(prisma, accountId, itemId, itemType, itemName, poster) {
  const accountIdValue = accountId || 'default'
  const name = typeof itemName === 'string' && itemName.trim() ? itemName.trim().slice(0, 300) : null
  const art = typeof poster === 'string' && /^https?:\/\//i.test(poster) ? poster.slice(0, 1000) : null
  await prisma.notInterestedItem.upsert({
    where: { accountId_itemId: { accountId: accountIdValue, itemId } },
    create: { accountId: accountIdValue, itemId, itemType, itemName: name, poster: art },
    update: { ...(name ? { itemName: name } : {}), ...(art ? { poster: art } : {}) }
  })
}

/** Bring back: the title can be suggested again, for everyone here. */
async function unmarkNotInterested(prisma, accountId, itemId) {
  const r = await prisma.notInterestedItem.deleteMany({ where: { accountId: accountId || 'default', itemId } })
  return r.count > 0
}

const metahubPoster = (id) => (/^tt\d+$/.test(id) ? `https://images.metahub.space/poster/small/${id}/img` : null)

/**
 * What the household hid, newest first, each with a name and a poster.
 * Rows hidden before names were kept get theirs from Cinemeta (titleNames.js
 * keeps the lookups), and an IMDb poster when none was saved.
 */
async function listNotInterested(prisma, accountId, { fetchImpl } = {}) {
  const rows = await prisma.notInterestedItem.findMany({
    where: { accountId: accountId || 'default' },
    orderBy: { createdAt: 'desc' },
    take: 500,
    select: { itemId: true, itemType: true, itemName: true, poster: true, createdAt: true }
  })
  const items = rows.map((r) => ({ ...r, itemName: r.itemName || null, poster: r.poster || metahubPoster(r.itemId) }))
  const { fillNames } = require('./titleNames')
  await fillNames(items, {
    getName: (i) => i.itemName,
    setName: (i, n) => { i.itemName = n },
    getId: (i) => i.itemId,
    getType: (i) => i.itemType,
  }, fetchImpl).catch(() => 0)
  return items
}

/**
 * Set of itemIds marked not-interested for this account - same shape as the
 * watchedIds/watchlistIds sets already used to filter /recommendations
 * candidates, so it drops into the existing filter expression directly.
 */
async function getNotInterestedIds(prisma, accountId) {
  const accountIdValue = accountId || 'default'
  const rows = await prisma.notInterestedItem.findMany({
    where: { accountId: accountIdValue },
    select: { itemId: true }
  })
  return new Set(rows.map((r) => r.itemId))
}

/**
 * Full rows (itemId + itemType), needed to build the "movie:<id>"/
 * "series:<id>" affinity keys computeNotInterestedPenalties walks to find
 * similar items to downweight - getNotInterestedIds alone doesn't carry
 * itemType.
 */
async function getNotInterestedItems(prisma, accountId) {
  const accountIdValue = accountId || 'default'
  return prisma.notInterestedItem.findMany({
    where: { accountId: accountIdValue },
    select: { itemId: true, itemType: true }
  })
}

module.exports = { markNotInterested, unmarkNotInterested, listNotInterested, getNotInterestedIds, getNotInterestedItems }
