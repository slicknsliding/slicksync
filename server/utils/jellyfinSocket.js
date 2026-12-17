// Now Playing within a second or two for people on a server that pushes its
// sessions list: a real Jellyfin, and AIOMetadata from 4.3.
//
// Each of them gets the socket every Jellyfin app holds, following the list
// (SessionsStart). When what is playing changes - a start, a pause, a stop,
// another title - their live viewing is read again at once (the provider's
// readLive) instead of at the next one-minute pass, and open Now Playing
// panels are told (liveEvents 'nowplaying').
//
// The list a socket pushes is only a signal: what Now Playing shows always
// comes from the same reads the minute pass makes, and the pass carries on
// as before. A socket that can't be held leaves things as they were.
//
// Not on an instance that serves strangers: there a typed-in address has to
// be checked at every connection (utils/safeUrl), which a socket can't be.
//
// The activity monitor's pass keeps the sockets in step with who is signed
// in (ensure); a dropped socket comes back by itself, waiting longer after
// each failure. Each socket says SlickSync plays nothing, so the server's
// apps never offer it as somewhere to cast to.

const PUSH_GAP_MS = 1500 // how often the server may push the list, at most
const SETTLE_MS = 1000 // a burst of changes is one read
const RETRY_MIN_MS = 30 * 1000
const RETRY_MAX_MS = 10 * 60 * 1000
const UNSEEN_MS = 5 * 60 * 1000 // a socket no pass has asked for this long is closed
const DECLARE_EVERY_MS = 24 * 60 * 60 * 1000 // AIOMetadata forgets a device's capabilities after 7 days
const MAX_SOCKETS = 500

const sockets = new Map() // slicksync userId -> conn
const accounts = new Map() // accountId -> { prisma, users }, for announcing starts

function enabled() {
  if (typeof WebSocket !== 'function') return false
  try { return !require('../providers/jellyfinAuth').restrictsPrivateAddresses() } catch { return false }
}

const normId = (id) => String(id || '').replace(/-/g, '').toLowerCase()

// The sign-in a socket was opened for: a reconnect (new token) or another
// server opens a new one.
function signInKey(user) {
  const token = require('crypto').createHash('sha256').update(String(user.jellyfinToken || '')).digest('hex').slice(0, 16)
  return `${user.jellyfinServerUrl}|${user.jellyfinUserId}|${token}`
}

/** What is playing in a pushed list, without positions: changes only on a start, pause, stop or switch. */
function playingSignature(list) {
  if (!Array.isArray(list)) return null
  return list
    .filter((s) => s && s.NowPlayingItem)
    .map((s) => `${normId(s.UserId)}|${normId(s.DeviceId)}|${normId(s.NowPlayingItem.Id)}|${s.PlayState?.IsPaused === true}`)
    .sort()
    .join(',')
}

function send(ws, MessageType, Data) {
  try { ws.send(JSON.stringify(Data === undefined ? { MessageType } : { MessageType, Data })) } catch { /* closing */ }
}

function clearTimers(conn) {
  clearInterval(conn.keepAlive)
  clearTimeout(conn.settle)
  clearTimeout(conn.retry)
  conn.keepAlive = conn.settle = conn.retry = null
}

function stop(conn) {
  conn.stopped = true
  clearTimers(conn)
  const ws = conn.ws
  conn.ws = null
  if (ws) { try { ws.close() } catch { /* already gone */ } }
  if (sockets.get(conn.userId) === conn) sockets.delete(conn.userId)
}

function later(conn, waitMs) {
  if (conn.stopped) return
  conn.failures += 1
  const wait = waitMs ?? Math.min(RETRY_MIN_MS * 2 ** (conn.failures - 1), RETRY_MAX_MS)
  clearTimeout(conn.retry)
  conn.retry = setTimeout(() => { conn.retry = null; connect(conn) }, wait)
  conn.retry.unref?.()
}

async function connect(conn) {
  if (conn.stopped || conn.ws) return
  let feed = null
  try { feed = await conn.providerFor(conn.user)?.liveSocket?.() } catch { /* asked again later */ }
  if (conn.stopped) return
  // This server pushes nothing (yet): asked again in a while, in case it is updated.
  if (!feed) return later(conn, RETRY_MAX_MS)
  let ws
  try {
    ws = new WebSocket(feed.url, { headers: feed.headers })
  } catch {
    return later(conn)
  }
  conn.ws = ws
  conn.userDataHints = feed.userDataHints === true
  ws.addEventListener('open', () => {
    if (conn.ws !== ws) return
    conn.failures = 0
    send(ws, 'SessionsStart', `0,${PUSH_GAP_MS}`)
    declare(conn)
  })
  ws.addEventListener('message', (event) => {
    if (conn.ws === ws) onMessage(conn, ws, event.data)
  })
  ws.addEventListener('close', () => {
    if (conn.ws !== ws) return
    conn.ws = null
    clearInterval(conn.keepAlive)
    conn.keepAlive = null
    conn.lastSig = null
    later(conn)
  })
  ws.addEventListener('error', () => { /* close follows */ })
}

function onMessage(conn, ws, data) {
  let message
  try { message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')) } catch { return }
  const type = message?.MessageType
  if (type === 'ForceKeepAlive') {
    // The server drops a socket it hasn't heard from in this many seconds.
    const seconds = Number(message.Data) > 0 ? Number(message.Data) : 60
    clearInterval(conn.keepAlive)
    conn.keepAlive = setInterval(() => send(ws, 'KeepAlive'), Math.max(10, seconds / 2) * 1000)
    conn.keepAlive.unref?.()
    send(ws, 'KeepAlive')
  } else if (type === 'Sessions') {
    const sig = playingSignature(message.Data)
    if (sig === null || sig === conn.lastSig) return
    conn.lastSig = sig
    settleThenRefresh(conn)
  } else if (type === 'UserDataChanged' && conn.userDataHints) {
    settleThenRefresh(conn)
  }
}

// SlickSync only listens: kept out of the apps' cast menus (providers/jellyfin
// declareWatchOnly). Said again daily while the socket stays open.
function declare(conn) {
  conn.declaredAt = Date.now()
  Promise.resolve()
    .then(() => conn.providerFor(conn.user)?.declareWatchOnly?.())
    .catch(() => { conn.declaredAt = 0 })
}

function settleThenRefresh(conn) {
  clearTimeout(conn.settle)
  conn.settle = setTimeout(() => { conn.settle = null; refresh(conn) }, SETTLE_MS)
  conn.settle.unref?.()
}

/** What the account's Now Playing shows from Jellyfin, positions left out. */
function shownSignature(account) {
  if (!account) return null
  return require('./jellyfinLive').liveViewings(account.users.map((u) => u.id))
    .map((v) => [v.userId, v.itemId, v.videoId, v.season, v.episode, v.paused === true, v.device?.name || ''].join('|'))
    .sort()
    .join('\n')
}

async function refresh(conn) {
  if (conn.stopped) return
  if (conn.reading) { conn.again = true; return }
  conn.reading = true
  try {
    const provider = conn.providerFor(conn.user)
    if (!provider || typeof provider.readLive !== 'function') return
    const account = accounts.get(conn.accountId)
    const before = shownSignature(account)
    await provider.readLive()
    conn.refreshedAt = Date.now()
    // Pages are told only when what they show changed - once: announcing a
    // start tells them already.
    const changed = !account || shownSignature(account) !== before
    const announced = account ? await require('./jellyfinLive').announceStarts(account.prisma, conn.accountId, account.users) : 0
    if (changed && !announced) require('./liveEvents').emitLive(conn.accountId, 'nowplaying')
  } catch (e) {
    // The minute pass reads it anyway.
    console.warn('[JellyfinSocket] Could not read what is playing:', e?.message)
  } finally {
    conn.reading = false
    if (conn.again && !conn.stopped) {
      conn.again = false
      refresh(conn)
    }
  }
}

/**
 * Open a socket for each of this account's people on a server that pushes
 * its sessions list, and close those no longer signed in there.
 * `providerFor(user)` builds their provider (a fresh one each time it is
 * asked, so newly tracked profiles count). `partial`: a pass for one person
 * only - nobody else's socket is closed.
 */
function ensure(prisma, accountId, users, providerFor, { partial = false } = {}) {
  if (!enabled()) return
  const now = Date.now()
  if (!partial) accounts.set(accountId, { prisma, users })
  const wanted = new Set()
  for (const user of users) {
    if (user.providerType !== 'jellyfin' || !user.jellyfinServerUrl || !user.jellyfinToken || !user.jellyfinUserId) continue
    // AIOStreams holds the socket but never pushes the list.
    if (user.jellyfinServerKind === 'aiostreams') continue
    wanted.add(user.id)
    const key = signInKey(user)
    const have = sockets.get(user.id)
    if (have && have.key === key) {
      Object.assign(have, { user, providerFor, accountId, seenAt: now })
      if (have.ws?.readyState === 1 && now - (have.declaredAt || 0) > DECLARE_EVERY_MS) declare(have)
      continue
    }
    if (have) stop(have)
    if (sockets.size >= MAX_SOCKETS) continue
    const conn = { userId: user.id, accountId, key, user, providerFor, seenAt: now, ws: null, failures: 0, lastSig: null, keepAlive: null, settle: null, retry: null, reading: false, again: false, stopped: false }
    sockets.set(user.id, conn)
    connect(conn)
  }
  for (const conn of [...sockets.values()]) {
    const gone = !partial && conn.accountId === accountId && !wanted.has(conn.userId)
    // An account whose passes stopped (deleted) has nobody asking any more.
    if (gone || now - conn.seenAt > UNSEEN_MS) stop(conn)
  }
}

/** Close every socket - at shutdown. */
function closeAll() {
  for (const conn of [...sockets.values()]) stop(conn)
  accounts.clear()
}

/** For Metrics/health and tests: who has a socket, and whether it is open. */
function status() {
  return [...sockets.values()].map((c) => ({ userId: c.userId, open: !!c.ws && c.ws.readyState === 1, failures: c.failures, refreshedAt: c.refreshedAt || null }))
}

module.exports = { ensure, closeAll, status, playingSignature, PUSH_GAP_MS, SETTLE_MS }
