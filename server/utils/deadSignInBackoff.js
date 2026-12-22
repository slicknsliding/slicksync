// A sign-in its app has rejected ("Reconnect needed") cannot read anything
// until someone signs in again, yet every pass of the activity monitor still
// asked, every few minutes, for days. Once it has been rejected for an hour,
// that person is asked hourly instead; the pass uses their cached library in
// between, the same as when a read fails. It goes back to every pass as soon
// as a read works (the error is cleared), and straight away when new sign-in
// details are saved: the wait is kept per set of details, so a reconnect is
// read on the very next pass. A connection problem that is not a rejection
// (a server down, a timeout) is never slowed down.
//
// A merged person's other sign-ins have no row of their own to hold
// "Reconnect needed", so the reads say what they saw (noteRejected,
// noteNotRejected) and when one was first rejected is kept here. They then
// follow the same rule, not every pass for as long as they stay rejected.

const crypto = require('crypto')

const HOUR_MS = 60 * 60 * 1000
const REJECTED = 'Reconnect needed: '

// person + sign-in details -> when it was last asked.
const lastAsked = new Map()
// person + sign-in details -> { since: first rejected, seen: last rejected }.
const rejected = new Map()

function detailsMark(user) {
  const parts = [user.providerType, user.stremioAuthKey, user.nuvioRefreshToken, user.jellyfinServerUrl, user.jellyfinToken].map((x) => String(x || ''))
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

const keyOf = (user) => `${user.id}:${detailsMark(user)}`

/** A read of this sign-in was rejected just now. */
function noteRejected(user, now = Date.now()) {
  if (!user || user.__stremioProfileRowId) return
  const key = keyOf(user)
  const held = rejected.get(key)
  rejected.set(key, { since: held ? held.since : now, seen: now })
  if (rejected.size > 2000) {
    for (const [k, r] of rejected) if (now - r.seen > 3 * HOUR_MS) rejected.delete(k)
  }
}

/** A read of this sign-in worked, or failed for a reason that is not a rejection. */
function noteNotRejected(user) {
  if (user && rejected.size) rejected.delete(keyOf(user))
}

/**
 * Should this pass skip asking the app for this person's library? True only
 * for a sign-in rejected over an hour ago that was already asked within the
 * last hour; otherwise it notes the ask and says go ahead.
 */
function shouldSkipLiveRead(user, now = Date.now()) {
  if (!user || user.__stremioProfileRowId) return false
  const saved = String(user.providerConnectionError || '').startsWith(REJECTED)
  if (!saved && !rejected.size) return false
  const key = keyOf(user)
  // Since when: its own row says, or, for a sign-in with no row, the reads did.
  let since = saved && user.providerConnectionErrorAt ? new Date(user.providerConnectionErrorAt).getTime() : NaN
  if (!Number.isFinite(since)) since = rejected.get(key)?.since ?? NaN
  if (!Number.isFinite(since) || now - since < HOUR_MS) return false
  const last = lastAsked.get(key)
  if (last !== undefined && now - last < HOUR_MS) return true
  lastAsked.set(key, now)
  if (lastAsked.size > 2000) {
    for (const [k, at] of lastAsked) if (now - at > 2 * HOUR_MS) lastAsked.delete(k)
  }
  return false
}

module.exports = { shouldSkipLiveRead, noteRejected, noteNotRejected, HOUR_MS, forgetForTests: () => { lastAsked.clear(); rejected.clear() } }
