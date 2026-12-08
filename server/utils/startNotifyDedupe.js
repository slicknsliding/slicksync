// One "started watching" per viewing, whichever pipeline sees it first.
//
// The AIOStreams proxy, AIOStreams' own apps (through Watch State) and a
// Jellyfin server's sessions list can each report the same viewing starting:
// an Odin stream that also runs through the proxy reaches SlickSync twice,
// seconds apart. Each pipeline claims the start here before announcing it,
// and only the first claim for a person and title within the window wins.

const WINDOW_MS = 10 * 60 * 1000
const claims = new Map() // `${accountId}:${userId}:${itemId}` -> expiresAt

function claimStart(accountId, userId, itemId) {
  if (!userId || !itemId) return true
  const now = Date.now()
  for (const [key, expiresAt] of claims) if (expiresAt <= now) claims.delete(key)
  const key = `${accountId || 'default'}:${userId}:${itemId}`
  if (claims.has(key)) return false
  claims.set(key, now + WINDOW_MS)
  return true
}

/**
 * Has a live pipeline already announced this viewing? Looks without claiming.
 * The library poller's "watched" message asks, so a viewing Stremio's own
 * player events announced as started is not announced a second time once the
 * poll finds it.
 */
function hasClaim(accountId, userId, itemId) {
  if (!userId || !itemId) return false
  const expiresAt = claims.get(`${accountId || 'default'}:${userId}:${itemId}`)
  return expiresAt !== undefined && expiresAt > Date.now()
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
  if (!claimStart(accountId, user.id, viewing.itemId)) return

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

module.exports = { claimStart, hasClaim, announceViewingStart, episodeSuffix, WINDOW_MS, forgetClaimsForTests: () => claims.clear() }
