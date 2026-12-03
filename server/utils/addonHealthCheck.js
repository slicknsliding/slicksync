// Addon health check scheduler
// Periodically checks if addon manifests are reachable
// When primary is offline, adds backup addon to groups
// When primary comes back online, removes backup addon from groups

const { performance } = require('perf_hooks');
const { decrypt } = require('./encryption');
const { safeFetch, instancePolicy } = require('./safeUrl');

const MINUTE_MS = 60 * 1000;

let healthCheckTimer = null;
let isRunning = false;
// addonId -> consecutive failed check runs, for per-addon failureThreshold
// (see the loop). In-memory on purpose: a restart resetting the count can
// only delay an offline transition, never invent one.
const consecutiveFailures = new Map();

/**
 * Whether this account wants addon-health alerts, and where the Discord
 * side should go — same `AppAccount.sync` shape as Vault's notifyOnVault.
 */
async function getAddonHealthNotifyTarget(prisma, accountId) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } });
    let cfg = account?.sync;
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = {}; } }
    return {
      enabled: cfg?.notifyOnAddonHealth === true,
      webhookUrl: cfg?.webhookUrl || null,
    };
  } catch {
    return { enabled: false, webhookUrl: null };
  }
}

/**
 * Fires on every online<->offline transition: writes an AddonHealthAlert row
 * (the notification bell's source), plus Discord + push through the same
 * notifyOnAddonHealth-gated pattern Vault alerts use. getGroupAddons()
 * (helpers/database.js) already silently diverts any group with this addon
 * assigned to its configured backup the moment isOnline flips false - this
 * is the first thing that actually tells anyone it happened, instead of
 * someone noticing playback stopped working or checking the Addons page.
 * Best-effort throughout; a notify failure must never break the health
 * check loop it's called from.
 */
async function notifyAddonStatusChange(prisma, addon, isOnline, errorMessage) {
  try {
    let backupAddon = null;
    if (addon.backupAddonId) {
      backupAddon = await prisma.addon.findUnique({
        where: { id: addon.backupAddonId },
        select: { id: true, name: true, isActive: true },
      });
    }
    const groupCount = await prisma.groupAddon.count({ where: { addonId: addon.id } });
    const hasActiveBackup = !!(backupAddon && backupAddon.isActive);
    const groupsLabel = `${groupCount} group${groupCount === 1 ? '' : 's'}`;

    const title = isOnline ? `✅ ${addon.name} is back online` : `⚠️ ${addon.name} went offline`;
    let message;
    if (isOnline) {
      message = hasActiveBackup && groupCount > 0
        ? `Switched ${groupsLabel} back to ${addon.name}.`
        : `${addon.name} is reachable again.`;
    } else {
      const reason = errorMessage ? ` (${errorMessage})` : '';
      if (hasActiveBackup && groupCount > 0) {
        message = `Switched ${groupsLabel} to backup ${backupAddon.name}${reason}.`;
      } else if (groupCount > 0) {
        message = `${groupsLabel} affected, no backup configured${reason}.`;
      } else {
        message = `Not assigned to any group${reason}.`;
      }
    }

    await prisma.addonHealthAlert.create({
      data: {
        accountId: addon.accountId,
        addonId: addon.id,
        addonName: addon.name,
        event: isOnline ? 'online' : 'offline',
        backupAddonId: backupAddon?.id || null,
        backupAddonName: backupAddon?.name || null,
        groupCount,
        errorMessage: isOnline ? null : (errorMessage || null),
      },
    });

    // Automation rules listening for this transition (see utils/automation/).
    // Fired on the same once-per-transition edge the alert row above uses, not
    // once per health check, so a rule can't spam while an addon stays down.
    try {
      const { emitAutomationEvent } = require('./automation/engine');
      await emitAutomationEvent(prisma, addon.accountId, isOnline ? 'addon.online' : 'addon.offline', {
        addonName: addon.name,
        addonId: addon.id,
        error: isOnline ? '' : (errorMessage || ''),
        hasBackup: hasActiveBackup,
      });
    } catch { /* emit never throws, but belt-and-braces around the require itself */ }

    const { queueIfDigest } = require('./notificationDigest');
    // Queued regardless of whether Discord is even configured - the digest
    // poller decides which channels to deliver through. Only when the Addon
    // down switch is on: with it off the instant path below does nothing.
    const queued = await queueIfDigest(prisma, addon.accountId, {
      switchKey: 'notifyOnAddonHealth',
      category: 'addon_health',
      summary: `${title.replace(/^(?:✅|⚠️)\s*/u, '')} — ${message}`,
    });

    if (!queued) {
      const { notifyPushForType } = require('./pushNotifications');
      await notifyPushForType(prisma, addon.accountId, 'notifyOnAddonHealth', {
        title,
        body: message,
        icon: '/android-chrome-192x192.png',
        url: '/addons',
      });

      const target = await getAddonHealthNotifyTarget(prisma, addon.accountId);
      if (target.enabled && target.webhookUrl) {
        const { postDiscord } = require('./notify');
        await postDiscord(target.webhookUrl, `**${title}**\n${message}`).catch(() => {});
      }
    }
  } catch (e) {
    console.warn(`[AddonHealthCheck] Failed to notify status change for ${addon.name}:`, e?.message);
  }
}

/**
 * Get decrypted manifest URL from addon
 * @param {Object} addon - The addon object
 * @returns {string|null} - Decrypted URL or null
 */
function getDecryptedManifestUrl(addon) {
  if (!addon.manifestUrl) return null;
  
  // URLs are ALWAYS encrypted, so always try to decrypt
  try {
    const mockReq = { 
      appAccountId: addon.accountId,
      headers: {}
    };
    const decrypted = decrypt(addon.manifestUrl, mockReq);
    return decrypted;
  } catch (error) {
    console.error(`[AddonHealthCheck] Failed to decrypt URL for ${addon.name}:`, error.message);
    return addon.manifestUrl;
  }
}

/**
 * Check a single URL's health
 * @param {string} url - The URL to check
 * @param {string} name - Name for logging
 * @returns {Promise<{isOnline: boolean, error: string|null, responseTime: number}>}
 */
async function checkUrlHealth(url, name) {
  const startTime = performance.now();
  
  if (!url) {
    return { isOnline: false, error: 'No URL provided', responseTime: 0 };
  }
  
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    
    // The address is one a person saved, so it is checked like any other the
    // server fetches for them, on every redirect too - an addon saved before
    // that check existed is covered here rather than left as it was.
    const response = await safeFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'application/json, text/plain, */*',
      },
      signal: controller.signal,
    }, instancePolicy());

    clearTimeout(timeout);
    const responseTime = Math.round(performance.now() - startTime);
    
    if (response.status >= 200 && response.status < 400) {
      return { isOnline: true, error: null, responseTime };
    }
    
    return { isOnline: false, error: `HTTP ${response.status}`, responseTime };
  } catch (error) {
    const responseTime = Math.round(performance.now() - startTime);
    if (error.name === 'AbortError') {
      return { isOnline: false, error: 'Timeout', responseTime };
    }
    if (/^(blocked host|unsupported protocol|invalid url)$/.test(error.message || '')) {
      return { isOnline: false, error: 'This address cannot be checked from here', responseTime };
    }
    return { isOnline: false, error: error.message || 'Network error', responseTime };
  }
}

/**
 * Perform health check on all addons
 * @param {Object} prisma - Prisma client
 * @param {string|null} accountId - Optional account ID
 */
async function performHealthChecks(prisma, accountId = null) {
  if (isRunning) {
    console.log('[AddonHealthCheck] Health check already in progress, skipping...');
    return;
  }

  isRunning = true;
  const startTime = Date.now();

  try {
    const where = accountId ? { accountId } : {};

    // Get all active addons
    const addons = await prisma.addon.findMany({
      where: {
        ...where,
        isActive: true,
      },
    });

    console.log(`[AddonHealthCheck] Checking ${addons.length} addons...`);

    let onlineCount = 0;
    let offlineCount = 0;

    for (const addon of addons) {
      try {
        // Per-addon overrides (Addon.healthConfig JSON, set from the addon
        // detail page's Health Check settings). Null/corrupt = defaults.
        let cfg = null;
        try { cfg = addon.healthConfig ? JSON.parse(addon.healthConfig) : null; } catch { cfg = null; }

        // Interval override: an addon with its own cadence is skipped until
        // that much time has passed since ITS last check - the scheduler
        // keeps running at the global interval, this just thins out how
        // often this one addon is actually probed.
        const intervalMin = cfg && Number(cfg.intervalMinutes) > 0 ? Number(cfg.intervalMinutes) : null;
        if (intervalMin && addon.lastHealthCheck &&
            (Date.now() - new Date(addon.lastHealthCheck).getTime()) < intervalMin * 60000) {
          if (addon.isOnline) onlineCount++; else offlineCount++;
          continue;
        }

        let manifestUrl = getDecryptedManifestUrl(addon);
        // Vault-injected addons carry {{vault:...}} placeholders - resolve
        // them here (server-side, same as /proxy does) so the health check
        // probes the real upstream instead of failing on a placeholder URL.
        try {
          const { hasVaultPlaceholders, resolvePlaceholders } = require('./vaultInjection');
          if (hasVaultPlaceholders(manifestUrl)) {
            manifestUrl = await resolvePlaceholders(prisma, addon.accountId, manifestUrl, decrypt);
          }
        } catch { /* fall through - probe fails loudly rather than silently skipping */ }
        // Custom probe URL: checks something the admin considers a better
        // liveness signal than the manifest (a catalog endpoint, a status
        // page) - a manifest served from cache while the backend is dead is
        // exactly the failure mode this exists for.
        const probeUrl = cfg && typeof cfg.probeUrl === 'string' && /^https?:\/\//i.test(cfg.probeUrl)
          ? cfg.probeUrl
          : manifestUrl;
        let result = await checkUrlHealth(probeUrl, addon.name);

        // Retry once if failed
        if (!result.isOnline) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          result = await checkUrlHealth(probeUrl, addon.name);
        }

        // Failure threshold: only flip to OFFLINE (and fire failover/
        // notifications) after N consecutive failed check runs, so a single
        // blip doesn't page anyone. Tracked in memory - a restart resets
        // the count, which only ever delays a transition by extra checks,
        // never fabricates one. History rows below still record every raw
        // probe result, so the Health History card shows the blips.
        const threshold = cfg && Number(cfg.failureThreshold) >= 1
          ? Math.min(10, Math.floor(Number(cfg.failureThreshold)))
          : 1;
        if (result.isOnline) {
          consecutiveFailures.delete(addon.id);
        } else {
          consecutiveFailures.set(addon.id, (consecutiveFailures.get(addon.id) || 0) + 1);
        }
        const effectiveOnline = result.isOnline
          ? true
          : ((consecutiveFailures.get(addon.id) || 0) >= threshold ? false : addon.isOnline !== false);

        // Check if status changed
        const statusChanged = addon.isOnline !== effectiveOnline;

        // Update addon status
        await prisma.addon.update({
          where: { id: addon.id },
          data: {
            isOnline: effectiveOnline,
            lastHealthCheck: new Date(),
            healthCheckError: effectiveOnline ? null : result.error,
          },
        });

        // Record history
        await prisma.addonHealthHistory.create({
          data: {
            addonId: addon.id,
            isOnline: result.isOnline,
            error: result.error,
            responseTimeMs: result.responseTime,
            checkedAt: new Date(),
          },
        });

        // Log status changes and reload addon when it comes back online
        if (statusChanged) {
          if (effectiveOnline) {
            console.log(`[AddonHealthCheck] ${addon.name} is now ONLINE`);
            
            // Reload addon to refresh manifest data
            try {
              const { reloadAddon } = require('../routes/addons');
              const { getAccountId } = require('./helpers');
              const { filterManifestByResources, filterManifestByCatalogs } = require('./validation');
              const { encrypt, getDecryptedManifestUrl } = require('./encryption');
              const { manifestHash } = require('./hashing');
              
              // Create mock request for reloadAddon
              const mockReq = {
                appAccountId: addon.accountId,
                headers: {}
              };
              
              await reloadAddon(prisma, getAccountId, addon.id, mockReq, {
                filterManifestByResources,
                filterManifestByCatalogs,
                encrypt,
                decrypt,
                getDecryptedManifestUrl,
                manifestHash,
                silent: true
              }, false);
              
              console.log(`[AddonHealthCheck] Reloaded ${addon.name} to refresh manifest`);
            } catch (reloadError) {
              console.error(`[AddonHealthCheck] Failed to reload ${addon.name}:`, reloadError.message);
            }
          } else {
            console.log(`[AddonHealthCheck] ${addon.name} is now OFFLINE: ${result.error}`);
          }

          await notifyAddonStatusChange(prisma, addon, effectiveOnline, result.error);
        }

        // Count for summary
        if (effectiveOnline) {
          onlineCount++;
        } else {
          offlineCount++;
        }
      } catch (error) {
        console.error(`[AddonHealthCheck] Failed to check ${addon.name}:`, error.message);
        offlineCount++;
      }
    }

    const duration = Date.now() - startTime;
    console.log(`[AddonHealthCheck] Completed in ${duration}ms: ${onlineCount} online, ${offlineCount} offline`);
    require('./jobStatus').noteRun('addonHealth', { ok: true });

  } catch (error) {
    console.error('[AddonHealthCheck] Health check batch failed:', error);
    require('./jobStatus').noteRun('addonHealth', { ok: false, message: error?.message });
  } finally {
    isRunning = false;
  }
}

function getHealthCheckIntervalMinutes() {
  const envInterval = process.env.ADDON_HEALTH_CHECK_INTERVAL_MINUTES;
  if (envInterval) {
    const parsed = parseInt(envInterval, 10);
    if (!isNaN(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return 30;
}

function startHealthCheckScheduler(prisma, accountId = null) {
  const intervalMinutes = getHealthCheckIntervalMinutes();
  
  if (intervalMinutes < 1) {
    console.log('[AddonHealthCheck] Health check is disabled');
    return;
  }
  
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
  }
  
  const intervalMs = intervalMinutes * MINUTE_MS;
  
  console.log(`[AddonHealthCheck] Starting scheduler with ${intervalMinutes} minute interval`);
  
  setTimeout(() => {
    performHealthChecks(prisma, accountId);
  }, 10000);
  
  healthCheckTimer = setInterval(() => {
    performHealthChecks(prisma, accountId);
  }, intervalMs);
}

function stopHealthCheckScheduler() {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
    console.log('[AddonHealthCheck] Scheduler stopped');
  }
}

async function triggerManualHealthCheck(prisma, accountId = null) {
  console.log('[AddonHealthCheck] Manual health check triggered');
  await performHealthChecks(prisma, accountId);
}

// Uptime % over the last `days`, reconstructed from AddonHealthAlert's
// offline/online TRANSITION events (this table logs edges, not a per-poll
// status log - see its own schema comment) rather than tracked separately.
// Needs the state just before the window too, or a window that opens mid-
// outage would start the calculation assuming "online" and undercount the
// downtime already in progress.
async function computeAddonUptime(prisma, accountId, addonId, currentlyOnline, days) {
  const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const windowEnd = new Date()

  const [priorAlert, events] = await Promise.all([
    prisma.addonHealthAlert.findFirst({
      where: { accountId, addonId, createdAt: { lt: windowStart } },
      orderBy: { createdAt: 'desc' },
      select: { event: true },
    }),
    prisma.addonHealthAlert.findMany({
      where: { accountId, addonId, createdAt: { gte: windowStart, lte: windowEnd } },
      orderBy: { createdAt: 'asc' },
      select: { event: true, createdAt: true },
    }),
  ])

  // No alerts at all in this addon's history (before OR within the window) -
  // it's been in its current state the whole time, nothing to reconstruct.
  if (!priorAlert && events.length === 0) return 100

  let online = priorAlert ? priorAlert.event === 'online' : true
  let cursor = windowStart
  let downMs = 0
  for (const ev of events) {
    if (!online) downMs += ev.createdAt.getTime() - cursor.getTime()
    online = ev.event === 'online'
    cursor = ev.createdAt
  }
  // Tail segment from the last event (or windowStart, if none fell inside
  // the window) up to now - trust the addon's own current isOnline for this
  // segment specifically, since it's a live-checked value more current than
  // whatever the last alert said (an alert only fires on a state CHANGE, so
  // it can't tell us anything happened between then and this instant).
  if (!currentlyOnline) downMs += windowEnd.getTime() - cursor.getTime()

  const totalMs = windowEnd.getTime() - windowStart.getTime()
  return Math.max(0, Math.min(100, 100 - (downMs / totalMs) * 100))
}

module.exports = {
  performHealthChecks,
  startHealthCheckScheduler,
  stopHealthCheckScheduler,
  triggerManualHealthCheck,
  getHealthCheckIntervalMinutes,
  checkUrlHealth,
  getDecryptedManifestUrl,
  computeAddonUptime,
};
