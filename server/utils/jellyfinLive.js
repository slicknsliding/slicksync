// What people signed in to a Jellyfin-compatible server are playing right now.
//
// The Jellyfin provider reads the server's own sessions list on every library
// read (the activity monitor's one-minute pass), already turned into
// SlickSync's ids, and leaves the result here. Now Playing reads it the same
// way it reads utils/watchState.js liveViewings(); the activity monitor
// announces the viewings that are new since the last pass.
//
// A server that pushes its sessions list (utils/jellyfinSocket.js) has the
// list read again the moment something starts, pauses or stops.
//
// Kept per sign-in: a merged person reads two logins, and each login's list
// replaces only its own.
//
// Kept in memory only: a viewing is "now", and after a restart the next pass
// fills it again within a minute.

// A pass is every minute; a viewing not seen again within this long is over.
const STALE_MS = 150 * 1000
// How long a start waits to be announced before it is no longer news.
const PENDING_START_MS = 5 * 60 * 1000

const byUser = new Map() // slicksync userId -> Map(source -> { at, viewings: [...] })
const pausedSince = new Map() // the same key -> ms the pause was first seen
const startedAt = new Map() // `${userId}|${videoKey}` -> ms the viewing was first seen
const pendingStarts = [] // { userId, viewing } not yet announced

function videoKey(v) {
  return v.videoId || v.itemId
}

// A person's lists that are still fresh, one per sign-in.
function freshEntries(userId, now = Date.now()) {
  const sources = byUser.get(userId)
  return sources ? [...sources.values()].filter((e) => now - e.at <= STALE_MS) : []
}

function recordLive(userId, viewings, source = 'default') {
  if (!userId) return
  const now = Date.now()
  let sources = byUser.get(userId)
  if (!sources) { sources = new Map(); byUser.set(userId, sources) }
  const previous = sources.get(source)
  // New to the person, not just to this sign-in: the same title playing on
  // their other login is not a second start.
  const previousKeys = new Set([
    ...(previous && now - previous.at < STALE_MS ? previous.viewings : []),
    ...freshEntries(userId, now).filter((e) => e !== previous).flatMap((e) => e.viewings),
  ].map(videoKey))
  for (const v of viewings) {
    const key = `${userId}|${videoKey(v)}`
    if (!startedAt.has(key)) startedAt.set(key, now)
    // When the pause was first seen: each pass renews the list, so the list's own time
    // only says when it was last checked.
    if (v.paused === true) { if (!pausedSince.has(key)) pausedSince.set(key, now) } else pausedSince.delete(key)
    if (!previousKeys.has(videoKey(v)) && !v.paused) pendingStarts.push({ userId, viewing: v, at: now })
  }
  sources.set(source, { at: now, viewings })
  // Forget start times of viewings that ended everywhere, so a rewatch
  // tomorrow is new.
  const live = new Set(freshEntries(userId, now).flatMap((e) => e.viewings).map((v) => `${userId}|${videoKey(v)}`))
  for (const key of startedAt.keys()) {
    if (key.startsWith(`${userId}|`) && !live.has(key)) { startedAt.delete(key); pausedSince.delete(key) }
  }
}

/** The same shape as watchState.liveViewings(), for Now Playing. */
function liveViewings(userIds = null) {
  const now = Date.now()
  const out = []
  for (const userId of byUser.keys()) {
    if (userIds && !userIds.includes(userId)) continue
    const seen = new Set()
    // Newest list first: a title on two of their logins shows once, as the newer one has it.
    for (const entry of freshEntries(userId, now).sort((a, b) => b.at - a.at)) for (const v of entry.viewings) {
      if (seen.has(videoKey(v))) continue
      seen.add(videoKey(v))
      out.push({
        userId,
        itemId: v.itemId,
        itemType: v.itemType,
        videoId: v.videoId,
        itemName: v.itemName,
        poster: v.poster,
        season: v.season ?? null,
        episode: v.episode ?? null,
        startedAt: new Date(startedAt.get(`${userId}|${videoKey(v)}`) || entry.at),
        // Where it was at the last pass, moved on by the time since unless paused.
        positionMs: v.paused ? v.positionMs : Math.min(v.positionMs + (now - entry.at), v.durationMs || Infinity),
        // When playback stood at positionMs: now, since it was just moved on.
        positionAt: v.paused ? entry.at : now,
        durationMs: v.durationMs,
        paused: v.paused === true,
        ...(v.paused === true && pausedSince.has(`${userId}|${videoKey(v)}`) ? { pausedAt: pausedSince.get(`${userId}|${videoKey(v)}`) } : {}),
        // The pass that last saw it, for the "updated N s ago" label.
        observedAt: entry.at,
        device: v.device ? { name: v.device.name || null, client: v.device.client || null } : null,
      })
    }
  }
  return out
}

/** Viewings that started since the last call, for the "started watching" notification. */
function drainStarts() {
  // A start nobody announced within a few passes is no longer news.
  const cutoff = Date.now() - PENDING_START_MS
  return pendingStarts.splice(0, pendingStarts.length).filter((s) => s.at >= cutoff)
}

/**
 * Is a "started watching" for this person and title waiting for the next
 * announceStarts()? The library poller asks, so its "watched" leaves the news
 * to that one.
 */
function hasPendingStart(userId, itemId, viewing = {}) {
  const { sameViewing } = require('./startNotifyDedupe')
  const cutoff = Date.now() - PENDING_START_MS
  return pendingStarts.some((s) => s.userId === userId && s.at >= cutoff && s.viewing.itemId === itemId
    && !!s.viewing.itemName && sameViewing(s.viewing, viewing))
}

/**
 * Announce the viewings of this account's people that started since the last
 * pass, and refresh open Now Playing panels when anything changed.
 * Returns how many starts of theirs it announced.
 */
async function announceStarts(prisma, accountId, users) {
  const byId = new Map(users.map((u) => [u.id, u]))
  const mine = []
  const others = []
  for (const start of drainStarts()) (byId.has(start.userId) ? mine : others).push(start)
  pendingStarts.push(...others)
  // Still on a list, playing or paused: the same viewing, so coming back after
  // dropping off the list is not a second start. Only claims that exist are
  // kept: one first seen paused was never announced.
  const { announceViewingStart, touchClaim } = require('./startNotifyDedupe')
  for (const u of users) {
    for (const v of freshEntries(u.id).flatMap((e) => e.viewings)) touchClaim(u.accountId || accountId, u.id, v.itemId, v, { create: false })
  }
  if (mine.length === 0) return 0
  try { require('./liveEvents').emitLive(accountId, 'nowplaying') } catch { /* optional */ }
  for (const { userId, viewing } of mine) {
    const user = byId.get(userId)
    await announceViewingStart(prisma, { ...user, accountId: user.accountId || accountId }, {
      itemId: viewing.itemId,
      itemType: viewing.itemType,
      videoId: viewing.videoId,
      season: viewing.season,
      episode: viewing.episode,
      title: viewing.itemName,
      poster: viewing.poster,
    }).catch((e) => console.warn('[JellyfinLive] start announcement failed:', e?.message))
  }
  return mine.length
}

// --- New devices -------------------------------------------------------------
// The devices each person has been seen playing on, kept with the account's
// settings (sync.jellyfinDevices[userId]). A device not seen before raises the
// same "new device" notification the AIOStreams proxy does - the first time a
// person is seen at all, what they're on is just remembered, so turning this
// on doesn't announce every device anyone already uses.
const MAX_DEVICES = 50

async function noteDevices(prisma, accountId, users) {
  const now = Date.now()
  const seenNow = []
  for (const u of users) {
    for (const v of freshEntries(u.id, now).flatMap((e) => e.viewings)) {
      if (v.device && (v.device.id || v.device.name)) seenNow.push({ user: u, device: v.device })
    }
  }
  if (!seenNow.length) return
  const acc = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
  let cfg = acc?.sync
  const asString = typeof cfg === 'string'
  if (asString) { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
  if (!cfg || typeof cfg !== 'object') cfg = {}
  const all = cfg.jellyfinDevices && typeof cfg.jellyfinDevices === 'object' ? cfg.jellyfinDevices : {}
  const announce = []
  let changed = false
  for (const { user, device } of seenNow) {
    const key = String(device.id || device.name)
    const list = Array.isArray(all[user.id]) ? all[user.id] : null
    if (list && list.some((d) => d.key === key)) continue
    const first = !list
    all[user.id] = [...(list || []), { key, name: device.name || null, client: device.client || null, firstSeen: new Date(now).toISOString() }].slice(-MAX_DEVICES)
    changed = true
    if (!first) announce.push({ user, device })
  }
  if (!changed) return
  const next = { ...cfg, jellyfinDevices: all }
  await prisma.appAccount.update({ where: { id: accountId }, data: { sync: asString ? JSON.stringify(next) : next } })
  for (const { user, device } of announce) {
    try {
      const what = [device.name, device.client].filter(Boolean).join(' · ') || 'a device'
      await require('./pushNotifications').notifyPushForType(prisma, accountId, 'notifyOnNewDevice', {
        title: '📱 New device',
        body: `${user.username || 'Someone'} started watching on ${what}, which they haven't used before - worth checking if that's expected.`,
        icon: '/android-chrome-192x192.png',
        url: `/users/${user.id}`,
      })
    } catch {}
  }
}

function forgetUser(userId) {
  byUser.delete(userId)
  for (const key of startedAt.keys()) if (key.startsWith(`${userId}|`)) startedAt.delete(key)
}

module.exports = { recordLive, liveViewings, drainStarts, hasPendingStart, announceStarts, noteDevices, forgetUser, STALE_MS }
