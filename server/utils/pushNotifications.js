/**
 * Web Push (the browser Push API) for SlickSync's PWA - lets new-episode
 * alerts arrive as native phone/desktop notifications even when SlickSync
 * isn't open.
 *
 * VAPID keys (the keypair browsers require to accept push from this server)
 * are generated once on first use and stored in data/vapid.json, which lives
 * on the same mounted volume as backups - so they persist across container
 * rebuilds with zero env/setup on the operator's part. If web-push isn't
 * installed (or generation fails), everything degrades to a no-op: push just
 * doesn't fire, and the bell/Discord alerts are unaffected.
 */

const fs = require('fs')
const path = require('path')

// Shares the same debug log file as activityMonitor.js/sessionTracker.js's
// heartbeat() - console.warn alone doesn't survive a container restart
// (docker logs aren't persisted to the mounted volume), which made a real
// push-delivery failure undiagnosable after the fact (confirmed real case,
// 2026-07-29: a notification's push delivery failed once, self-recovered
// minutes later, and by the time it was investigated the only surviving
// evidence was inferring it indirectly from PushSubscription.lastSeenAt
// timestamps - there was no direct record of the failure itself).
function heartbeat(event, data = {}) {
  try {
    require('./debugLogFile').appendCapped('/app/data/activity-monitor-debug.log', `[${new Date().toISOString()}] ${event} ${JSON.stringify(data)}\n`)
  } catch {}
}

const VAPID_FILE = path.join(process.cwd(), 'data', 'vapid.json')
// Apple's web.push.apple.com validates the VAPID JWT's `sub` claim more
// strictly than Chrome/Firefox's push services do, and rejects a `.local`
// subject outright (403 BadJwtToken) — `.local` is a reserved,
// non-registrable TLD (RFC 6762), and Apple's validator apparently checks
// for a plausible domain shape rather than just "looks like an email."
// Confirmed live: iOS/Safari PWA subscriptions failed 100% of the time with
// the old default and succeeded immediately once switched to a real-shaped
// domain, while Firefox/Chrome never had a problem either way. example.com
// is IANA-reserved for documentation (RFC 2606), so it's a safe placeholder
// that still satisfies Apple's stricter check.
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@example.com'

let webpush = null
try {
  webpush = require('web-push')
} catch {
  // web-push not installed - push disabled, handled gracefully everywhere below.
}

let cachedKeys = null

function getVapidKeys() {
  if (!webpush) return null
  if (cachedKeys) return cachedKeys
  try {
    if (fs.existsSync(VAPID_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'))
      if (parsed?.publicKey && parsed?.privateKey) {
        cachedKeys = parsed
        return cachedKeys
      }
    }
  } catch {}
  // Generate + persist a fresh pair.
  try {
    const keys = webpush.generateVAPIDKeys()
    try {
      fs.mkdirSync(path.dirname(VAPID_FILE), { recursive: true })
      fs.writeFileSync(VAPID_FILE, JSON.stringify(keys), 'utf8')
    } catch (e) {
      console.warn('[Push] Could not persist VAPID keys:', e?.message)
    }
    cachedKeys = keys
    return cachedKeys
  } catch (e) {
    console.warn('[Push] Failed to generate VAPID keys:', e?.message)
    return null
  }
}

function isPushEnabled() {
  return !!(webpush && getVapidKeys())
}

/** The public key the browser needs to subscribe. Null when push is disabled. */
function getPublicKey() {
  const keys = getVapidKeys()
  return keys?.publicKey || null
}

function configureWebPush() {
  const keys = getVapidKeys()
  if (!webpush || !keys) return false
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey)
    return true
  } catch {
    return false
  }
}

// The push services browsers hand out endpoints for: Chrome/Android (FCM),
// Firefox, Safari/iOS and Edge (WNS). A subscription pointing anywhere else is
// not a browser's, and sending to it would make this server call that address.
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com']

function isAllowedPushEndpoint(endpoint) {
  let url
  try { url = new URL(String(endpoint)) } catch { return false }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const host = url.hostname.toLowerCase()
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length)
}

// What a person is told about one device that did not get a push.
const GONE_REASON = 'No answer. It may be switched off, or SlickSync was removed from its Home Screen.'
function failureReason(status) {
  if (status === 401 || status === 403) return 'The push service turned SlickSync away. Turn notifications off and on again on that device.'
  if (status === 413) return 'The message was too large for the push service.'
  if (status === 429) return 'The push service is limiting messages right now. Try again in a minute.'
  return 'The push service did not answer. Try again in a minute.'
}

/**
 * Sends one payload to a set of stored subscriptions (rows of `table`, a
 * pushSubscription / personPushSubscription model), pruning any the push
 * service reports as gone (404/410) or that point at something other than a
 * push service. Best-effort: a failure to one endpoint never throws out of
 * here. Returns one { id, label, userAgent, ok, removed, reason } per device,
 * in the order given.
 */
async function deliverToSubscriptions(prisma, table, subs, payload, log) {
  const body = JSON.stringify(payload)
  const results = []
  for (const sub of subs) {
    const result = { id: sub.id, label: sub.label || null, userAgent: sub.userAgent || null, ok: false, removed: false, reason: null }
    results.push(result)
    // A row saved before the endpoint check: not a push service, so it is
    // dropped rather than sent to.
    if (!isAllowedPushEndpoint(sub.endpoint)) {
      try { await prisma[table].delete({ where: { id: sub.id } }); result.removed = true } catch {}
      result.reason = GONE_REASON
      continue
    }
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }
    try {
      await webpush.sendNotification(subscription, body, { timeout: 15000 })
      result.ok = true
      // Best-effort - a device's Settings > Devices "last active" reading
      // shouldn't be able to fail the actual push send.
      prisma[table].update({ where: { id: sub.id }, data: { lastSeenAt: new Date() } }).catch(() => {})
    } catch (err) {
      const status = err?.statusCode
      if (status === 404 || status === 410) {
        try { await prisma[table].delete({ where: { id: sub.id } }); result.removed = true } catch {}
        result.reason = GONE_REASON
      } else {
        // Anything else (e.g. the BadJwtToken failure that motivated this
        // log line - see VAPID_SUBJECT's comment above) used to disappear
        // silently. A subscription isn't gone here, so it's not pruned; log
        // it so a systemic failure (wrong subject, revoked VAPID keys, etc.)
        // is actually visible instead of just "push never seems to arrive."
        result.reason = failureReason(status)
        console.warn(`[Push] Send failed for subscription ${sub.id} (${new URL(sub.endpoint).host}): status=${status} ${err?.body || err?.message || ''}`)
        log?.('push:send_failed', { subscriptionId: sub.id, status, message: err?.body || err?.message, title: payload?.title })
      }
    }
  }
  return results
}

const countsOf = (results) => ({ sent: results.filter((r) => r.ok).length, pruned: results.filter((r) => r.removed).length })

/**
 * Sends one payload to every stored subscription for an account, pruning any
 * that the push service reports as gone (404/410). Best-effort: a failure to
 * one endpoint never throws out of here. With `{ detailed: true }` it returns
 * `{ available, results }` (one entry per device) instead of the counts.
 */
async function sendPushToAccount(prisma, accountId, payload, { detailed = false } = {}) {
  if (!configureWebPush()) {
    heartbeat('push:transport_unavailable', { accountId, title: payload?.title })
    return detailed ? { available: false, results: [] } : { sent: 0, pruned: 0 }
  }
  let subs = []
  try {
    subs = await prisma.pushSubscription.findMany({ where: { accountId }, orderBy: { createdAt: 'desc' } })
  } catch {
    return detailed ? { available: true, results: [] } : { sent: 0, pruned: 0 } // table may not exist yet on an older DB
  }
  const results = await deliverToSubscriptions(prisma, 'pushSubscription', subs, payload, heartbeat)
  const counts = countsOf(results)
  heartbeat('push:dispatch_done', { accountId, title: payload?.title, ...counts, totalSubs: subs.length })
  return detailed ? { available: true, results } : counts
}

// Switches whose notifications go into the digest when digest mode is on.
// Not listed: someone starts watching (notifyOnActivity) and invites / access
// requests (notifyOnInvite) stay instant; sync, addon health, vault, episodes,
// connections, monthly recap and automation queue at their own call sites.
const DIGEST_CATEGORY_BY_TOGGLE = {
  notifyOnNewDevice: 'device',
  notifyOnBackup: 'backup',
  notifyOnProxyHealth: 'proxy',
  notifyOnUpdateAvailable: 'update',
  notifyOnRecoveryKitStale: 'recovery_kit',
}

/**
 * Toggle-aware push: sends `payload` to an account's devices only when that
 * account has the matching notification type enabled (the same
 * `notifyOnActivity` / `notifyOnSync` / `notifyOnInvite` / `notifyOnVault`
 * flags that gate the Discord notifications). Self-gating and fully
 * best-effort so notification call sites can fire it with a single line
 * without caring whether push is configured, the toggle is on, or the account
 * has any subscribed devices. Deliberately independent of whether a Discord
 * webhook is set, so phone notifications work even without Discord.
 */
async function notifyPushForType(prisma, accountId, typeKey, payload) {
  try {
    if (!accountId) return
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    if (!cfg || typeof cfg !== 'object' || cfg[typeKey] !== true) return

    // Digest mode batches these kinds into the one summary instead (switch
    // already checked above). Returns 'digest' so a caller that also posts to
    // Discord can skip it - the digest posts there too.
    const digestCategory = DIGEST_CATEGORY_BY_TOGGLE[typeKey]
    if (digestCategory && cfg.notifyDigestEnabled === true) {
      const { queueDigestEntry } = require('./notificationDigest')
      const head = String(payload?.title || '').replace(/^[^\p{L}\p{N}]+/u, '')
      await queueDigestEntry(prisma, accountId, digestCategory, payload?.body ? `${head} — ${payload.body}` : head)
      return 'digest'
    }

    // Persist an in-app bell notification FIRST - the bell is a primary
    // channel (alongside push), so it must record the event whether or not
    // web-push transport (VAPID keys) is even configured. Previously this
    // function returned early when push was disabled, which is exactly why a
    // notification could reach Discord/push but never the bell.
    try {
      const { persistBellNotification } = require('./notificationStore')
      await persistBellNotification(prisma, accountId, typeKey, payload)
    } catch (e) {
      // Bell write is best-effort; don't block the push transport below.
      console.warn('[Push] bell persist failed:', e?.message)
      heartbeat('push:bell_persist_failed', { accountId, typeKey, message: e?.message })
    }

    // Web-push transport is secondary and only fires when VAPID is set up.
    if (isPushEnabled()) {
      await sendPushToAccount(prisma, accountId, payload)
    }
  } catch {
    // Never let a failure here disturb the Discord path it rides alongside.
  }
}

/**
 * Sends one payload to a person's own devices - the ones they turned
 * notifications on for from their SlickSync page (PersonPushSubscription),
 * never the admin's. Nothing happens for someone who turned none on. Prunes
 * gone endpoints like sendPushToAccount; never throws. `{ detailed: true }`
 * returns `{ available, results }` like sendPushToAccount.
 */
async function sendPushToPerson(prisma, accountId, userId, payload, { detailed = false } = {}) {
  const none = (available) => (detailed ? { available, results: [] } : { sent: 0, pruned: 0 })
  if (!userId) return none(true)
  if (!configureWebPush()) return none(false)
  let subs = []
  try {
    subs = await prisma.personPushSubscription.findMany({ where: { accountId: accountId || 'default', userId }, orderBy: { createdAt: 'desc' } })
  } catch {
    return none(true)
  }
  const results = await deliverToSubscriptions(prisma, 'personPushSubscription', subs, payload)
  const counts = countsOf(results)
  heartbeat('push:person_dispatch_done', { accountId, title: payload?.title, ...counts, totalSubs: subs.length })
  return detailed ? { available: true, results } : counts
}

/**
 * Sends one payload to one subscription ({ endpoint, keys: { p256dh, auth } })
 * that isn't an account's (the Superadmin panel's own). Returns 'sent', 'gone'
 * (the push service says it no longer exists, or it isn't a push service at
 * all - drop it) or 'failed'. Never throws.
 */
async function sendPushToSubscription(subscription, payload) {
  if (!isAllowedPushEndpoint(subscription?.endpoint)) return 'gone'
  if (!configureWebPush()) return 'failed'
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload))
    return 'sent'
  } catch (err) {
    const status = err?.statusCode
    if (status === 404 || status === 410) return 'gone'
    console.warn(`[Push] Superadmin send failed (${new URL(subscription.endpoint).host}): status=${status} ${err?.body || err?.message || ''}`)
    return 'failed'
  }
}

// Test pushes: one per key (an account, or a person) every 10 seconds. Kept in
// memory and pruned as it is read, so there is no timer to clean up.
const TEST_PUSH_GAP_MS = 10000
const TEST_PUSH_TEXT = { title: 'Test from SlickSync', body: 'If you can read this, notifications work on this device.' }
const lastTest = new Map()
/** Seconds to wait before this key may send another test, or 0 when it may now (and the clock starts). */
function claimTestPush(key, now = Date.now()) {
  for (const [k, at] of lastTest) if (now - at >= TEST_PUSH_GAP_MS) lastTest.delete(k)
  const at = lastTest.get(key)
  if (at !== undefined && now - at < TEST_PUSH_GAP_MS) return Math.ceil((TEST_PUSH_GAP_MS - (now - at)) / 1000)
  lastTest.set(key, now)
  return 0
}

module.exports = { claimTestPush, TEST_PUSH_TEXT, isPushEnabled, getPublicKey, sendPushToAccount, notifyPushForType, sendPushToPerson, isAllowedPushEndpoint, sendPushToSubscription }
