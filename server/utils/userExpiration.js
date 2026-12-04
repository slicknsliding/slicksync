// User expiration cleanup system
const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

// Check if debug mode is enabled
const isDebugMode = process.env.DEBUG === 'true' || process.env.DEBUG === '1' || 
                    process.env.NEXT_PUBLIC_DEBUG === 'true' || process.env.NEXT_PUBLIC_DEBUG === '1'

let expirationTimer = null
let isRunning = false

/**
 * Calculate next midnight from a given timestamp
 */
function nextMidnight(fromTs = Date.now()) {
  const d = new Date(fromTs)
  d.setHours(24, 0, 0, 0) // next local midnight
  return d.getTime()
}

/**
 * Reset user's addons (clear all) via their provider — Stremio or Nuvio.
 * Someone switched off is cleared too: the addons carry the admin's own keys,
 * and a membership that has ended should end that along with everything else.
 */
async function resetUserAddons(user, decrypt, StremioAPIClient, createProvider) {
  const hasCreds = user.stremioAuthKey || (user.nuvioRefreshToken && user.nuvioUserId)
  if (!hasCreds) {
    return { success: false, error: 'User not connected to a provider' }
  }

  try {
    // Create a mock req object for decrypt function
    const mockReq = { appAccountId: user.accountId || null }

    if (createProvider) {
      const provider = createProvider(user, { decrypt: (t) => decrypt(t, mockReq), req: mockReq })
      if (!provider) return { success: false, error: 'Failed to initialize provider' }
      const { withPersonSync, personKey } = require('./syncLock')
      await withPersonSync(personKey(user.accountId, user.id), () => provider.clearAddons())
      return { success: true }
    }

    // Legacy path (no factory injected)
    if (!user.stremioAuthKey) return { success: false, error: 'User not connected to Stremio' }
    const authKeyPlain = decrypt(user.stremioAuthKey, mockReq)
    const apiClient = new StremioAPIClient({ endpoint: 'https://api.strem.io', authKey: authKeyPlain })

    // Clear all addons
    const { clearAddons } = require('./addonHelpers')
    await clearAddons(apiClient)
    return { success: true }
  } catch (error) {
    console.error(`⚠️  Error resetting addons for user ${user.id}:`, error?.message || error)
    return { success: false, error: error?.message || 'Failed to reset addons' }
  }
}

const dateIn = (date, timeZone) => {
  try { return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone }) }
  catch { return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }) }
}

/**
 * The admin's push for these notices. The bell row is always written (it is
 * what the person running things looks at); the push follows its own switch,
 * Membership notifications (notifyOnMembership), which is on unless turned off.
 */
const membershipPushOn = (cfg) => !(cfg && typeof cfg === 'object' && cfg.notifyOnMembership === false)

async function pushToAdmin(prisma, accountId, payload) {
  try {
    const { cfg } = await require('./screenTime').readSync(prisma, accountId)
    if (!membershipPushOn(cfg)) return
    const push = require('./pushNotifications')
    if (push.isPushEnabled()) await push.sendPushToAccount(prisma, accountId, payload)
  } catch { /* a push that cannot go is not worth failing the run */ }
}

/**
 * Three days before a membership ends (ACCESS_WARN_DAYS): one bell row and one
 * push for the admin, one push for the person, and the `user.expiring`
 * automation trigger - once per person per end date. The marker (the end date
 * last warned about, kept under `expiryWarned` in the account settings) is
 * written before anything is sent, so a rerun or a restart never repeats it,
 * and a new end date is warned about afresh.
 */
async function warnExpiringUsers(prisma, now = new Date()) {
  const { ACCESS_WARN_DAYS, messagePerson } = require('./personMessages')
  const { resolveAccountTimezone, getAccountDayKey } = require('./dateUtils')
  // Counted in calendar days on the account's own clock, so an end date three
  // days away is warned about on that day's run, whatever its time of day,
  // and the notice's number matches the date it gives.
  const zones = new Map()
  const zoneOf = async (accountId) => {
    if (!zones.has(accountId)) zones.set(accountId, await resolveAccountTimezone(prisma, accountId))
    return zones.get(accountId)
  }
  const dayNo = (date, tz) => Date.parse(`${getAccountDayKey(date, tz)}T00:00:00Z`) / DAY_MS
  const daysUntil = async (accountId, end) => {
    const tz = await zoneOf(accountId)
    return Math.round(dayNo(end, tz) - dayNo(now, tz))
  }
  const candidates = await prisma.user.findMany({
    where: { expiresAt: { gt: now, lte: new Date(now.getTime() + (ACCESS_WARN_DAYS + 1) * DAY_MS) } },
    select: { id: true, accountId: true, username: true, email: true, expiresAt: true, providerType: true },
  })
  const due = []
  for (const u of candidates) {
    if (!u.expiresAt || new Date(u.expiresAt).getTime() <= now.getTime()) continue
    if (await daysUntil(u.accountId || 'default', new Date(u.expiresAt)) <= ACCESS_WARN_DAYS) due.push(u)
  }
  if (due.length === 0) return 0

  const { readSync } = require('./screenTime')
  const { updateAccountSyncKey } = require('./accountSyncKey')
  const { createNotification } = require('./notificationStore')
  let warned = 0
  for (const user of due) {
    try {
      const accountId = user.accountId || 'default'
      const endIso = new Date(user.expiresAt).toISOString()
      const { cfg } = await readSync(prisma, accountId)
      if (cfg.expiryWarned && cfg.expiryWarned[user.id] === endIso) continue
      await updateAccountSyncKey(prisma, accountId, 'expiryWarned', (cur) => ({ ...(cur || {}), [user.id]: endIso }))

      const when = dateIn(new Date(endIso), await zoneOf(accountId))
      const daysLeft = Math.max(1, await daysUntil(accountId, new Date(endIso)))
      const title = `${user.username}’s membership ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`
      const body = `Ends ${when}.`

      await createNotification(prisma, accountId, {
        type: 'user',
        title,
        body,
        url: `/users/${user.id}`,
        data: JSON.stringify({ membership: 'ending', userId: user.id, name: user.username, endsAt: endIso }),
        dedupeKey: `user-expiring-${user.id}-${endIso}`,
      })
      await pushToAdmin(prisma, accountId, { title, body, url: `/users/${user.id}` })
      await messagePerson(prisma, accountId, user.id, {
        title: `Your SlickSync access ends ${when}`,
        text: 'Ask the person who set you up if you want more time.',
        url: '/user',
        kind: 'access',
        push: true,
        homeLine: false, // the home page shows its own "Your access ends" line from the end date
      })
      try {
        const { emitAutomationEvent } = require('./automation/engine')
        await emitAutomationEvent(prisma, accountId, 'user.expiring', {
          username: user.username,
          userId: user.id,
          email: user.email,
          providerType: user.providerType,
          expiresAt: endIso,
          endsOn: when,
          daysLeft,
        })
      } catch { /* emit never throws; guarding the require itself */ }
      warned++
    } catch (e) {
      console.warn(`⚠️  Could not warn about ${user.username}'s membership ending:`, e?.message)
    }
  }
  if (warned > 0) console.log(`⏳ Warned about ${warned} membership(s) ending soon`)
  return warned
}

/**
 * Archive then delete expired users (where expiresAt is not null and has
 * passed). They wait in Recently deleted for 30 days with their watch history
 * kept; the history goes when the Trash entry does (utils/trash.js).
 */
async function deleteExpiredUsers(prisma, decrypt, StremioAPIClient, createProvider) {
  if (isRunning) {
    console.log('⏭️  User expiration cleanup already running, skipping...')
    return
  }

  isRunning = true
  try {
    const now = new Date()

    try { await warnExpiringUsers(prisma, now) }
    catch (e) { console.warn('⚠️  Membership warnings failed:', e?.message) }

    // Find all users with expiresAt set and in the past
    const expiredUsers = await prisma.user.findMany({
      where: {
        expiresAt: {
          not: null,
          lte: now
        }
      },
      select: {
        id: true,
        accountId: true,
        username: true,
        email: true,
        expiresAt: true,
        stremioAuthKey: true,
        providerType: true,
        nuvioRefreshToken: true,
        nuvioUserId: true,
        isActive: true
      }
    })

    if (expiredUsers.length === 0) {
      console.log('✅ No expired users to delete')
      return
    }

    console.log(`🗑️  Found ${expiredUsers.length} expired user(s) to delete`)

    // Group users by accountId for efficient group cleanup
    const usersByAccount = new Map()
    for (const user of expiredUsers) {
      const accountId = user.accountId || 'default'
      if (!usersByAccount.has(accountId)) {
        usersByAccount.set(accountId, [])
      }
      usersByAccount.get(accountId).push(user)
    }

    // Archive and remove users, and clean up groups, for each account
    for (const [accountId, users] of usersByAccount.entries()) {
      // Who still carries the admin's addons after this run: the clear failed
      // or never could be made (their provider sign-in no longer works).
      const stillHaveAddons = []
      for (const user of users) {
        try {
          // Reset user's addons before the removal (works for Stremio and Nuvio)
          const userHasCreds = user.stremioAuthKey || (user.nuvioRefreshToken && user.nuvioUserId)
          if (userHasCreds) {
            let cleared = false
            if (decrypt) {
              const resetResult = await resetUserAddons(user, decrypt, StremioAPIClient, createProvider)
              if (resetResult.success) {
                cleared = true
                await require('./accountGuard').recordAssertedState(prisma, user.id, user.providerType, [])
                console.log(`🔄 Reset addons for expired user: ${user.id}`)
              } else {
                console.warn(`⚠️  Could not reset addons for ${user.username}: ${resetResult.error}`)
              }
            }
            if (!cleared) stillHaveAddons.push(user.username)
          }

          // Into Recently deleted first (the same archive a manual delete
          // uses), so the person waits there for 30 days with their watch
          // history kept. Archived BEFORE anything is removed: if this fails
          // the person stays and tomorrow's run tries again.
          const trashItem = await require('./trash').archiveUserDelete(prisma, accountId, user.id)

          // Remove user from all groups first. By the user's own household
          // id: looking under an empty id found no groups on a
          // single-household install, leaving the deleted person listed.
          await require('./helpers/database').removeUserFromAllGroups(prisma, user.id, user.accountId)

          // Automation rules fire BEFORE the delete below, so the user row
          // still exists for any action that resolves it (and the payload is
          // read off a live record rather than a deleted one). Practically
          // this trigger is for notify-style rules - a group action targeting
          // a user who's about to be deleted has nothing lasting to do.
          try {
            const { emitAutomationEvent } = require('./automation/engine')
            await emitAutomationEvent(prisma, accountId, 'user.expired', {
              username: user.username,
              userId: user.id,
              email: user.email,
              providerType: user.providerType,
            })
          } catch { /* emit never throws; guarding the require itself */ }

          // Tell somebody. A removal should never be something you have to
          // reconstruct from a database afterwards. The row carries what the
          // bell's Bring back button needs (the Trash entry to restore from).
          try {
            const { createNotification } = require('./notificationStore')
            const title = `${user.username}’s membership ended`
            const body = 'Kept in Recently deleted for 30 days, with their watch history.'
            await createNotification(prisma, accountId, {
              type: 'user',
              title,
              body,
              url: '/tasks',
              data: JSON.stringify({ membership: 'ended', userId: user.id, name: user.username, trashId: trashItem.id }),
              dedupeKey: `user-expired-${user.id}-${trashItem.id}`,
            })
            await pushToAdmin(prisma, accountId, { title, body, url: '/tasks' })
          } catch { /* notification is best-effort - it must not block the removal */ }

          // Their own tidy-up: the households' rows, watch-together pacts, and
          // the warning marker. Watch history stays with the Trash entry.
          await require('./aioProfileVariants').forgetOwnRows(prisma, decrypt, user.id)
          await require('./watchTogether').removeUserFromPacts(prisma, accountId, user.id)
          await prisma.user.delete({
            where: { id: user.id }
          })
          await require('./jellyfinProfiles').forgetPersonHousehold(prisma, user.id)
          try {
            const { cfg } = await require('./screenTime').readSync(prisma, accountId)
            if (cfg.expiryWarned && user.id in cfg.expiryWarned) {
              await require('./accountSyncKey').updateAccountSyncKey(prisma, accountId, 'expiryWarned', (cur) => {
                const { [user.id]: _gone, ...rest } = cur || {}
                return rest
              })
            }
          } catch { /* a stale marker is harmless */ }

          console.log(`✅ Moved expired user to Recently deleted: ${user.id}`)
        } catch (error) {
          console.error(`❌ Error removing expired user ${user.id}:`, error)
        }
      }

      if (stillHaveAddons.length > 0) {
        try {
          const { createNotification } = require('./notificationStore')
          const names = stillHaveAddons.length <= 3
            ? stillHaveAddons.join(', ')
            : `${stillHaveAddons.slice(0, 3).join(', ')} and ${stillHaveAddons.length - 3} more`
          const title = `${stillHaveAddons.length === 1 ? 'One person' : `${stillHaveAddons.length} people`} still ${stillHaveAddons.length === 1 ? 'has' : 'have'} your addons`
          const body = `${names}: their membership ended but SlickSync could not clear the addons from their Stremio or Nuvio account.`
          const day = now.toISOString().slice(0, 10)
          await createNotification(prisma, accountId, {
            type: 'user',
            title,
            body,
            url: '/tasks',
            dedupeKey: `expiry-addons-left-${accountId}-${day}`,
          })
          await pushToAdmin(prisma, accountId, { title, body, url: '/tasks' })
        } catch { /* best-effort */ }
      }
    }

    console.log(`✅ User expiration cleanup completed: ${expiredUsers.length} user(s) deleted`)

    // Jellyfin accounts an invite made for them are switched off now rather
    // than at the next ten-minute check (utils/jellyfinInviteAccounts.js).
    if (decrypt) {
      for (const accountId of usersByAccount.keys()) {
        try { await require('./jellyfinInviteAccounts').reconcileAccount(prisma, decrypt, accountId) }
        catch (e) { console.warn('⚠️  Could not switch off invite-made Jellyfin accounts:', e?.message) }
      }
    }
  } catch (error) {
    console.error('❌ Error during user expiration cleanup:', error)
  } finally {
    isRunning = false
  }
}

/**
 * Schedule user expiration cleanup to run at midnight (or every minute in debug mode)
 */
function scheduleUserExpiration(prisma, decrypt, StremioAPIClient, createProvider) {
  if (expirationTimer) {
    clearTimeout(expirationTimer)
    expirationTimer = null
  }

  const runCleanup = async () => {
    // No access is ended while the server is stopping: started now it would be
    // cut off halfway. Anything due is picked up by the next midnight run.
    if (require('./shutdownState').isShuttingDown()) return
    await deleteExpiredUsers(prisma, decrypt, StremioAPIClient, createProvider)
    
    if (isDebugMode) {
      // In debug mode, run every minute
      const nextRun = Date.now() + MINUTE_MS
      expirationTimer = setTimeout(() => {
        runCleanup()
      }, MINUTE_MS)
      console.log(`🐛 [DEBUG MODE] Next user expiration cleanup in 1 minute: ${new Date(nextRun).toISOString()}`)
    } else {
      // In production, schedule next run at midnight
      const nextRun = nextMidnight(Date.now())
      const delay = Math.max(0, nextRun - Date.now())
      
      expirationTimer = setTimeout(() => {
        runCleanup()
      }, delay)
      
      console.log(`⏰ Next user expiration cleanup scheduled for: ${new Date(nextRun).toISOString()}`)
    }
  }

  if (isDebugMode) {
    // In debug mode, run immediately and then every minute
    console.log('🐛 [DEBUG MODE] User expiration cleanup will run every minute')
    runCleanup()
  } else {
    // In production, run immediately on startup, then schedule for midnight
    const now = Date.now()
    const nextMidnightTime = nextMidnight(now)
    const delay = Math.max(0, nextMidnightTime - now)

    // If it's already past midnight today, run immediately, otherwise wait until next midnight
    if (delay < 1000) {
      // Less than 1 second until midnight, run immediately
      runCleanup()
    } else {
      expirationTimer = setTimeout(() => {
        runCleanup()
      }, delay)
      console.log(`⏰ User expiration cleanup scheduled for: ${new Date(nextMidnightTime).toISOString()}`)
    }
  }
}

/**
 * Clear the user expiration schedule
 */
function clearUserExpirationSchedule() {
  if (expirationTimer) {
    clearTimeout(expirationTimer)
    expirationTimer = null
  }
  isRunning = false
}

module.exports = {
  resetUserAddons,
  scheduleUserExpiration,
  clearUserExpirationSchedule,
  deleteExpiredUsers,
  warnExpiringUsers,
  membershipPushOn,
}

