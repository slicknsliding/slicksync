// Monthly poster mosaic: a collage of every distinct title the household
// watched in a calendar month, posted to Discord as an actual picture -
// a scrapbook page, not a stat block. Reuses MovieWatchHistory /
// EpisodeWatchHistory (the same source History/Activity already read) since
// those carry title+poster; WatchActivity is deltas only, no display
// metadata - same reasoning as their own header comments in schema.sqlite.prisma.
//
// Image compositing uses Jimp, not sharp: Jimp is pure JavaScript with zero
// native bindings, which matters on this image's bun+Alpine build - sharp's
// prebuilt binaries are a real risk there (musl vs glibc, bun's optional-
// dependency resolution), Jimp has no binary to fail to resolve. Verified
// against Jimp's own v1.x test suite (composite.node.test.ts) rather than
// guessed: `new Jimp({ width, height, color })` for a blank canvas,
// `Jimp.read(buffer)`, `image.cover({ w, h })` for a crop-to-fill resize
// that doesn't squash non-2:3 posters, `canvas.composite(img, x, y)`, and
// `canvas.getBuffer('image/png')`.
//
// The month/count caption is sent as the Discord message's own text content
// (see generateAndPostMosaic), not drawn into the image - avoids depending
// on Jimp's bitmap-font plugin at all, and a caption above a picture is a
// perfectly normal Discord message shape anyway.

const { safeFetch, instancePolicy } = require('./safeUrl')
const { Jimp } = require('jimp')
const { readBounded } = require('./boundedBody')
const { monthBoundsInTimezone } = require('./dateUtils')
const { postDiscordFile } = require('./notify')
const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')
const { persistBellNotification } = require('./notificationStore')

const MAX_TILES = 24
const TILE_W = 200
const TILE_H = 300
const GUTTER = 6
const BG_COLOR = 0x0d1117ff // matches the app's own dark background

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/**
 * Every distinct title (movie or show) the account's users watched during
 * `yearMonth`, one entry per title (deduped across users and, for shows,
 * across episodes - the mosaic is "what did we watch," not "how many
 * episodes"), newest-watched first, capped at MAX_TILES.
 */
async function getMonthTitles(prisma, accountId, yearMonth, timeZone) {
  return withPosters(await watchedTitles(prisma, accountId, yearMonth, timeZone))
}

const withPosters = (titles) => titles.filter((t) => t.poster).slice(0, MAX_TILES)

// All of them, posters or not, newest-watched first: the recap's count.
async function watchedTitles(prisma, accountId, yearMonth, timeZone) {
  const { start, end } = monthBoundsInTimezone(yearMonth, timeZone)

  const [movies, episodes] = await Promise.all([
    prisma.movieWatchHistory.findMany({
      where: { accountId, watchedAt: { gte: start, lt: end } },
      select: { itemId: true, itemName: true, poster: true, watchedAt: true },
    }),
    prisma.episodeWatchHistory.findMany({
      where: { accountId, watchedAt: { gte: start, lt: end } },
      select: { showId: true, showName: true, poster: true, watchedAt: true },
    }),
  ])

  const byId = new Map()
  for (const m of movies) {
    const prev = byId.get(m.itemId)
    if (!prev || m.watchedAt > prev.watchedAt) {
      byId.set(m.itemId, { id: m.itemId, name: m.itemName, poster: m.poster, watchedAt: m.watchedAt })
    }
  }
  for (const e of episodes) {
    const prev = byId.get(e.showId)
    if (!prev || e.watchedAt > prev.watchedAt) {
      byId.set(e.showId, { id: e.showId, name: e.showName, poster: e.poster, watchedAt: e.watchedAt })
    }
  }

  return Array.from(byId.values()).sort((a, b) => b.watchedAt - a.watchedAt)
}

// A poster address comes from the person's provider; one that never finishes
// or sends far more than a poster must not hold up the pass over every account.
const TILE_TIMEOUT_MS = 15000
const TILE_MAX_BYTES = 10 * 1024 * 1024

async function fetchPosterTile(url, { timeoutMs = TILE_TIMEOUT_MS } = {}) {
  try {
    const res = await safeFetch(url, { signal: AbortSignal.timeout(timeoutMs) }, instancePolicy())
    if (!res.ok) return null
    const buf = await readBounded(res, { maxBytes: TILE_MAX_BYTES, timeoutMs })
    const img = await Jimp.read(buf)
    img.cover({ w: TILE_W, h: TILE_H })
    return img
  } catch {
    return null
  }
}

/**
 * Fetches every title's poster and composites them into a grid PNG. Skips
 * (rather than fails) any poster that doesn't load - a mosaic missing one
 * tile beats no mosaic at all.
 */
async function buildMosaicBuffer(titles) {
  const tiles = (await Promise.all(titles.map((t) => fetchPosterTile(t.poster)))).filter(Boolean)
  if (tiles.length === 0) return null

  const cols = Math.min(6, Math.ceil(Math.sqrt(tiles.length)))
  const rows = Math.ceil(tiles.length / cols)
  const width = cols * TILE_W + (cols + 1) * GUTTER
  const height = rows * TILE_H + (rows + 1) * GUTTER

  const canvas = new Jimp({ width, height, color: BG_COLOR })
  tiles.forEach((tile, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    canvas.composite(tile, GUTTER + col * (TILE_W + GUTTER), GUTTER + row * (TILE_H + GUTTER))
  })

  return canvas.getBuffer('image/png')
}

/**
 * Builds and posts the mosaic for `yearMonth`. Returns a summary rather than
 * throwing, so both the scheduler and the manual "Generate Now" route can
 * report/log without a try/catch of their own.
 *
 * The recap always goes to the bell and as a push. `webhookUrl` is optional:
 * the collage image is Discord-only (posting a file to a webhook), with no
 * equivalent for web push (image support there is inconsistent across
 * browsers and unreliable on iOS), so with a webhook it is posted there too.
 *
 * `notice: false` skips the bell and push - the scheduler passes it when it
 * already sent them this month and is only retrying a failed Discord post.
 * `posted` reports the whole job; `noticeSent` the bell and push alone.
 */
async function generateAndPostMosaic(prisma, accountId, webhookUrl, yearMonth, timeZone, { notice = true } = {}) {
  const watched = await watchedTitles(prisma, accountId, yearMonth, timeZone)
  if (watched.length === 0) return { posted: false, reason: 'nothing watched', count: 0 }

  const [y, m] = yearMonth.split('-').map(Number)
  const label = `${MONTH_NAMES[m - 1]} ${y}`
  const count = watched.length
  const watchedLine = `${count} title${count === 1 ? '' : 's'} watched`

  if (notice) {
    const payload = { title: `${label} recap`, body: `${watchedLine} in ${MONTH_NAMES[m - 1]}`, icon: '/android-chrome-192x192.png', url: '/metrics' }
    // Not notifyPushForType: that checks the switch, and Generate now has to
    // work before the switch is turned on. The scheduler checks it itself.
    try {
      // Digest mode with the switch on: the recap goes into the digest. (The
      // collage below still posts to Discord on its own.)
      const { queueIfDigest } = require('./notificationDigest')
      const queued = await queueIfDigest(prisma, accountId, { switchKey: 'notifyOnMosaic', category: 'recap', summary: `${payload.title} — ${payload.body}` })
      if (!queued) {
        await persistBellNotification(prisma, accountId, 'notifyOnMosaic', payload)
        if (isPushEnabled()) await sendPushToAccount(prisma, accountId, payload)
      }
    } catch (e) {
      console.warn('[PosterMosaic] Recap notice failed:', e?.message)
    }
  }
  const done = { count, month: label, noticeSent: notice }
  if (!webhookUrl) return { posted: true, reason: null, ...done }

  const buffer = await buildMosaicBuffer(withPosters(watched))
  if (!buffer) return { posted: false, reason: 'no posters resolved', ...done }

  const ok = await postDiscordFile(webhookUrl, buffer, `slicksync-${yearMonth}.png`, `**${label} — ${watchedLine}**`)
  return { posted: !!ok, reason: ok ? null : 'discord post failed', ...done }
}

let mosaicTimer = null
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // matches vault monitor's cadence - a month rollover only needs catching once, no finer granularity needed

async function checkAndPostIfNewMonth(prisma, accountId) {
  if (!accountId) return
  try {
    const { getAccountMonthString, previousMonthString, resolveAccountTimezone } = require('./dateUtils')
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    cfg = cfg || {}
    if (cfg.notifyOnMosaic !== true) return

    const timeZone = await resolveAccountTimezone(prisma, accountId)
    const targetMonth = previousMonthString(getAccountMonthString(new Date(), timeZone))
    if (cfg.lastMosaicMonth === targetMonth) return // already handled this month

    const result = await generateAndPostMosaic(prisma, accountId, cfg.webhookUrl, targetMonth, timeZone, {
      notice: cfg.lastRecapNoticeMonth !== targetMonth,
    })
    // Mark done on a real post OR a genuinely empty month - only leave it
    // unmarked (so the next 6h check retries) on an actual failure
    // (Discord unreachable, every poster fetch failed). The bell and push
    // are marked on their own, so a Discord retry doesn't send them again.
    const keys = {}
    if (result.noticeSent) keys.lastRecapNoticeMonth = targetMonth
    if (result.posted || result.reason === 'nothing watched') keys.lastMosaicMonth = targetMonth
    if (Object.keys(keys).length) {
      // A fresh read: building and posting the mosaic takes a while.
      await require('./accountSync').setAccountSyncKeys(prisma, accountId, keys)
    }
  } catch (e) {
    console.warn('[PosterMosaic] Monthly check failed:', e?.message)
  }
}

// accountId: the household on private, undefined on public = every account.
async function checkAllAccounts(prisma, accountId) {
  let ids
  try {
    ids = await require('./helpers/database').scheduledAccountIds(prisma, accountId)
  } catch (e) {
    console.warn('[PosterMosaic] Monthly check failed:', e?.message)
    return
  }
  for (const id of ids) {
    await checkAndPostIfNewMonth(prisma, id)
    // The yearly notice rides the same six-hour check: see yearInReviewNotice.js.
    try {
      await require('./yearInReviewNotice').checkYearInReviewNotice(prisma, id)
    } catch (e) {
      console.warn('[YearInReview] Yearly check failed:', e?.message)
    }
  }
}

function scheduleMosaicMonitor(prisma, accountId) {
  if (mosaicTimer) clearInterval(mosaicTimer)
  checkAllAccounts(prisma, accountId)
  mosaicTimer = setInterval(() => checkAllAccounts(prisma, accountId), CHECK_INTERVAL_MS)
}

module.exports = { fetchPosterTile, getMonthTitles, buildMosaicBuffer, generateAndPostMosaic, scheduleMosaicMonitor, MAX_TILES }
