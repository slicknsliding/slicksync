// Periodically runs active-checks on vault entries and notifies (bell, push and Discord) when:
//   - an entry is within its notifyDaysBefore window of expiresAt (throttled to once/day)
//     (not for notes, entries paid once or free, or entries set to renew themselves -
//     those get their date moved forward instead)
//   - an automated check flips from ok -> error (throttled to once/day per entry)

const { runCheck, effectiveTestType, storableExpiry } = require('./vaultCheckers')
const { nextRenewal } = require('./vaultRenewal')
const { postDiscord } = require('./notify')
const { updateAccountSyncKey } = require('./accountSyncKey')
const { getAccountDateString, resolveAccountTimezone } = require('./dateUtils')
const { notifyPushForType } = require('./pushNotifications')
const { isFailing } = require('./vaultFailover')

let vaultTimer = null
const DEFAULT_INTERVAL_HOURS = 6
const isDebugMode = process.env.DEBUG === 'true' || process.env.DEBUG === '1'

// Vault alerts now ride on the account's single Discord webhook (the one in
// the Settings > Notifications card), gated by its own `notifyOnVault`
// toggle - the same shape as notifyOnActivity/notifyOnSync/notifyOnInvite.
// This replaced a separate Vault-only notification config (vaultNtfyUrl /
// vaultDiscordWebhookUrl / vaultCheckIntervalHours / vaultNotifyEnabled) so
// there's one place to set up notifications, not two.
//
// On top of that master toggle, `vaultAlerts` ({ push?: false, bell?: false,
// discord?: false } - only what differs from the default is stored) lets each
// channel be switched off for Vault alerts alone. Unset means on: that is what
// happened before the switches existed, so nobody's alerts change silently.
function vaultChannels(cfg) {
  const v = cfg && typeof cfg.vaultAlerts === 'object' && cfg.vaultAlerts ? cfg.vaultAlerts : {}
  return { push: v.push !== false, bell: v.bell !== false, discord: v.discord !== false }
}

function getNotifyConfig(cfg) {
  const channels = vaultChannels(cfg)
  return {
    enabled: cfg?.notifyOnVault === true,
    // A webhook that Vault alerts are switched off for is the same as none.
    discordWebhookUrl: channels.discord ? (cfg?.webhookUrl || null) : null,
    channels,
  }
}

// Bell and phone push, each only if Vault alerts are switched on for it.
// Both on is exactly the old path (notifyPushForType does the bell row and the
// push in one go and checks the master toggle itself).
async function deliverVaultAlert(prisma, accountId, channels, payload) {
  if (channels.push && channels.bell) return notifyPushForType(prisma, accountId, 'notifyOnVault', payload)
  const push = require('./pushNotifications')
  const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } }).catch(() => null)
  let cfg = account?.sync
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
  if (!cfg || typeof cfg !== 'object' || cfg.notifyOnVault !== true) return
  if (channels.bell) {
    try { await require('./notificationStore').persistBellNotification(prisma, accountId, 'notifyOnVault', payload) } catch (e) { console.warn('[VaultMonitor] bell write failed:', e?.message) }
  }
  if (channels.push && push.isPushEnabled()) {
    try { await push.sendPushToAccount(prisma, accountId, payload) } catch { /* push is best-effort */ }
  }
}

// Discord needs an absolute URL to render a clickable link; the push payload's
// `url` is just consumed by the service worker so a relative path is fine
// there. PUBLIC_APP_URL is optional - without it we still send the alert,
// just without the "Fix now" line, rather than posting a broken link.
function getFixNowUrl(entryId) {
  const base = (process.env.PUBLIC_APP_URL || '').trim().replace(/\/$/, '')
  if (!base) return null
  return `${base}/vault?edit=${entryId}`
}

async function notify({ discordWebhookUrl, channels = { push: true, bell: true } }, { title, message, entryId, actionLabel = 'Fix now' }, ctx) {
  const { isDigestEnabled, queueDigestEntry } = require('./notificationDigest')
  const digestOn = ctx?.prisma && ctx?.accountId && await isDigestEnabled(ctx.prisma, ctx.accountId)

  if (digestOn) {
    // Queued regardless of whether Discord is even configured - the digest
    // poller decides which channels (push, Discord, or both) to deliver
    // through. Push + bell are the primary channels; Discord is secondary.
    await queueDigestEntry(ctx.prisma, ctx.accountId, 'vault', `${title}: ${message}`)
    return
  }

  if (discordWebhookUrl) {
    const fixNowUrl = entryId ? getFixNowUrl(entryId) : null
    const text = fixNowUrl ? `**${title}**\n${message}\n\n${actionLabel}: ${fixNowUrl}` : `**${title}**\n${message}`
    await postDiscord(discordWebhookUrl, text)
  }
  // Mirror to phone push (self-gates on notifyOnVault). Independent of Discord,
  // so vault alerts reach an installed PWA even with no webhook configured.
  if (ctx?.prisma && ctx?.accountId && (channels.push || channels.bell)) {
    await deliverVaultAlert(ctx.prisma, ctx.accountId, channels, {
      title,
      body: message,
      icon: '/android-chrome-192x192.png',
      // Deliberately the plain list page, not `?edit=${entryId}` - that
      // deep-links straight into the edit modal with no transition, which
      // read as a confusing surprise popup rather than a helpful shortcut
      // (confirmed real feedback). Landing on the list still gets you to
      // the right place; the entry itself is easy to spot since it's the
      // one showing the failure.
      url: '/vault',
    })
  }
}

/**
 * One Vault notice outside the checks (a recovery kit was saved): to the same
 * places as every Vault alert, only while Vault notifications are on.
 */
async function sendVaultNotice(prisma, accountId, { title, message }) {
  const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
  let cfg = account?.sync
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = null } }
  const notifyCfg = getNotifyConfig(cfg)
  if (!notifyCfg.enabled) return
  await notify(notifyCfg, { title, message }, { prisma, accountId })
}

// Per-entry alert bookkeeping lives in the account settings (`vaultAlertState`,
// keyed by entry id) rather than on VaultEntry, so no schema change is needed
// and the two alert kinds can't suppress each other:
//   checkFailedDay - account-local day the check-failure alert last went out
//   expiryWarnDay  - account-local day the pre-expiry warning last went out
//   expiredFor     - the expiresAt value an "expired" alert was already sent
//                    for (sent once; a new expiry date makes it eligible again)
// Days are compared as whole strings (never sliced - the format differs by
// runtime).
function readAlertState(cfg, entryId) {
  const all = cfg && typeof cfg.vaultAlertState === 'object' && cfg.vaultAlertState ? cfg.vaultAlertState : {}
  return all[entryId] || {}
}

async function patchAlertState(prisma, accountId, entryId, patch) {
  try {
    await updateAccountSyncKey(prisma, accountId, 'vaultAlertState', (cur) => {
      const all = cur && typeof cur === 'object' ? { ...cur } : {}
      all[entryId] = { ...(all[entryId] || {}), ...patch }
      return all
    })
  } catch (e) { console.warn('[VaultMonitor] could not save alert state:', e?.message) }
}

async function accountDay(prisma, accountId) {
  const tz = await resolveAccountTimezone(prisma, accountId)
  return getAccountDateString(new Date(), tz)
}

// The ok -> error edge: notification (throttled once a day) plus the
// automation events. Shared by the scheduled monitor and the Test button -
// the Test route overwrites lastCheckStatus, so without calling this too the
// monitor would never see the edge and a failure found by a manual Test would
// never alert. Callers decide the edge (previous status ok, now not ok).
async function raiseCheckFailed({ prisma, accountId, cfg, entry, result }) {
  const notifyCfg = getNotifyConfig(cfg)
  const today = await accountDay(prisma, accountId)
  if (notifyCfg.enabled && readAlertState(cfg, entry.id).checkFailedDay !== today) {
    await notify(notifyCfg, {
      title: `⚠️ ${entry.name} check failed`,
      message: `${entry.provider || entry.category}: ${result.message || 'Check failed'}`,
      tags: ['warning'],
      entryId: entry.id,
    }, { prisma, accountId })
    await patchAlertState(prisma, accountId, entry.id, { checkFailedDay: today })
  }

  // Automation rules fire on the raw ok -> error edge, deliberately NOT gated
  // on the notify toggle: a rule whose action is "move these users to the free
  // group" must still run on an instance with no Discord webhook configured.
  try {
    const { emitAutomationEvent } = require('./automation/engine')
    // Resolve the backup once, so both events agree on whether a usable spare
    // actually exists - "has a backup" must mean a real, active, working
    // entry, not merely a non-null id pointing at something deleted or broken.
    let backup = null
    if (entry.backupEntryId) {
      backup = await prisma.vaultEntry.findFirst({
        where: { id: entry.backupEntryId, accountId, isActive: true },
      }).catch(() => null)
      if (backup && ['failed', 'error', 'expired'].includes(String(backup.lastCheckStatus || '').toLowerCase())) {
        backup = null
      }
    }

    await emitAutomationEvent(prisma, accountId, 'vault.check_failed', {
      entryName: entry.name,
      entryId: entry.id,
      category: entry.category,
      message: result.message || 'Check failed',
      hasBackup: !!backup,
      backupName: backup ? backup.name : '',
    })

    if (backup) {
      await emitAutomationEvent(prisma, accountId, 'vault.failover_activated', {
        entryName: entry.name,
        entryId: entry.id,
        category: entry.category,
        backupName: backup.name,
        backupId: backup.id,
        message: result.message || 'Check failed',
      })
    }
  } catch { /* emit never throws; guarding the require itself */ }
}

// One entry's automated check, with everything a pass does about the answer:
// store it, swap a recovered original key back in, raise the failure alert.
// Shared by the scheduled pass and the quick recheck below, so both do the
// same thing. Returns { outcome, expiresAt }; outcome is 'ok', 'fail',
// 'transient' (busy provider - no answer), 'unknown' (no verdict) or 'error'
// (could not run at all).
async function checkEntryNow({ prisma, decrypt, accountId, cfg, entry, testType }) {
  const mockReq = { appAccountId: accountId }
  const account = { id: accountId }
  let outcome = 'error'
  let expiry = null
  try {
    const secret = decrypt(entry.encryptedSecret, mockReq)
    const config = entry.testConfig ? JSON.parse(entry.testConfig) : {}
    config.identifier = entry.provider || config.identifier
    const result = await runCheck(testType, secret, config)

    // Turned away for being busy (a rate limit, an outage): that says
    // nothing about the credential, so the last real answer stands and
    // nothing is raised. The next run checks again.
    if (result.transient) {
      outcome = 'transient'
    } else {
              const wasOk = entry.lastCheckStatus === 'ok'
              const nowOk = result.ok === true

              const updateData = {
                lastCheckedAt: new Date(),
                lastCheckStatus: result.ok === null ? 'unknown' : (nowOk ? 'ok' : 'error'),
                lastCheckMessage: result.message || null,
              }
              // Not for an entry paid once or free: it has no end date.
              const foundExpiry = storableExpiry(entry, result)
              if (foundExpiry) {
                updateData.expiresAt = foundExpiry
                expiry = foundExpiry
              }
              await prisma.vaultEntry.update({ where: { id: entry.id }, data: updateData })

              // Promotion round trip: this entry is the BACKUP half of an
              // automatic promotion (it holds the demoted original secret),
              // and it just passed - swap the secrets back, clear the stamp,
              // rewrite addons carrying the interim key, and say so.
              try {
                const promos = (cfg && cfg.vaultPromotions) || {}
                const primaryId = Object.keys(promos).find((pid) => promos[pid]?.backupId === entry.id)
                if (nowOk && primaryId) {
                  const primaryEntry = await prisma.vaultEntry.findFirst({ where: { id: primaryId, accountId: accountId } })
                  if (primaryEntry) {
                    let interimPlain = null
                    let recoveredPlain = null
                    try { interimPlain = decrypt(primaryEntry.encryptedSecret, mockReq) } catch {}
                    try { recoveredPlain = decrypt(entry.encryptedSecret, mockReq) } catch {}
                    await prisma.$transaction([
                      prisma.vaultEntry.update({ where: { id: primaryEntry.id }, data: { encryptedSecret: entry.encryptedSecret, lastCheckStatus: 'ok', lastCheckMessage: 'Original key recovered - restored as primary' } }),
                      prisma.vaultEntry.update({ where: { id: entry.id }, data: { encryptedSecret: primaryEntry.encryptedSecret, lastCheckStatus: 'unknown', lastCheckMessage: 'Back to being the backup' } }),
                    ])
                    for (const id of [primaryEntry.id, entry.id]) {
                      await require('./vaultAccess').recordVaultAccess(prisma, { accountId: accountId, entryId: id, action: 'swapped' })
                    }
                    // Fresh read: only the vaultPromotions key is ours to change.
                    await updateAccountSyncKey(prisma, accountId, 'vaultPromotions', (cur) => {
                      const next = { ...(cur || {}) }
                      delete next[primaryId]
                      return next
                    })
                    if (interimPlain && recoveredPlain && interimPlain !== recoveredPlain) {
                      try {
                        const { propagateSecretRotation } = require('./keyRotation')
                        const { encrypt: enc2, decrypt: dec2, getDecryptedManifestUrl } = require('./encryption')
                        const { manifestUrlHmac } = require('./hashing')
                        await propagateSecretRotation(prisma, mockReq, { encrypt: enc2, decrypt: dec2, getDecryptedManifestUrl, manifestUrlHmac }, {
                          accountId: accountId, oldSecret: interimPlain, newSecret: recoveredPlain,
                        })
                      } catch (e) { console.warn('[VaultMonitor] swap-back rotation failed:', e?.message) }
                    }
                    try {
                      const { createNotification } = require('./notificationStore')
                      await createNotification(prisma, accountId, {
                        type: 'vault',
                        title: `"${primaryEntry.name}" recovered - promoted back to primary`,
                        body: 'The original credential passed its check again, so the automatic promotion was reversed - it is the primary once more, and the spare went back to being the backup.',
                        dedupeKey: `vaultswapback-${primaryEntry.id}-${new Date().toDateString()}`,
                      })
                    } catch {}
                  }
                }
              } catch (e) { console.warn('[VaultMonitor] promotion round-trip failed:', e?.message) }

              // ok -> error edge: alert + automation events (see raiseCheckFailed).
              if (wasOk && !nowOk) {
                await raiseCheckFailed({ prisma, accountId: accountId, cfg, entry, result })
              }
      outcome = result.ok === null ? 'unknown' : (nowOk ? 'ok' : 'fail')
    }
  } catch (err) {
    console.error(`[VaultMonitor] Check failed for entry ${entry.id}:`, err.message)
  }
  return { outcome, expiresAt: expiry }
}

// ---- Quick recheck of a failing API key -----------------------------------
// A key found failing is checked again after 5 minutes, then 10, 20, 40, 80
// and every 2 hours, until it passes or 24 hours have gone by since the first
// failure; after that the normal schedule has it alone. A pass runs the same
// swap-back the scheduled pass does, so the original key takes over again
// quickly after a short outage instead of hours later.
//
// Only plain API keys qualify (see FAST_RECHECK_TYPES). Sign-ins (Stremio,
// Nuvio, Jellyfin, AIOStreams, IPTV logins) are rate limited and the app is
// hardened against hammering them, and debrid / usenet provider credentials
// may be counted against the account by the provider when they keep failing.
//
// One chain per entry or key; a restart drops them (the schedule takes over).
// Chains live here in memory, keyed by account, so accounts stay separate.
const FAST_RECHECK_TYPES = new Set([
  'tmdb_key', 'omdb_key', 'mdblist_key', 'rpdb_key', // metadata keys
  'openai_compatible', // AI service keys
  'newznab_caps', // usenet indexer API keys (not provider logins)
  'generic_http', // custom API-key check
])
const RECHECK_FIRST_GAP_MS = 5 * 60 * 1000
const RECHECK_MAX_GAP_MS = 2 * 60 * 60 * 1000
const RECHECK_WINDOW_MS = 24 * 60 * 60 * 1000

function recheckGapMs(step) {
  return Math.min(RECHECK_FIRST_GAP_MS * 2 ** step, RECHECK_MAX_GAP_MS)
}

const rechecks = new Map() // key -> { key, run, startedAt, step, timer, ...extra }

function recheckKey(accountId, kind, id) { return `${accountId}:${kind}:${id}` }

function cancelRecheck(key) {
  const chain = rechecks.get(key)
  if (!chain) return false
  if (chain.timer) clearTimeout(chain.timer)
  rechecks.delete(key)
  return true
}

function armRecheck(chain) {
  const gap = recheckGapMs(chain.step)
  if (Date.now() + gap - chain.startedAt > RECHECK_WINDOW_MS) { rechecks.delete(chain.key); return }
  // Fire-and-forget scheduling: nothing awaits this, so it may be unref'd.
  chain.timer = setTimeout(() => fireRecheck(chain), gap)
  if (chain.timer && typeof chain.timer.unref === 'function') chain.timer.unref()
}

async function fireRecheck(chain) {
  chain.timer = null
  let answer = 'transient'
  try { answer = await chain.run(chain) } catch (e) { console.warn('[VaultMonitor] recheck failed:', e?.message) }
  if (rechecks.get(chain.key) !== chain) return // cancelled while the check ran
  // 'fail' moves to the next gap; 'transient' (busy, no answer) keeps this one;
  // anything else ('pass', 'gone') ends the chain.
  if (answer === 'fail') chain.step += 1
  else if (answer !== 'transient') { rechecks.delete(chain.key); return }
  armRecheck(chain)
}

// run(chain) resolves 'pass' | 'fail' | 'transient' | 'gone'. Returns false
// when a chain for this key is already running.
function startRecheck(key, run, extra = {}) {
  if (rechecks.has(key)) return false
  const chain = { ...extra, key, run, startedAt: Date.now(), step: 0, timer: null }
  rechecks.set(key, chain)
  armRecheck(chain)
  return true
}

function entryFingerprint(entry) {
  return JSON.stringify([entry.encryptedSecret, entry.testType, entry.testConfig, entry.provider, entry.category, entry.isActive])
}

function isFastRecheckable(entry) {
  return !!entry && entry.category !== 'note' && FAST_RECHECK_TYPES.has(effectiveTestType(entry))
}

function readSyncConfig(account) {
  let cfg = account?.sync
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
  return cfg && typeof cfg === 'object' ? cfg : {}
}

function startVaultRecheck({ prisma, decrypt, accountId, entry }) {
  if (!isFastRecheckable(entry)) return false
  return startRecheck(recheckKey(accountId, 'vault', entry.id), (chain) => recheckVaultEntry({ prisma, decrypt, accountId, chain }), {
    entryId: entry.id, fingerprint: entryFingerprint(entry),
  })
}

// Drops the quick recheck of an entry (it was deleted, edited, or passed).
function cancelVaultRecheck(accountId, entryId) {
  let any = false
  for (const chain of [...rechecks.values()]) {
    if (chain.key.startsWith(`${accountId}:vault:`) && (chain.entryId === entryId || chain.key === recheckKey(accountId, 'vault', entryId))) {
      any = cancelRecheck(chain.key) || any
    }
  }
  return any
}

// One recheck of one entry. Gone (chain ends) when the entry was deleted,
// switched off, edited, or already reads fine again (someone pressed Test).
async function recheckVaultEntry({ prisma, decrypt, accountId, chain }) {
  let entry = await prisma.vaultEntry.findFirst({ where: { id: chain.entryId, accountId, isActive: true } })
  if (!entry) return 'gone'
  const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
  const cfg = readSyncConfig(account)
  if (entryFingerprint(entry) !== chain.fingerprint) {
    // An automatic promotion rewrote this entry: the failed original now sits
    // in the backup entry, and that is the one to watch for recovery.
    const promo = cfg.vaultPromotions && cfg.vaultPromotions[chain.entryId]
    const backup = promo && promo.backupId
      ? await prisma.vaultEntry.findFirst({ where: { id: promo.backupId, accountId, isActive: true } })
      : null
    if (!isFastRecheckable(backup)) return 'gone' // an edit: the schedule takes over
    entry = backup
    chain.entryId = backup.id
    chain.fingerprint = entryFingerprint(backup)
  } else if (!isFailing(entry)) {
    return 'gone'
  }
  const { outcome } = await checkEntryNow({ prisma, decrypt, accountId, cfg, entry, testType: effectiveTestType(entry) })
  if (outcome === 'ok') return 'pass'
  if (outcome === 'fail') return 'fail'
  return outcome === 'transient' || outcome === 'error' ? 'transient' : 'gone'
}
async function runVaultChecks({ prisma, decrypt, getAccountId }) {
  try {
    const accounts = await prisma.appAccount.findMany({ select: { id: true, sync: true } })

    for (const account of accounts) {
      let cfg = account.sync
      if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
      cfg = cfg || {}
      const notifyCfg = getNotifyConfig(cfg)
      // Toggle alone is enough — Discord is skipped downstream when there's no
      // webhook, but phone push can still fire.
      const hasNotifyChannel = notifyCfg.enabled

      const entries = await prisma.vaultEntry.findMany({
        where: { accountId: account.id, isActive: true },
      })

      for (const entry of entries) {
        const mockReq = { appAccountId: account.id }

        // A note is text to keep: nothing to check, nothing to expire.
        if (entry.category === 'note') continue

        // The end date as it stands during this pass - a check below may replace it.
        let expiresAt = entry.expiresAt
        const testType = effectiveTestType(entry)

        // 1) Run the automated check, if configured
        if (testType && testType !== 'manual') {
          const checked = await checkEntryNow({ prisma, decrypt, accountId: account.id, cfg, entry, testType })
          if (checked.expiresAt) expiresAt = checked.expiresAt
          // A key that just started failing gets a quick recheck; one that
          // passes ends any recheck still running for it.
          if (checked.outcome === 'ok') cancelVaultRecheck(account.id, entry.id)
          else if (checked.outcome === 'fail' && !isFailing(entry)) startVaultRecheck({ prisma, decrypt, accountId: account.id, entry })
        }

        // 2) Expiry warning, independent of the check above.
        // hasNotifyChannel is NOT part of this outer gate (it used to be) so
        // automation rules still fire on an instance with no notification
        // channel configured - the notify() call below keeps its own gate, and
        // alert state is only written when something actually happened, so
        // an instance with neither channels nor rules behaves exactly as before.
        const hasEndDate = entry.costCycle !== 'once' && entry.costCycle !== 'free'
        const renewsItself = entry.autoRenew === true && (entry.costCycle === 'monthly' || entry.costCycle === 'yearly')
        if (expiresAt && renewsItself && hasEndDate) {
          // Set to renew itself: a date that has passed moves forward by whole
          // periods, and no expiry alert is raised while the switch is on.
          if (new Date(expiresAt).getTime() <= Date.now()) {
            try {
              await prisma.vaultEntry.update({ where: { id: entry.id }, data: { expiresAt: nextRenewal(new Date(expiresAt), entry.costCycle, new Date()) } })
            } catch (e) { console.warn(`[VaultMonitor] could not renew entry ${entry.id}:`, e?.message) }
          }
        } else if (expiresAt && hasEndDate) {
          const msUntilExpiry = new Date(expiresAt).getTime() - Date.now()
          const daysUntilExpiry = msUntilExpiry / (1000 * 60 * 60 * 24)
          const withinWindow = daysUntilExpiry <= (entry.notifyDaysBefore ?? 3)
          const isSnoozed = entry.snoozedUntil && new Date(entry.snoozedUntil) > new Date()

          const expired = daysUntilExpiry < 0
          const expiresKey = new Date(expiresAt).toISOString()
          const state = readAlertState(cfg, entry.id)
          const today = await accountDay(prisma, account.id)
          // Expired: announce once per expiry date (not daily forever).
          // Approaching: at most once a day.
          const alreadySent = expired ? state.expiredFor === expiresKey : state.expiryWarnDay === today

          if (withinWindow && !isSnoozed && !alreadySent) {
            let didNotify = false
            if (hasNotifyChannel) {
              const daysText = expired
                ? `expired ${Math.abs(Math.round(daysUntilExpiry))} day(s) ago`
                : `expires in ${Math.round(daysUntilExpiry)} day(s)`
              await notify(notifyCfg, {
                title: `⏰ ${entry.name} ${expired ? 'has expired' : 'expiring soon'}`,
                message: `${entry.provider || entry.category}: ${daysText}`,
                tags: ['hourglass'],
                entryId: entry.id,
                actionLabel: 'Rotate now',
              }, { prisma, accountId: account.id })
              didNotify = true
            }

            // This condition stays true on every pass until the credential is
            // rotated, so the rule relies on the same once-a-day / once-ever
            // bookkeeping as the notification - otherwise a 6h monitor would
            // fire it four times a day.
            let didFire = false
            try {
              const { emitAutomationEvent } = require('./automation/engine')
              const { fired } = await emitAutomationEvent(prisma, account.id, 'vault.expiring', {
                entryName: entry.name,
                entryId: entry.id,
                category: entry.category,
                daysLeft: Math.round(daysUntilExpiry),
              })
              didFire = fired > 0
            } catch { /* emit never throws; guarding the require itself */ }

            if (didNotify || didFire) {
              await patchAlertState(prisma, account.id, entry.id, expired ? { expiredFor: expiresKey } : { expiryWarnDay: today })
            }
          }
        }
      }
    }
    require('./jobStatus').noteRun('vaultChecks', { ok: true })
  } catch (err) {
    console.error('[VaultMonitor] Run failed:', err.message)
    require('./jobStatus').noteRun('vaultChecks', { ok: false, message: err.message })
  }
}

function scheduleVaultMonitor({ prisma, decrypt, getAccountId }) {
  if (vaultTimer) {
    clearInterval(vaultTimer)
    vaultTimer = null
  }

  const intervalHours = isDebugMode ? (1 / 60) : DEFAULT_INTERVAL_HOURS // debug: every minute
  const intervalMs = intervalHours * 60 * 60 * 1000

  // Run once shortly after boot, then on the interval
  setTimeout(() => runVaultChecks({ prisma, decrypt, getAccountId }), 30 * 1000)
  vaultTimer = setInterval(() => runVaultChecks({ prisma, decrypt, getAccountId }), intervalMs)
  console.log(`[VaultMonitor] Scheduled every ${intervalHours}h`)
}

module.exports = {
  scheduleVaultMonitor, runVaultChecks, raiseCheckFailed, checkEntryNow, sendVaultNotice,
  startRecheck, cancelRecheck, recheckKey, startVaultRecheck, cancelVaultRecheck, FAST_RECHECK_TYPES,
  _test: { vaultChannels, getNotifyConfig, notify, rechecks, recheckGapMs, RECHECK_WINDOW_MS, entryFingerprint },
}
