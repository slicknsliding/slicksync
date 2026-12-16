// Year in Review notice: on January 1 the bell and a push say the year that
// just ended is ready, and tapping it opens Metrics on that year.
//
// The share picture is drawn in the browser when someone taps Share
// (client/lib/wrappedCard.ts), so the notice carries no image - only the
// count and a link.
//
// On by default (notifyOnYearInReview !== false), on purpose: it is one
// notice a year, and the monthly recap switch it sits next to is off by
// default, so tying it to that switch would mean it almost never arrived.
// Sent only during January in the account's own timezone, so an install
// set up in June does not announce the year before.

const { resolveAccountTimezone } = require('./dateUtils')
const { createNotification } = require('./notificationStore')
const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')

function localYearMonth(now, timeZone) {
  let fmt
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit' })
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: '2-digit' })
  }
  const parts = fmt.formatToParts(now)
  return {
    year: Number(parts.find((p) => p.type === 'year')?.value),
    month: Number(parts.find((p) => p.type === 'month')?.value),
  }
}

function noticeText(year, titles, people) {
  const titleWord = titles === 1 ? 'title' : 'titles'
  const peopleWord = people === 1 ? 'person' : 'people'
  return {
    title: `Your ${year} Year in Review is ready`,
    body: `${titles} ${titleWord} across ${people} ${peopleWord}. Open it to share the picture.`,
  }
}

async function readSync(prisma, accountId) {
  const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
  let cfg = account?.sync
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
  return cfg && typeof cfg === 'object' ? cfg : {}
}

/**
 * Send last year's notice once, during January. Returns what happened, for
 * tests: 'off' | 'not-january' | 'already' | 'empty' | 'sent'.
 */
async function checkYearInReviewNotice(prisma, accountId, now = new Date()) {
  if (!accountId) return 'off'
  const cfg = await readSync(prisma, accountId)
  if (cfg.notifyOnYearInReview === false) return 'off'

  const timeZone = await resolveAccountTimezone(prisma, accountId)
  const { year, month } = localYearMonth(now, timeZone)
  if (month !== 1) return 'not-january'
  const target = year - 1
  if (cfg.lastYearInReviewYear === target) return 'already'

  const users = await prisma.user.findMany({ where: { accountId }, select: { id: true, username: true, email: true } })
  const { buildYearInReview } = require('./yearInReview')
  const data = await buildYearInReview(prisma, accountId, target, users)
  const markDone = () => require('./accountSync').setAccountSyncKeys(prisma, accountId, { lastYearInReviewYear: target })
  if (!data?.hasData) {
    await markDone()
    return 'empty'
  }

  const titles = (data.moviesWatched || 0) + (data.showsWatched || 0)
  const people = data.peopleCount || (data.perUser || []).length || 1
  const { title, body } = noticeText(target, titles, people)
  const payload = { title, body, icon: '/android-chrome-192x192.png', url: `/metrics?year=${target}` }

  const { queueIfDigest } = require('./notificationDigest')
  const queued = await queueIfDigest(prisma, accountId, { switchKey: 'notifyOnYearInReview', onByDefault: true, category: 'recap', summary: `${title} — ${body}` })
  if (!queued) {
    await createNotification(prisma, accountId, { type: 'recap', title, body, url: payload.url, dedupeKey: `year-in-review:${target}` })
    if (isPushEnabled()) {
      try { await sendPushToAccount(prisma, accountId, payload) } catch (e) { console.warn('[YearInReview] Push failed:', e?.message) }
    }
  }
  await markDone()
  return 'sent'
}

module.exports = { checkYearInReviewNotice, noticeText, localYearMonth }
