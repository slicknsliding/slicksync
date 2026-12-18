// Notification digest mode: an opt-in, per-account alternative to instant
// notifications. When AppAccount.sync.notifyDigestEnabled is true, most notify
// call sites (episode alerts, sync, vault, addon health, connections, new
// device, backup, proxy, update, recovery kit, monthly recap, automation)
// queue a short summary line here instead of sending immediately. A periodic
// poller batches everything since the last send into ONE message at the hour
// the person picked (notifyDigestHour, in the account's timezone; weekly goes
// out on Mondays) and delivers that instead.
//
// Never batched: someone starting to watch, and invites / access requests -
// those stay instant.
//
// Each alert still obeys its own on/off switch: an alert whose switch is off
// never reaches the queue (see queueIfDigest).
//
// Push + the in-app notification bell are the PRIMARY channels here - a
// digest still sends push and leaves a bell entry even with no Discord
// webhook configured at all. Discord is secondary: posted too, but only if a
// webhook is actually set.
//
// When digest mode is off (the default), none of this runs - every call
// site's existing instant-send behavior is completely unchanged.

const { postDiscord } = require('./notify')
const { sendPushToAccount } = require('./pushNotifications')

const CATEGORY_LABELS = {
  episode: '📺 New Episodes',
  sync: '🔄 Syncs',
  vault: '🔐 Vault',
  addon_health: '🧩 Addon Health',
  connection: '📡 Connections',
  device: '📱 New Devices',
  backup: '💾 Backups',
  proxy: '🛰️ Proxy',
  update: '⬆️ Updates',
  recovery_kit: '🛟 Recovery Kit',
  recap: '🖼️ Monthly Recaps',
  automation: '⚙️ Automations',
  catalog: '🗂️ Catalogs',
  crash: '💥 Screen Crashes',
}

const MAX_LINES_PER_CATEGORY = 10
const DEFAULT_DIGEST_HOUR = 9
const WEEKLY_DAY = 'Mon'

function parseSyncConfig(rawSync) {
  let cfg = rawSync
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
  return cfg || {}
}

function digestHourOf(cfg) {
  const h = cfg?.notifyDigestHour
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : DEFAULT_DIGEST_HOUR
}

async function isDigestEnabled(prisma, accountId) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    return parseSyncConfig(account?.sync)?.notifyDigestEnabled === true
  } catch {
    return false
  }
}

// One line of a digest; no real alert comes near this.
const MAX_SUMMARY_CHARS = 1000
// Entries read for one digest. Past this the rest wait for the next one.
const MAX_ENTRIES_PER_DIGEST = 2000

/** Called instead of an instant send when digest mode is on. */
async function queueDigestEntry(prisma, accountId, category, summary) {
  try {
    await prisma.notificationDigestEntry.create({ data: { accountId, category, summary: String(summary || '').slice(0, MAX_SUMMARY_CHARS) } })
  } catch (e) {
    console.warn('[NotificationDigest] Failed to queue entry:', e?.message)
  }
}

/**
 * The one door every notify call site uses. Returns true when the digest took
 * the alert (queued), false when the caller should carry on with its instant
 * path. It queues only when digest mode is on AND the alert's own switch is
 * on - an alert whose switch is off never reaches the digest (a false return
 * sends the caller down its instant path, which does nothing for that
 * switch). `switchKey` null means the alert has no switch of its own;
 * `onByDefault` is for switches that count as on when never saved.
 */
async function queueIfDigest(prisma, accountId, { switchKey = null, onByDefault = false, category, summary }) {
  try {
    if (!accountId) return false
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    const cfg = parseSyncConfig(account?.sync)
    if (cfg.notifyDigestEnabled !== true) return false
    if (switchKey) {
      const on = onByDefault ? cfg[switchKey] !== false : cfg[switchKey] === true
      if (!on) return false
    }
    await queueDigestEntry(prisma, accountId, category, summary)
    return true
  } catch {
    return false
  }
}

const partsFormatters = new Map()
function partsFormatter(timeZone) {
  let f = partsFormatters.get(timeZone)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    } catch {
      f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    }
    partsFormatters.set(timeZone, f)
  }
  return f
}

function localParts(ms, timeZone) {
  const o = {}
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ms))) o[p.type] = p.value
  return { weekday: o.weekday, hour: Number(o.hour) % 24, minute: Number(o.minute) }
}

/**
 * The most recent moment (at or before `now`) the digest was meant to go out:
 * `hour`:00 in `timeZone`, every day or - weekly - on Mondays. Null if none
 * within the last 8 days (cannot happen for a valid hour).
 */
function latestDigestSlot(now, timeZone, hour, weekly) {
  for (let i = 0; i <= 8 * 24; i++) {
    const t = now - i * 3600000
    const p = localParts(t, timeZone)
    if (p.hour !== hour) continue
    if (weekly && p.weekday !== WEEKLY_DAY) continue
    // Back to the top of that local hour (zones on a half hour included).
    const slot = t - p.minute * 60000 - (t % 60000)
    return slot > now ? slot - 3600000 : slot
  }
  return null
}

/** Checks every account; sends + clears the digest for any that are due. */
async function sendDueDigests(prisma, now = Date.now()) {
  const accounts = await prisma.appAccount.findMany({ where: { disabled: false }, select: { id: true, sync: true } })
  const { resolveAccountTimezone } = require('./dateUtils')
  const { setAccountSyncKeys } = require('./accountSync')
  for (const account of accounts) {
    try {
      const cfg = parseSyncConfig(account.sync)
      if (cfg.notifyDigestEnabled !== true) continue

      const frequency = cfg.notifyDigestFrequency === 'weekly' ? 'weekly' : 'daily'
      const timeZone = await resolveAccountTimezone(prisma, account.id)
      const slot = latestDigestSlot(now, timeZone, digestHourOf(cfg), frequency === 'weekly')
      if (slot == null) continue
      const lastSentAt = cfg.notifyDigestLastSentAt ? new Date(cfg.notifyDigestLastSentAt) : null
      const lastMs = lastSentAt && !Number.isNaN(lastSentAt.getTime()) ? lastSentAt.getTime() : null

      if (lastMs == null) {
        // Just turned on: start counting from the oldest thing already queued
        // (or from now) and wait for the next slot, rather than sending at
        // once because today's slot is already behind us.
        const oldest = await prisma.notificationDigestEntry.findFirst({ where: { accountId: account.id }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
        const start = oldest ? oldest.createdAt.getTime() - 1 : now
        await setAccountSyncKeys(prisma, account.id, { notifyDigestLastSentAt: new Date(start).toISOString() })
        continue
      }
      if (lastMs >= slot) continue

      const entries = await prisma.notificationDigestEntry.findMany({
        where: { accountId: account.id, createdAt: { gt: new Date(lastMs) } },
        orderBy: { createdAt: 'asc' },
        take: MAX_ENTRIES_PER_DIGEST,
      })

      // Nothing happened this period - still advance lastSentAt below so the
      // next check doesn't re-scan the same empty window, but don't send a
      // pointless "nothing happened" notification.
      if (entries.length > 0) {
        const byCategory = new Map()
        for (const e of entries) {
          if (!byCategory.has(e.category)) byCategory.set(e.category, [])
          byCategory.get(e.category).push(e.summary)
        }
        const cadenceLabel = frequency === 'weekly' ? 'Weekly' : 'Daily'

        // Push + bell (primary) - one condensed line, Discord gets the full
        // per-item breakdown since it has room for it.
        const pushSummary = [...byCategory.entries()]
          .map(([category, summaries]) => `${summaries.length} ${(CATEGORY_LABELS[category] || category).replace(/^\S+\s/, '')}`)
          .join(' · ')
        const title = `SlickSync ${cadenceLabel} Digest`

        // The bell keeps one entry per digest, with the same summary as the
        // push. Keyed by the slot so a retry can never leave two.
        try {
          await require('./notificationStore').createNotification(prisma, account.id, {
            type: 'task',
            title,
            body: pushSummary,
            url: '/activity',
            dedupeKey: `digest:${new Date(slot).toISOString()}`,
          })
        } catch {}

        await sendPushToAccount(prisma, account.id, {
          title,
          body: pushSummary,
          icon: '/android-chrome-192x192.png',
          url: '/activity',
        }).catch(() => {})

        // Discord (secondary) - only if a webhook is actually configured.
        if (cfg.webhookUrl) {
          const lines = [`**${title}**`]
          for (const [category, summaries] of byCategory) {
            lines.push(`\n**${CATEGORY_LABELS[category] || category}** (${summaries.length})`)
            for (const s of summaries.slice(0, MAX_LINES_PER_CATEGORY)) lines.push(`• ${s}`)
            if (summaries.length > MAX_LINES_PER_CATEGORY) lines.push(`…and ${summaries.length - MAX_LINES_PER_CATEGORY} more`)
          }
          await postDiscord(cfg.webhookUrl, lines.join('\n')).catch(() => {})
        }

        await prisma.notificationDigestEntry.deleteMany({ where: { id: { in: entries.map((e) => e.id) } } })
      }

      // A fresh read: cfg was read before the push and Discord sends above.
      // A full batch means more is waiting: count from the last one sent, so the rest go out on the next poll.
      const sentUpTo = entries.length >= MAX_ENTRIES_PER_DIGEST ? entries[entries.length - 1].createdAt.getTime() : now
      await setAccountSyncKeys(prisma, account.id, { notifyDigestLastSentAt: new Date(sentUpTo).toISOString() })
    } catch (e) {
      console.warn(`[NotificationDigest] Failed processing account ${account.id}:`, e?.message)
    }
  }
}

// Every ten minutes, so a digest lands within minutes of the hour picked; the
// slot math above gates the actual send.
const POLL_INTERVAL_MS = 10 * 60 * 1000
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000

function scheduleNotificationDigest(prisma) {
  const run = () => sendDueDigests(prisma).catch((e) => console.warn('[NotificationDigest] Poll failed:', e?.message))
  setTimeout(run, FIRST_RUN_DELAY_MS)
  setInterval(run, POLL_INTERVAL_MS)
}

module.exports = { isDigestEnabled, queueDigestEntry, queueIfDigest, sendDueDigests, scheduleNotificationDigest, latestDigestSlot, CATEGORY_LABELS }
