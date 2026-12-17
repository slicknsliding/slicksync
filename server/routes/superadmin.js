const express = require('express');
const { publicMessage } = require('../utils/publicError');
const jwt = require('jsonwebtoken');
const { safeEqual } = require('../utils/safeEqual');

// Superadmin panel: operator-only, cross-account visibility for public
// multi-tenant mode. Deliberately NOT tied to any tenant AppAccount - see
// issueSuperAdminToken's own comment for why. Every route here enforces its
// own requireSuperAdmin check regardless of what the app-wide auth gate did
// with the request (see auth.js's pathIsAllowlisted comment on this prefix).
//
// Hard privacy boundary: this panel may show that an account exists, when it
// registered, the last DAY it was used (never a time), and coarse counts of
// its setup (users/groups/addons/catalogs/Vault entries) - enough to judge
// "is this account real/active" for moderation. Watch history is neither
// shown nor counted. It must NEVER expose passwordHash, sync (contains
// webhookUrl/API keys), apiKeyHash, or anything from inside a tenant's own
// data (their addons' manifest URLs, Vault secrets, watch history, library
// contents). Alerts carry counts and a short account id only. If a field
// isn't explicitly selected below, it was left out on purpose.
const signals = require('../utils/superadminAlerts');
const { dayKey } = require('../utils/lastUsed');

module.exports = ({ prisma, JWT_SECRET, isProdEnv, cookieName, parseCookies, alertDeps = {} }) => {
  const router = express.Router();
  const COOKIE = cookieName ? cookieName('sfm_superadmin') : 'sfm_superadmin';

  // sid: this sign-in's row in the panel sign-in log, so the log can mark
  // "this browser".
  function issueSuperAdminToken(sid) {
    return jwt.sign(sid ? { typ: 'superadmin', sid } : { typ: 'superadmin' }, JWT_SECRET, { expiresIn: '12h' });
  }

  function requireSuperAdmin(req, res, next) {
    try {
      const cookies = parseCookies ? parseCookies(req) : {};
      const token = cookies[COOKIE] || cookies['sfm_superadmin'];
      if (!token) return res.status(401).json({ message: 'Not signed in' });
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded?.typ !== 'superadmin') return res.status(401).json({ message: 'Invalid session' });
      req.superadminSid = typeof decoded.sid === 'string' ? decoded.sid : null;
      return next();
    } catch {
      return res.status(401).json({ message: 'Invalid or expired session' });
    }
  }

  // Secure follows the request too, like the sign-in cookies: an install
  // behind an HTTPS proxy often has no NODE_ENV, and the panel's cookie must
  // still never travel over plain http there.
  const cookieOpts = (req) => ({
    httpOnly: true,
    secure: (isProdEnv ? isProdEnv() : false) || req?.secure === true,
    // 'strict' is the actual CSRF defense for this panel (no separate CSRF
    // token exchange, unlike the per-account auth flow) - a strict cookie is
    // simply never sent on a cross-site request, which is sufficient for an
    // operator-only surface that's never embedded/linked from elsewhere.
    sameSite: 'strict',
    path: '/',
    maxAge: 12 * 60 * 60 * 1000,
  });

  router.post('/login', async (req, res) => {
    try {
      const configured = (process.env.SUPERADMIN_PASSWORD || '').trim();
      if (!configured) {
        return res.status(503).json({ message: 'Superadmin panel is not configured on this instance (set SUPERADMIN_PASSWORD)' });
      }
      const { password } = req.body || {};
      // Constant-time, like the other places a shared secret is checked.
      const ok = !!password && safeEqual(String(password), configured);
      // The panel's own sign-in log (shortened address, browser family only).
      // Logging must never stop anyone signing in.
      let row = null;
      try {
        row = await signals.recordPanelSignin(prisma, { ok, ip: req.ip, userAgent: req.get('user-agent') }, alertDeps);
      } catch (e) {
        console.warn('[Superadmin] Could not log a panel sign-in:', e?.message);
      }
      if (!ok) return res.status(401).json({ message: 'Incorrect password' });
      res.cookie(COOKIE, issueSuperAdminToken(row?.id), cookieOpts(req));
      return res.json({ message: 'Signed in' });
    } catch (error) {
      console.error('Error signing in to superadmin panel:', error);
      return res.status(500).json({ message: 'Failed to sign in' });
    }
  });

  router.post('/logout', (req, res) => {
    res.clearCookie(COOKIE, { path: '/' });
    return res.json({ message: 'Signed out' });
  });

  router.get('/session', requireSuperAdmin, (req, res) => res.json({ signedIn: true }));

  // GET /accounts - every tenant account, coarse counts only. email is
  // deliberately NOT selected - the UI never rendered it, so fetching it at
  // all was unnecessary exposure of PII that isn't needed for moderation.
  // lastActiveDay is a day, never a time (see utils/lastUsed.js); `today` is
  // the server's own day so the page can say "today" / "yesterday".
  // resourceRowCount adds up the account's setup (users, groups, addons,
  // catalogs, Vault entries) - what the quota measures. Watch history is not
  // counted: a household that watches a lot isn't using too much.
  router.get('/accounts', requireSuperAdmin, async (req, res) => {
    try {
      const accounts = await prisma.appAccount.findMany({
        select: {
          id: true, uuid: true, createdAt: true, lastActiveDay: true, disabled: true, displayName: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      // One grouped count per table (five queries in all), not five per
      // account - the page stays quick however many accounts there are.
      const counts = await signals.countSetup(prisma);
      const counted = accounts.map((a) => {
        const n = (t) => counts[t].get(a.id) || 0;
        return {
          ...a,
          userCount: n('user'),
          groupCount: n('group'),
          addonCount: n('addon'),
          catalogCount: n('customList'),
          vaultCount: n('vaultEntry'),
          resourceRowCount: signals.setupTotal(counts, a.id),
        };
      });
      res.json({ total: counted.length, today: dayKey(), accounts: counted });
    } catch (e) {
      console.error('[Superadmin] Failed to list accounts:', e?.message);
      res.status(500).json({ message: 'Failed to list accounts' });
    }
  });

  // GET /audit-log - operator action trail, most recent first. Never shows
  // anything from inside a tenant's own data, only the fact/timestamp of an
  // operator action against that account - same privacy boundary as the
  // rest of this panel.
  router.get('/audit-log', requireSuperAdmin, async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit) || 100, 500);
      const entries = await prisma.superadminAuditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      res.json({ entries });
    } catch (e) {
      console.error('[Superadmin] Failed to load audit log:', e?.message);
      res.status(500).json({ message: 'Failed to load audit log' });
    }
  });

  // ---- Alerts ---------------------------------------------------------------
  // Switches, where they go, and the latest 20. A fast-growing-account alert
  // shows its day only.
  router.get('/alerts', requireSuperAdmin, async (req, res) => {
    try {
      const { isPushEnabled, getPublicKey } = require('../utils/pushNotifications');
      const [settings, rows] = await Promise.all([
        signals.getAlertSettings(prisma),
        prisma.superadminAlert.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
      ]);
      res.json({
        settings,
        discordConfigured: !!(process.env.SUPERADMIN_NOTIFY_WEBHOOK_URL || '').trim(),
        push: { available: isPushEnabled(), publicKey: getPublicKey() },
        today: dayKey(),
        recent: rows.map((r) => ({
          id: r.id, type: r.type, count: r.count, shortId: r.shortId, address: r.address, day: r.day,
          at: r.type === 'fastGrowth' ? null : r.createdAt,
        })),
      });
    } catch (e) {
      console.error('[Superadmin] Failed to load alerts:', e?.message);
      res.status(500).json({ message: 'Failed to load alerts' });
    }
  });

  // The warning box at the top of the panel: set when a start's database
  // update did not finish, cleared by the next clean start.
  router.get('/db-update', requireSuperAdmin, async (req, res) => {
    try {
      res.json({ note: await require('../utils/dbUpdateStatus').getDbUpdateNote(prisma) });
    } catch (e) {
      console.error('[Superadmin] Failed to read the database update note:', e?.message);
      res.json({ note: null });
    }
  });

  router.put('/alerts', requireSuperAdmin, async (req, res) => {
    try {
      const settings = await signals.saveAlertSettings(prisma, req.body || {});
      res.json({ settings });
    } catch (e) {
      console.error('[Superadmin] Failed to save alert settings:', e?.message);
      res.status(500).json({ message: 'Failed to save alert settings' });
    }
  });

  // Push to this browser. POST, not DELETE, for the ones that carry a body.
  router.post('/alerts/push', requireSuperAdmin, async (req, res) => {
    try {
      const { isAllowedPushEndpoint } = require('../utils/pushNotifications');
      const sub = req.body?.subscription || {};
      const endpoint = String(sub.endpoint || '');
      const p256dh = String(sub.keys?.p256dh || '');
      const auth = String(sub.keys?.auth || '');
      if (!isAllowedPushEndpoint(endpoint) || !p256dh || !auth || endpoint.length > 2000 || p256dh.length > 200 || auth.length > 100) {
        return res.status(400).json({ message: 'Not a browser push subscription' });
      }
      await prisma.superadminPushSubscription.upsert({
        where: { endpoint },
        create: { endpoint, p256dh, auth },
        update: { p256dh, auth },
      });
      res.json({ subscribed: true });
    } catch (e) {
      console.error('[Superadmin] Failed to save push subscription:', e?.message);
      res.status(500).json({ message: 'Failed to turn on push' });
    }
  });

  router.post('/alerts/push/status', requireSuperAdmin, async (req, res) => {
    try {
      const endpoint = String(req.body?.endpoint || '');
      const row = endpoint ? await prisma.superadminPushSubscription.findUnique({ where: { endpoint } }) : null;
      res.json({ subscribed: !!row });
    } catch {
      res.json({ subscribed: false });
    }
  });

  router.post('/alerts/push/remove', requireSuperAdmin, async (req, res) => {
    try {
      const endpoint = String(req.body?.endpoint || '');
      if (endpoint) await prisma.superadminPushSubscription.deleteMany({ where: { endpoint } });
      res.json({ subscribed: false });
    } catch (e) {
      console.error('[Superadmin] Failed to remove push subscription:', e?.message);
      res.status(500).json({ message: 'Failed to turn off push' });
    }
  });

  // GET /signins - sign-ins to this page, newest first. Addresses were cut
  // short before they were saved.
  router.get('/signins', requireSuperAdmin, async (req, res) => {
    try {
      const rows = await prisma.superadminSignin.findMany({ orderBy: { lastAt: 'desc' }, take: 100 });
      res.json({
        entries: rows.map((r) => ({
          id: r.id, ok: r.ok, count: r.count, address: r.address, browser: r.browser,
          firstAt: r.firstAt, lastAt: r.lastAt, current: !!req.superadminSid && r.id === req.superadminSid,
        })),
      });
    } catch (e) {
      console.error('[Superadmin] Failed to load panel sign-ins:', e?.message);
      res.status(500).json({ message: 'Failed to load panel sign-ins' });
    }
  });

  async function logAction(action, targetAccountId, targetAccountUuid, bulk = false) {
    try {
      await prisma.superadminAuditLog.create({
        data: { action, targetAccountId, targetAccountUuid: targetAccountUuid || null, bulk },
      });
    } catch (e) {
      // Never let audit logging itself block or fail the real action.
      console.error('[Superadmin] Failed to write audit log entry:', e?.message);
    }
  }

  router.post('/accounts/:id/disable', requireSuperAdmin, async (req, res) => {
    try {
      const target = await prisma.appAccount.findUnique({ where: { id: req.params.id }, select: { disabled: true, uuid: true } });
      if (!target) return res.status(404).json({ message: 'Account not found' });
      // Not a hard block - operator access (this panel) is architecturally
      // separate from tenant accounts and can never be locked out by this,
      // even at zero enabled tenants. This is purely a "did you mean to do
      // that" guard so disabling every tenant isn't a silent one-click
      // accident; passing confirm=true (the UI does this on a second click)
      // proceeds anyway.
      if (!target.disabled && req.query.confirm !== 'true') {
        const enabledCount = await prisma.appAccount.count({ where: { disabled: false } });
        if (enabledCount <= 1) {
          return res.status(409).json({
            message: 'This is the last enabled account. Disabling it will leave none active - resubmit with confirm=true to proceed anyway.',
            requiresConfirmation: true,
          });
        }
      }
      const account = await prisma.appAccount.update({ where: { id: req.params.id }, data: { disabled: true } });
      await logAction('disable', account.id, target.uuid);
      res.json({ id: account.id, disabled: true });
    } catch (e) {
      res.status(404).json({ message: 'Account not found' });
    }
  });

  router.post('/accounts/:id/enable', requireSuperAdmin, async (req, res) => {
    try {
      const account = await prisma.appAccount.update({ where: { id: req.params.id }, data: { disabled: false } });
      await logAction('enable', account.id, account.uuid);
      res.json({ id: account.id, disabled: false });
    } catch (e) {
      res.status(404).json({ message: 'Account not found' });
    }
  });

  // Shared by the single-account DELETE route and bulk-delete below (and,
  // via the extracted utility, by Settings' self-service delete too - see
  // server/utils/accountDeletion.js for the actual cascade/table list).
  // This wrapper just adds the operator audit-log entry on top.
  const { deleteAccountCascade: cascadeDeleteAccount } = require('../utils/accountDeletion');
  async function deleteAccountCascade(accountId, bulk = false) {
    const existing = await cascadeDeleteAccount(prisma, accountId);
    await logAction('delete', existing.id, existing.uuid, bulk);
  }

  // DELETE /accounts/:id - irreversible.
  router.delete('/accounts/:id', requireSuperAdmin, async (req, res) => {
    try {
      await deleteAccountCascade(req.params.id, false);
      res.json({ deleted: true, id: req.params.id });
    } catch (e) {
      if (e.notFound) return res.status(404).json({ message: 'Account not found' });
      console.error('[Superadmin] Failed to delete account:', e?.message);
      res.status(500).json({ message: 'Failed to delete account', error: publicMessage(e, 'Failed to delete account') });
    }
  });

  // Bulk variants - each id validated/parsed the same way; a normalized
  // string array, capped generously against an accidental huge payload.
  function parseBulkIds(req, res) {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : null;
    if (!ids || ids.length === 0) {
      res.status(400).json({ message: 'ids must be a non-empty array' });
      return null;
    }
    if (ids.length > 200) {
      res.status(400).json({ message: 'Too many accounts in one request (max 200)' });
      return null;
    }
    return [...new Set(ids)];
  }

  router.post('/accounts/bulk-disable', requireSuperAdmin, async (req, res) => {
    const ids = parseBulkIds(req, res);
    if (!ids) return;
    try {
      // Same "don't silently disable every account" guard as the single-
      // account route, just checked against the WHOLE selection at once:
      // would disabling every id here leave zero enabled accounts overall?
      if (req.query.confirm !== 'true') {
        const stillEnabledAfter = await prisma.appAccount.count({ where: { disabled: false, id: { notIn: ids } } });
        if (stillEnabledAfter === 0) {
          return res.status(409).json({
            message: 'This would disable every remaining enabled account - resubmit with confirm=true to proceed anyway.',
            requiresConfirmation: true,
          });
        }
      }
      const targets = await prisma.appAccount.findMany({ where: { id: { in: ids } }, select: { id: true, uuid: true } });
      const result = await prisma.appAccount.updateMany({ where: { id: { in: ids } }, data: { disabled: true } });
      await Promise.all(targets.map((t) => logAction('disable', t.id, t.uuid, true)));
      res.json({ disabled: result.count });
    } catch (e) {
      console.error('[Superadmin] Bulk disable failed:', e?.message);
      res.status(500).json({ message: 'Bulk disable failed' });
    }
  });

  router.post('/accounts/bulk-enable', requireSuperAdmin, async (req, res) => {
    const ids = parseBulkIds(req, res);
    if (!ids) return;
    try {
      const targets = await prisma.appAccount.findMany({ where: { id: { in: ids } }, select: { id: true, uuid: true } });
      const result = await prisma.appAccount.updateMany({ where: { id: { in: ids } }, data: { disabled: false } });
      await Promise.all(targets.map((t) => logAction('enable', t.id, t.uuid, true)));
      res.json({ enabled: result.count });
    } catch (e) {
      console.error('[Superadmin] Bulk enable failed:', e?.message);
      res.status(500).json({ message: 'Bulk enable failed' });
    }
  });

  // POST /accounts/broadcast - a one-time in-app notice from the operator,
  // e.g. a maintenance window or feature announcement. Rides the exact same
  // delivery pipeline every other notification here uses (persistent bell +
  // Web Push where a device has subscribed) rather than inventing a second
  // one - the only difference from notifyPushForType's usual per-type calls
  // is that a broadcast reaches every targeted account unconditionally,
  // since there's no per-account "notifyOnAnnouncement" toggle for an
  // operator-initiated message to be gated behind. { title, body, ids?:
  // string[] } - omit ids (or pass all: true) to reach every account.
  router.post('/accounts/broadcast', requireSuperAdmin, async (req, res) => {
    try {
      const title = String(req.body?.title || '').trim();
      const body = String(req.body?.body || '').trim();
      if (!title) return res.status(400).json({ message: 'title is required' });
      if (title.length > 120) return res.status(400).json({ message: 'title is too long (max 120 characters)' });
      if (body.length > 500) return res.status(400).json({ message: 'body is too long (max 500 characters)' });

      let targetIds;
      if (req.body?.all === true) {
        const all = await prisma.appAccount.findMany({ where: { disabled: false }, select: { id: true } });
        targetIds = all.map((a) => a.id);
      } else {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : null;
        if (!ids || ids.length === 0) return res.status(400).json({ message: 'ids must be a non-empty array, or pass all: true' });
        if (ids.length > 500) return res.status(400).json({ message: 'Too many accounts in one request (max 500)' });
        targetIds = [...new Set(ids)];
      }
      if (targetIds.length === 0) return res.status(400).json({ message: 'No accounts to notify' });

      const { createNotification } = require('../utils/notificationStore');
      const { sendPushToAccount } = require('../utils/pushNotifications');
      const payload = { title, body, icon: '/android-chrome-192x192.png' };
      const results = await Promise.all(targetIds.map(async (accountId) => {
        await createNotification(prisma, accountId, { type: 'announcement', title, body }).catch(() => null);
        const push = await sendPushToAccount(prisma, accountId, payload).catch(() => ({ sent: 0 }));
        return push.sent > 0;
      }));
      res.json({ notified: targetIds.length, pushed: results.filter(Boolean).length });
    } catch (e) {
      console.error('[Superadmin] Broadcast failed:', e?.message);
      res.status(500).json({ message: 'Broadcast failed' });
    }
  });

  // GET/PUT /db-maintenance - scheduled VACUUM settings. Instance-level (one
  // shared SQLite file, not per-account), so this lives under Superadmin
  // rather than any tenant's own Settings. VACUUM-only, deliberately no data
  // pruning here - see dbMaintenance.js's own comment on why.
  router.get('/db-maintenance', requireSuperAdmin, async (req, res) => {
    try {
      const { getSettings, getDbFilePath } = require('../utils/dbMaintenance');
      if (!getDbFilePath()) return res.json({ supported: false });
      res.json({ supported: true, settings: getSettings() });
    } catch (e) {
      console.error('[Superadmin] Failed to load DB maintenance settings:', e?.message);
      res.status(500).json({ message: 'Failed to load DB maintenance settings' });
    }
  });

  router.put('/db-maintenance', requireSuperAdmin, async (req, res) => {
    try {
      const { saveSettings, getDbFilePath } = require('../utils/dbMaintenance');
      if (!getDbFilePath()) return res.status(400).json({ message: 'Not applicable outside private/SQLite mode' });
      const body = req.body || {};
      const patch = {};
      if ('vacuumEnabled' in body) patch.vacuumEnabled = !!body.vacuumEnabled;
      const settings = saveSettings(patch);
      res.json({ settings });
    } catch (e) {
      console.error('[Superadmin] Failed to update DB maintenance settings:', e?.message);
      res.status(500).json({ message: 'Failed to update DB maintenance settings' });
    }
  });

  router.post('/db-maintenance/vacuum', requireSuperAdmin, async (req, res) => {
    try {
      const { runVacuum, getDbFilePath } = require('../utils/dbMaintenance');
      if (!getDbFilePath()) return res.status(400).json({ message: 'Not applicable outside private/SQLite mode' });
      const result = await runVacuum(prisma);
      res.json({ ok: true, ...result });
    } catch (e) {
      console.error('[Superadmin] VACUUM failed:', e?.message);
      res.status(500).json({ message: 'VACUUM failed' });
    }
  });

  // POST not DELETE - a bulk delete needs a body (the id list), which DELETE
  // requests can carry but many proxies/clients handle unreliably.
  router.post('/accounts/bulk-delete', requireSuperAdmin, async (req, res) => {
    const ids = parseBulkIds(req, res);
    if (!ids) return;
    let deleted = 0;
    const failed = [];
    // Sequential, not Promise.all - each account's own cascade is already a
    // multi-table transaction; running many of those concurrently against
    // the same connection pool risks exhausting it for no real benefit here
    // (this is an infrequent operator action, not a hot path).
    for (const id of ids) {
      try {
        await deleteAccountCascade(id, true);
        deleted++;
      } catch (e) {
        failed.push(id);
      }
    }
    res.json({ deleted, failed });
  });

  return router;
};
