// What a household member sees on their own home page (the member portal):
// the state in words with its reason, the "access ends" line, and the
// "Check my setup" run behind the button there.
//
// Read from what is already recorded on the person - providerConnectionError
// from the activity monitor (the same record connectionAlerts and
// serverStatus read) and the last sync's own status - so the page makes no
// calls to the apps. Being idle never counts as a problem.
//
// States, in the order they win:
//   signin  their app rejected the sign-in ("Reconnect needed"), or the last
//           sync was refused for it - only they can fix it, by signing in again
//   server  their Jellyfin/AIOStreams server (or Stremio/Nuvio) isn't answering
//   sync    the last sync failed for another reason (its own text is kept)
//   ok      nothing wrong

const { ACCESS_WARN_DAYS } = require('./personMessages')

const DAY_MS = 86400000
const COOLDOWN_MS = 2 * 60 * 1000
const REJECTED = /^Reconnect needed:/i
const CONNECTION = /^Connection issue:/i
// A sync that failed because the app refused the sign-in says so in its own text.
const SIGNIN_TEXT = /refused the sign-in|\b(401|403)\b|unauthori[sz]ed|invalid (auth|session|token)|session (has )?expired|sign in again|reconnect needed/i

function looksLikeSignInProblem(message) {
  return SIGNIN_TEXT.test(String(message || ''))
}

function appOf(user) {
  return user.providerType === 'nuvio' ? 'nuvio' : user.providerType === 'jellyfin' ? 'jellyfin' : 'stremio'
}

function providerLabel(user) {
  if (user.providerType === 'nuvio') return 'Nuvio'
  if (user.providerType === 'jellyfin') {
    if (user.jellyfinServerKind === 'aiostreams') return 'AIOStreams'
    if (user.jellyfinServerKind === 'aiometadata') return 'AIOMetadata'
    return 'Jellyfin'
  }
  return 'Stremio'
}

function cleanError(message) {
  return String(message || '').replace(/^(Reconnect needed|Connection issue):\s*/i, '').trim().slice(0, 200)
}

/** The state in words, for the badge and the banner on the home page. */
function homeStatusOf(user) {
  const label = providerLabel(user)
  const app = appOf(user)
  const connection = String(user.providerConnectionError || '')
  const syncFailed = user.syncStatus === 'error' || user.syncStatus === 'failed'
  const syncText = cleanError(user.syncErrorMessage)

  if (REJECTED.test(connection) || (syncFailed && looksLikeSignInProblem(syncText))) {
    return { state: 'signin', badge: 'Sign-in needed', tone: 'error', app, reason: `Your ${label} sign-in stopped working, so your ${user.providerType === 'jellyfin' ? 'watching can’t be tracked' : 'addons can’t update'}.`, detail: cleanError(connection) || syncText || null, signInAgain: true }
  }
  if (CONNECTION.test(connection)) {
    const what = user.providerType === 'jellyfin' ? `Your ${label} server isn’t answering` : `${label} isn’t answering`
    return { state: 'server', badge: 'Can’t reach ' + (user.providerType === 'jellyfin' ? 'server' : label), tone: 'error', app, reason: `${what}, so your watching can’t be tracked until it’s back.`, detail: cleanError(connection) || null, signInAgain: false }
  }
  if (syncFailed) {
    return { state: 'sync', badge: 'Sync failed', tone: 'error', app, reason: `Your last sync failed${syncText ? `: ${syncText}` : '.'}`, detail: syncText || null, signInAgain: false }
  }
  return { state: 'ok', badge: 'All good', tone: 'success', app, reason: null, detail: null, signInAgain: false }
}

/**
 * The "Your access ends ..." line: from ACCESS_WARN_DAYS before the end date,
 * never stored. Counted in calendar days on the account's clock, the way the
 * warning (userExpiration.warnExpiringUsers) counts them, so the line is up
 * by the time the person's push about it arrives.
 */
function accessEndingOf(user, now = Date.now(), timeZone) {
  if (!user.expiresAt) return null
  const ends = new Date(user.expiresAt).getTime()
  if (!Number.isFinite(ends) || ends <= now) return null
  const { getAccountDayKey, DEFAULT_TIMEZONE } = require('./dateUtils')
  const dayNo = (ms) => Date.parse(`${getAccountDayKey(new Date(ms), timeZone || DEFAULT_TIMEZONE)}T00:00:00Z`) / DAY_MS
  const daysLeft = Math.max(1, Math.round(dayNo(ends) - dayNo(now)))
  if (daysLeft > ACCESS_WARN_DAYS) return null
  return { endsAt: new Date(ends).toISOString(), daysLeft }
}

// ---- Check my setup ----

// person -> { at, result } of the last run, and the one running now.
const lastRun = new Map()
const running = new Map()

function forgetForTests() { lastRun.clear(); running.clear() }

function dayKey(now) { return new Date(now).toISOString().slice(0, 10) }

/**
 * Tell the admin once per person, cause and day: a bell row at once, plus a
 * push the way connectionAlerts sends its own (digest instead when on).
 */
async function tellAdmin(prisma, accountId, user, cause, body, now) {
  const dedupeKey = `member-check-${user.id}-${cause}-${dayKey(now)}`
  try {
    const { createNotification } = require('./notificationStore')
    const existing = await prisma.notification.findUnique({ where: { accountId_dedupeKey: { accountId, dedupeKey } }, select: { id: true } }).catch(() => null)
    const name = user.username || 'Someone'
    const title = cause === 'signin' ? `${name} needs to sign in again` : cause === 'server' ? `Can’t reach ${name}’s ${providerLabel(user)}` : `${name}’s sync is still failing`
    await createNotification(prisma, accountId, { type: 'sync', title, body, url: '/users', dedupeKey })
    if (existing) return true
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } }).catch(() => null)
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    if (cfg && cfg.notifyOnConnectionHealth === false) return true
    try {
      const { isDigestEnabled, queueDigestEntry } = require('./notificationDigest')
      if (await isDigestEnabled(prisma, accountId)) {
        await queueDigestEntry(prisma, accountId, 'connection', `${title} — ${body}`)
        return true
      }
    } catch {}
    try {
      const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')
      if (isPushEnabled()) await sendPushToAccount(prisma, accountId, { title, body, icon: '/android-chrome-192x192.png', url: '/users' })
    } catch {}
    return true
  } catch (e) {
    console.warn('[MemberSetup] admin alert failed:', e?.message)
    return false
  }
}

/**
 * Check one person's setup and run a sync, for the "Check my setup" button.
 * `deps` carries what talks to the outside, so a test passes its own:
 *   runSync()         the same sync Sync Now runs
 *   serverAnswers(u)  whether a Jellyfin-compatible server answers
 *   shouldSkip(user)  deadSignInBackoff's verdict on a rejected sign-in
 * Never throws for a problem it found: a problem is a result row.
 */
async function checkMySetup(prisma, user, deps, now = Date.now()) {
  const id = user.id
  const done = lastRun.get(id)
  if (done && now - done.at < COOLDOWN_MS) return { ...done.result, cooled: true }
  if (running.has(id)) return running.get(id)

  const job = (async () => {
    const accountId = user.accountId || 'default'
    const label = providerLabel(user)
    const isJellyfin = user.providerType === 'jellyfin'
    const rejected = REJECTED.test(String(user.providerConnectionError || ''))
    // A sign-in its app already rejected is not asked again while the backoff says wait.
    const skipped = rejected && deps.shouldSkip(user)

    let sync = null
    if (!skipped) {
      try { sync = await deps.runSync() } catch (e) { sync = { success: false, error: e?.message || 'Sync failed' } }
    }
    let serverUp = true
    if (isJellyfin && user.jellyfinServerUrl) serverUp = await deps.serverAnswers(user.jellyfinServerUrl).catch(() => false)

    const fresh = await prisma.user.findUnique({
      where: { id },
      select: { providerType: true, jellyfinServerKind: true, providerConnectionError: true, providerConnectionErrorAt: true, syncStatus: true, syncErrorMessage: true, lastSyncedAt: true },
    }).catch(() => null)
    const now2 = fresh ? { ...user, ...fresh } : user

    const syncError = sync && !sync.success ? cleanError(sync.error) : ''
    const signinBad = skipped || (rejected && !(sync && sync.success)) || (!!sync && !sync.success && looksLikeSignInProblem(syncError))
    const results = []

    results.push(signinBad
      ? { key: 'signin', label: `${label} sign-in`, ok: false, detail: `${label} refused it. Sign in again to fix it.`, action: 'signin' }
      : { key: 'signin', label: `${label} sign-in`, ok: true, detail: 'Working' })

    if (!isJellyfin) {
      if (signinBad) results.push({ key: 'addons', label: 'Your addons', ok: false, detail: 'Can’t be updated until you sign in again.' })
      else if (sync && sync.success) {
        const n = Number(sync.total) || 0
        results.push({ key: 'addons', label: 'Your addons', ok: true, detail: n === 0 ? 'None assigned to you yet' : `${n} addon${n === 1 ? '' : 's'} in place` })
      } else results.push({ key: 'addons', label: 'Your addons', ok: false, detail: syncError || 'Couldn’t be checked' })
    }

    results.push(isJellyfin
      ? { key: 'server', label: `Your ${label} server`, ok: serverUp, detail: serverUp ? 'Up and answering' : 'Isn’t answering right now.' }
      : { key: 'server', label: 'SlickSync', ok: true, detail: 'Up and answering' })

    if (!isJellyfin) {
      if (signinBad) results.push({ key: 'sync', label: 'Last sync', ok: false, detail: 'Not tried until you sign in again.' })
      else if (sync && sync.success) results.push({ key: 'sync', label: 'Last sync', ok: true, detail: 'Tried again just now' })
      else results.push({ key: 'sync', label: 'Last sync', ok: false, detail: syncError ? `Still failing: ${syncError}` : 'Still failing' })
    }

    // What SlickSync cannot fix goes to the admin at once.
    let adminTold = false
    const name = user.username || 'Someone'
    if (signinBad) adminTold = await tellAdmin(prisma, accountId, user, 'signin', `${name}’s ${label} sign-in stopped working, so their addons and watching aren’t updating. They can sign in again on their own SlickSync page, or you can reconnect them from Users.`, now)
    else if (!serverUp) adminTold = await tellAdmin(prisma, accountId, user, 'server', `${name} checked their setup and their ${label} server isn’t answering. Their watching isn’t being tracked until it’s back.`, now)
    else if (!isJellyfin && sync && !sync.success) adminTold = await tellAdmin(prisma, accountId, user, 'sync', `${name} checked their setup and their sync is still failing${syncError ? ` (${syncError})` : ''}.`, now)

    const result = {
      checkedAt: new Date(now).toISOString(),
      ok: results.every((r) => r.ok),
      results,
      adminTold,
      cooled: false,
      status: homeStatusOf(signinBad ? { ...now2, providerConnectionError: now2.providerConnectionError || 'Reconnect needed: sign-in refused' } : now2),
    }
    lastRun.set(id, { at: now, result })
    if (lastRun.size > 2000) { for (const [k, v] of lastRun) if (now - v.at > COOLDOWN_MS) lastRun.delete(k) }
    return result
  })()
  running.set(id, job)
  try { return await job } finally { running.delete(id) }
}

module.exports = { homeStatusOf, accessEndingOf, checkMySetup, looksLikeSignInProblem, COOLDOWN_MS, ACCESS_WARN_DAYS, forgetForTests }
