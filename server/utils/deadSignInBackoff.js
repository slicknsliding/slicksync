// A sign-in its app has rejected ("Reconnect needed") cannot read anything
// until someone signs in again, yet every pass of the activity monitor still
// asked, every few minutes, for days. Once it has been rejected for an hour,
// that person is asked hourly instead; the pass uses their cached library in
// between, the same as when a read fails. It goes back to every pass as soon
// as a read works (the error is cleared), and straight away when new sign-in
// details are saved: the wait is kept per set of details, so a reconnect is
// read on the very next pass. A connection problem that is not a rejection
// (a server down, a timeout) is never slowed down.

const crypto = require('crypto')

const HOUR_MS = 60 * 60 * 1000
const REJECTED = 'Reconnect needed: '

// person + sign-in details -> when it was last asked.
const lastAsked = new Map()

function detailsMark(user) {
  const parts = [user.providerType, user.stremioAuthKey, user.nuvioRefreshToken, user.jellyfinServerUrl, user.jellyfinToken].map((x) => String(x || ''))
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

/**
 * Should this pass skip asking the app for this person's library? True only
 * for a sign-in rejected over an hour ago that was already asked within the
 * last hour; otherwise it notes the ask and says go ahead.
 */
function shouldSkipLiveRead(user, now = Date.now()) {
  if (!user || user.__stremioProfileRowId) return false
  if (!String(user.providerConnectionError || '').startsWith(REJECTED)) return false
  const since = user.providerConnectionErrorAt ? new Date(user.providerConnectionErrorAt).getTime() : NaN
  if (!Number.isFinite(since) || now - since < HOUR_MS) return false
  const key = `${user.id}:${detailsMark(user)}`
  const last = lastAsked.get(key)
  if (last !== undefined && now - last < HOUR_MS) return true
  lastAsked.set(key, now)
  if (lastAsked.size > 2000) {
    for (const [k, at] of lastAsked) if (now - at > 2 * HOUR_MS) lastAsked.delete(k)
  }
  return false
}

module.exports = { shouldSkipLiveRead, HOUR_MS, forgetForTests: () => lastAsked.clear() }
