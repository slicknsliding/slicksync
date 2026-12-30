// One "started watching" per viewing, whichever pipeline sees it first.
//
// The AIOStreams proxy, AIOStreams' own apps (through Watch State), Stremio's
// player events, a Jellyfin server's sessions list and the library poller can
// each report the same viewing: an Odin stream that also runs through the
// proxy reaches SlickSync twice, seconds apart. Each pipeline claims the start
// here before announcing it, and only the first claim wins.
//
// A viewing is over once nobody has seen it for WINDOW_MS. Every pipeline that
// still sees it (playing, pausing, stopping) renews the claim, so a resume
// after a pause is not a second start however long the film has been running.

const WINDOW_MS = 60 * 60 * 1000
// Titles remembered at once, and viewings per title. Far more than a
// household needs; the oldest go first.
const MAX_TITLES = 5000
const MAX_PER_TITLE = 50
const claims = new Map() // `${accountId}:${userId}:${itemId}` -> [{ season, episode, label, until }], oldest title first

/**
 * Are these two the same viewing of one title? `label` tells apart two streams
 * of a show that carry no episode number. Whatever one side does not know
 * can't tell them apart: a stream with no episode and a library save that
 * names one are the same viewing.
 */
function sameViewing(a, b) {
  if (a.episode != null && b.episode != null) {
    return Number(a.episode) === Number(b.episode) && (a.season == null || b.season == null || Number(a.season) === Number(b.season))
  }
  if (a.label && b.label) return a.label === b.label
  return true
}

// The live claims of a title, and the one this viewing already has.
function findClaim(accountId, userId, itemId, viewing) {
  const now = Date.now()
  const key = `${accountId || 'default'}:${userId}:${itemId}`
  const list = (claims.get(key) || []).filter((c) => c.until > now)
  // The newest first, so a stream with no episode is the one watched last.
  const held = [...list].sort((a, b) => b.until - a.until).find((c) => sameViewing(c, viewing))
  return { key, list, held, until: now + WINDOW_MS }
}

function saveClaims(key, list) {
  // Set again so the Map stays in order of last seen.
  claims.delete(key)
  claims.set(key, list.slice(-MAX_PER_TITLE))
  const now = Date.now()
  for (const [k, l] of claims) {
    if (claims.size <= MAX_TITLES && l.some((c) => c.until > now)) break
    claims.delete(k)
  }
}

function renew(claim, viewing, until) {
  claim.until = until
  claim.season ??= viewing.season ?? null
  claim.episode ??= viewing.episode ?? null
  claim.label ??= viewing.label ?? null
}

/**
 * Claim the start of a viewing: true for the first to claim it, false when it
 * is already announced (and it is seen again now, so the claim is renewed).
 * `viewing`: { season, episode, label }, all optional.
 */
function claimStart(accountId, userId, itemId, viewing = {}) {
  if (!userId || !itemId) return true
  const { key, list, held, until } = findClaim(accountId, userId, itemId, viewing)
  if (held) renew(held, viewing, until)
  else list.push({ season: viewing.season ?? null, episode: viewing.episode ?? null, label: viewing.label ?? null, until })
  saveClaims(key, list)
  return !held
}

/**
 * This viewing was just seen: keep its claim, announcing nothing. A claim that
 * is gone (a restart forgets them) is made again, unless `create` is false -
 * for a caller that can't tell whether the start was ever announced.
 */
function touchClaim(accountId, userId, itemId, viewing = {}, { create = true } = {}) {
  if (!userId || !itemId) return
  if (create || findClaim(accountId, userId, itemId, viewing).held) claimStart(accountId, userId, itemId, viewing)
}

/**
 * What a "started watching" adds after a show's name: " S2E6 - Panic Attack",
 * or " S2E6" with no episode name, or nothing for a film. Every pipeline that
 * announces a start words it this way.
 */
function episodeSuffix({ itemType, season, episode, episodeName }) {
  if (itemType !== 'series' || season == null || episode == null) return ''
  return ` S${season}E${episode}${episodeName ? ` - ${episodeName}` : ''}`
}

/**
 * The "started watching" for a viewing a live pipeline saw begin: Discord,
 * phone push and the watch.started automation trigger, once per viewing.
 * `viewing` names the title already: { itemId, itemType, videoId, season,
 * episode, title, episodeName, poster }.
 */
async function announceViewingStart(prisma, user, viewing) {
  const accountId = user.accountId || 'default'
  const { title, episodeName, poster } = viewing
  if (!title) return
  let cfg = {}
  try {
    const account = await prisma.appAccount.findFirst({ where: { id: accountId }, select: { sync: true } })
    cfg = typeof account?.sync === 'string' ? JSON.parse(account.sync) : (account?.sync || {})
  } catch { cfg = {} }
  if (cfg?.notifyOnActivity !== true) return
  if (user.notifyOnWatch === false) return
  // Another pipeline may already have announced this same viewing.
  if (!claimStart(accountId, user.id, viewing.itemId, viewing)) return

  const episodeTag = episodeSuffix({ ...viewing, episodeName })
  const webhookUrl = user.discordWebhookUrl || cfg.webhookUrl || null
  if (webhookUrl) {
    const { sendSessionStartNotification } = require('./sessionTracker')
    await sendSessionStartNotification(webhookUrl, {
      itemName: title,
      itemType: viewing.itemType,
      itemId: viewing.itemId,
      videoId: viewing.itemType === 'series' ? viewing.videoId : null,
      season: viewing.season ?? null,
      episode: viewing.episode ?? null,
      startTime: new Date(),
      poster: poster || null,
    }, user).catch(() => {})
  }
  try {
    const { emitAutomationEvent } = require('./automation/engine')
    await emitAutomationEvent(prisma, accountId, 'watch.started', {
      username: user.username || '',
      userId: user.id,
      itemName: title,
      itemId: viewing.itemId,
      contentType: viewing.itemType === 'series' ? 'series' : 'movie',
    })
  } catch { /* emit never throws; guards the require itself */ }
  const { notifyPushForType } = require('./pushNotifications')
  await notifyPushForType(prisma, accountId, 'notifyOnActivity', {
    title: `${user.username || user.email || 'Someone'} started watching`,
    body: `${title}${episodeTag}`,
    icon: poster || '/android-chrome-192x192.png',
    url: '/activity',
  }).catch(() => {})
}

module.exports = {
  claimStart,
  touchClaim,
  sameViewing,
  announceViewingStart,
  episodeSuffix,
  WINDOW_MS,
  MAX_TITLES,
  claimCountForTests: () => claims.size,
  forgetClaimsForTests: () => claims.clear(),
}
