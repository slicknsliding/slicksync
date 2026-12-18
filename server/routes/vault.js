const express = require('express');
const { runCheck, effectiveTestType, storableExpiry, END_DATE_FROM_SERVICE } = require('../utils/vaultCheckers');
const { cleanDashboardUrl, vaultFieldProblem, normalizeCostCycle, billingRulePatch } = require('../utils/vaultFields');
const { renewedFrom } = require('../utils/vaultRenewal');
const { INSTANCE_TYPE } = require('../utils/config');
const vaultAccess = require('../utils/vaultAccess');

const CATEGORIES = [
  'debrid', 'usenet_provider', 'usenet_indexer', 'stremio', 'nuvio',
  'metadata', 'ai', 'vpn', 'iptv', 'aiostreams', 'jellyfin', 'note', 'custom'
];

// Kinds that hold a single key an addon's settings can take (not logins, playlists or notes).
const KEY_CATEGORIES = ['debrid', 'usenet_indexer', 'metadata', 'ai', 'custom'];

module.exports = ({ prisma, getAccountId, encrypt, decrypt }) => {
  const router = express.Router();

  // GET /api/vault - list entries (secrets never included in list view)
  router.get('/', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const { category } = req.query;
      const entries = await prisma.vaultEntry.findMany({
        where: { accountId, ...(category ? { category } : {}) },
        orderBy: [{ position: 'asc' }, { updatedAt: 'desc' }],
      });

      const counts = {};
      const all = await prisma.vaultEntry.findMany({ where: { accountId }, select: { category: true } });
      for (const c of CATEGORIES) counts[c] = 0;
      for (const e of all) counts[e.category] = (counts[e.category] || 0) + 1;

      // Currency is an account-level display preference (stored in the same
      // AppAccount.sync blob as accountTimezone), returned here so the Vault's
      // cost summary can format without a second round-trip.
      let currency = 'USD';
      try {
        const acc = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } });
        let cfg = acc?.sync;
        if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = null; } }
        if (cfg && typeof cfg === 'object' && typeof cfg.vaultCurrency === 'string' && cfg.vaultCurrency.trim()) {
          currency = cfg.vaultCurrency.trim().toUpperCase();
        }
      } catch {}

      res.json({
        total: all.length,
        categories: counts,
        currency,
        entries: entries.map(e => ({
          id: e.id, name: e.name, category: e.category, provider: e.provider,
          dashboardUrl: e.dashboardUrl, cost: e.cost, costCycle: e.costCycle, expiresAt: e.expiresAt, autoRenew: e.autoRenew, snoozedUntil: e.snoozedUntil, notifyDaysBefore: e.notifyDaysBefore,
          lastCheckedAt: e.lastCheckedAt, lastCheckStatus: e.lastCheckStatus, lastCheckMessage: e.lastCheckMessage,
          isActive: e.isActive, testType: (e.category === 'ai' && e.testType === 'manual') ? 'openai_compatible' : e.testType, secretLabel: e.secretLabel, updatedAt: e.updatedAt,
          position: e.position, autoRemoveEnabled: e.autoRemoveEnabled, autoRemoveAfterDays: e.autoRemoveAfterDays,
          backupEntryId: e.backupEntryId,
        })),
      });
    } catch (error) {
      console.error('Error listing vault entries:', error);
      res.status(500).json({ error: 'Failed to list vault entries' });
    }
  });

  // GET /api/vault/usage-counts - for each entry, how many of this account's
  // addons carry its key inside their address (the same matching the key
  // rotation uses, utils/keyRotation.js). Entries used nowhere, and notes, are
  // left out. Local data only; no key is ever sent back.
  // NOTE: registered before GET /:id, otherwise "usage-counts" is read as an id.
  router.get('/usage-counts', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const { getDecryptedManifestUrl } = require('../utils/encryption');
      const counts = await require('../utils/vaultUsage').usageCounts(prisma, accountId, req, { decrypt, getDecryptedManifestUrl });
      res.json({ counts });
    } catch (error) {
      console.error('Error counting vault key usage:', error);
      res.status(500).json({ error: 'Failed to count where keys are used' });
    }
  });

  // GET /api/vault/key-picker - the keys an addon's Edit config can fill a
  // field from: id, name, kind and the LAST FOUR characters only, so the list
  // can tell two keys of one kind apart. The whole value still comes only from
  // /:id/reveal (counted and recorded there). Account-scoped; keys whose last
  // four would be most of the key show no tail.
  // NOTE: registered before GET /:id, otherwise "key-picker" is read as an id.
  router.get('/key-picker', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entries = await prisma.vaultEntry.findMany({
        where: { accountId, isActive: true, category: { in: KEY_CATEGORIES } },
        orderBy: [{ position: 'asc' }, { updatedAt: 'desc' }],
      });
      res.json({
        entries: entries.map((e) => {
          let tail = '';
          try { const s = decrypt(e.encryptedSecret, req); if (typeof s === 'string' && s.length >= 12) tail = s.slice(-4); } catch {}
          return { id: e.id, name: e.name, category: e.category, provider: e.provider, testType: e.testType, tail };
        }),
      });
    } catch (error) {
      console.error('Error listing vault keys:', error);
      res.status(500).json({ error: 'Failed to list vault keys' });
    }
  });

  // GET /api/vault/:id - detail (secret masked; use /reveal for the real value)
  router.get('/:id', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      const { encryptedSecret, testConfig, ...rest } = entry;
      res.json({ ...rest, testConfig: testConfig ? JSON.parse(testConfig) : null, secretMasked: '••••••••••••••••' });
    } catch (error) {
      console.error('Error fetching vault entry:', error);
      res.status(500).json({ error: 'Failed to fetch vault entry' });
    }
  });

  // POST /api/vault/:id/reveal - decrypt and return the real secret value.
  // POST (not GET) so it goes through the CSRF guard, isn't cached, and never
  // appears in browser history / referer headers / intermediate proxy logs.
  // body.purpose says why, for the key's History: 'copy' (Copy), 'move'
  // (Move to Addons), anything else is Shown. Every one counts toward the
  // show/copy limit (utils/vaultAccess.js).
  router.post('/:id/reveal', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      if (!vaultAccess.takeRevealSlot(accountId)) return res.status(429).json({ error: vaultAccess.LIMIT_MESSAGE });
      let secret;
      try { secret = decrypt(entry.encryptedSecret, req); } catch { return res.status(500).json({ error: 'Failed to decrypt secret' }); }
      const purpose = req.body?.purpose;
      const action = purpose === 'copy' ? 'copied' : purpose === 'move' ? 'moved' : 'shown';
      await vaultAccess.recordVaultAccess(prisma, { accountId, entryId: entry.id, action, req });
      res.json({ secret });
    } catch (error) {
      console.error('Error revealing vault entry:', error);
      res.status(500).json({ error: 'Failed to reveal vault entry' });
    }
  });

  // GET /api/vault/:id/history - each time this key was shown, copied,
  // changed or added, newest first (utils/vaultAccess.js).
  router.get('/:id/history', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId }, select: { id: true } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      res.json({ entries: await vaultAccess.listVaultHistory(prisma, { accountId, entryId: entry.id }) });
    } catch (error) {
      console.error('Error reading vault entry history:', error);
      res.status(500).json({ error: 'Failed to read the history' });
    }
  });

  // GET /api/vault/:id/used-by - the addons (with the groups each is in) and
  // the people's AIOStreams configurations that carry this entry's key.
  // Read-only; the AIOStreams side is cut off after 8 seconds and lists only
  // the configurations that answered in time.
  router.get('/:id/used-by', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      const usage = require('../utils/vaultUsage');
      let plain = null;
      try { plain = decrypt(entry.encryptedSecret, req); } catch { return res.status(500).json({ error: 'Failed to decrypt secret' }); }
      const secret = usage.matchableSecret(entry.category, plain);
      if (!secret) return res.json({ addons: [], aioConfigs: [] });
      const { getDecryptedManifestUrl } = require('../utils/encryption');
      const [addons, aioConfigs] = await Promise.all([
        usage.addonsUsing(prisma, accountId, req, { secret, getDecryptedManifestUrl }),
        usage.aioConfigsUsing(prisma, accountId, { secret, decrypt, timeoutMs: 8000 }).catch(() => []),
      ]);
      res.json({ addons, aioConfigs });
    } catch (error) {
      console.error('Error finding where a vault key is used:', error);
      res.status(500).json({ error: 'Failed to find where this key is used' });
    }
  });

  // POST /api/vault/:id/renewed - "I paid for the next period": moves the end
  // date one period past the later of the current date and today, and ends any
  // snooze. Not for entries whose end date comes from the service itself.
  router.post('/:id/renewed', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      if (entry.costCycle !== 'monthly' && entry.costCycle !== 'yearly') {
        return res.status(400).json({ error: 'Only a monthly or yearly entry has a renewal date to move' });
      }
      if (!entry.expiresAt) return res.status(400).json({ error: 'This entry has no end date yet; set one first' });
      if (END_DATE_FROM_SERVICE.has(effectiveTestType(entry))) {
        return res.status(400).json({ error: 'This service reports its own end date, so the next check will set it' });
      }
      const expiresAt = renewedFrom(entry.expiresAt, entry.costCycle, new Date());
      await prisma.vaultEntry.update({ where: { id: entry.id }, data: { expiresAt, snoozedUntil: null } });
      res.json({ expiresAt: expiresAt.toISOString(), previousExpiresAt: new Date(entry.expiresAt).toISOString() });
    } catch (error) {
      console.error('Error renewing vault entry:', error);
      res.status(500).json({ error: 'Failed to renew vault entry' });
    }
  });

  // POST /api/vault/:id/snooze - silence the expiry-warning alert for this
  // entry for 7 days without dismissing it or touching notifyDaysBefore.
  // Only the expiry warning is snoozed - a check-failure alert (a different
  // signal - something is actually broken right now) still fires normally.
  router.post('/:id/snooze', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      const snoozedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const updated = await prisma.vaultEntry.update({ where: { id: entry.id }, data: { snoozedUntil } });
      res.json(updated);
    } catch (error) {
      console.error('Error snoozing vault entry:', error);
      res.status(500).json({ error: 'Failed to snooze vault entry' });
    }
  });

  // GET /api/vault/:id/usage - live debrid usage (active downloads, premium
  // days left) for a real_debrid/torbox entry. See debridUsage.js's own
  // comment for why this is scoped to just those two fields. Null (not an
  // error) for a non-debrid entry, or if the live call itself fails -
  // Vault's own check status already covers "is this key broken."
  router.get('/:id/usage', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      if (entry.testType !== 'real_debrid' && entry.testType !== 'torbox') {
        return res.json({ usage: null });
      }
      // No failover here on purpose: this reports the usage OF THIS ENTRY,
      // shown on this entry's own card. Quietly answering with the backup
      // account's figures would label one account's numbers with another
      // account's name - worse than showing nothing.
      let secret;
      try { secret = decrypt(entry.encryptedSecret, req); } catch { return res.json({ usage: null }); }
      const { fetchDebridUsage } = require('../utils/debridUsage');
      const usage = await fetchDebridUsage(entry.testType, secret);
      res.json({ usage });
    } catch (error) {
      console.error('Error fetching vault entry usage:', error);
      res.status(500).json({ error: 'Failed to fetch usage' });
    }
  });

  // POST /api/vault - create entry
  router.post('/', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const {
        name, category, provider, secretLabel, secret,
        testType, testConfig, dashboardUrl, cost, costCycle, expiresAt, notifyDaysBefore, autoRenew,
      } = req.body || {};

      if (!name || !category || !secret) {
        return res.status(400).json({ error: 'name, category, and secret are required' });
      }
      if (!CATEGORIES.includes(category)) {
        return res.status(400).json({ error: `category must be one of: ${CATEGORIES.join(', ')}` });
      }
      if (typeof name !== 'string' || typeof secret !== 'string') {
        return res.status(400).json({ error: 'name and secret must be text' });
      }
      if (provider !== undefined && provider !== null && typeof provider !== 'string') {
        return res.status(400).json({ error: 'provider must be text' });
      }
      const cleanUrl = cleanDashboardUrl(dashboardUrl);
      if (cleanUrl === null) return res.status(400).json({ error: 'dashboardUrl must be an http or https address' });
      const fieldProblem = vaultFieldProblem(req.body || {});
      if (fieldProblem) return res.status(400).json({ error: fieldProblem });

      const maxPositionEntry = await prisma.vaultEntry.findFirst({
        where: { accountId, category },
        orderBy: { position: 'desc' },
        select: { position: true },
      });
      const nextPosition = (maxPositionEntry?.position ?? -1) + 1;

      const data = {
        accountId,
        name,
        category,
        provider: provider || null,
        secretLabel: secretLabel || 'API Key',
        encryptedSecret: encrypt(secret, req),
        testType: testType || 'manual',
        testConfig: testConfig ? JSON.stringify(testConfig) : null,
        dashboardUrl: cleanUrl || null,
        cost: typeof cost === 'number' && cost >= 0 ? cost : null,
        costCycle: normalizeCostCycle(costCycle),
        autoRenew: autoRenew === true,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        notifyDaysBefore: typeof notifyDaysBefore === 'number' ? notifyDaysBefore : 3,
        position: nextPosition,
      };
      // Notes, one-time and free entries carry no date, check or renewal.
      Object.assign(data, billingRulePatch(data));
      const entry = await prisma.vaultEntry.create({ data });

      await vaultAccess.recordVaultAccess(prisma, { accountId, entryId: entry.id, action: 'added', req });
      res.status(201).json({ id: entry.id, name: entry.name });
    } catch (error) {
      console.error('Error creating vault entry:', error);
      res.status(500).json({ error: 'Failed to create vault entry' });
    }
  });

  // PUT /api/vault/reorder - persist drag-and-drop order within a single category
  // body: { category, orderedIds: string[] }
  // NOTE: must be registered before PUT /:id, otherwise Express matches "reorder"
  // as the :id parameter and this handler never gets reached.
  router.put('/reorder', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const { category, orderedIds } = req.body || {};

      if (!category || !Array.isArray(orderedIds) || orderedIds.length === 0) {
        return res.status(400).json({ error: 'category and orderedIds are required' });
      }

      // Confirm every id actually belongs to this account + category before touching anything
      const existing = await prisma.vaultEntry.findMany({
        where: { id: { in: orderedIds }, accountId, category },
        select: { id: true },
      });
      if (existing.length !== orderedIds.length) {
        return res.status(400).json({ error: 'One or more entries do not belong to this account/category' });
      }

      await Promise.all(
        orderedIds.map((id, index) =>
          prisma.vaultEntry.update({ where: { id }, data: { position: index } })
        )
      );

      res.json({ success: true });
    } catch (error) {
      console.error('Error reordering vault entries:', error);
      res.status(500).json({ error: 'Failed to reorder vault entries' });
    }
  });

  // PUT /api/vault/:id - update (secret optional; omit to leave unchanged)
  router.put('/:id', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const existing = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!existing) return res.status(404).json({ error: 'Vault entry not found' });

      const {
        name, category, provider, secretLabel, secret,
        testType, testConfig, dashboardUrl, cost, costCycle, expiresAt, notifyDaysBefore, isActive, healthIgnored,
        autoRemoveEnabled, autoRemoveAfterDays, backupEntryId, autoRenew,
      } = req.body || {};

      if (category && !CATEGORIES.includes(category)) {
        return res.status(400).json({ error: `category must be one of: ${CATEGORIES.join(', ')}` });
      }

      // Wrong types are the caller's mistake (400), not a server error.
      if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
        return res.status(400).json({ error: 'name must be non-empty text' });
      }
      if (provider !== undefined && provider !== null && typeof provider !== 'string') {
        return res.status(400).json({ error: 'provider must be text' });
      }
      const fieldProblem = vaultFieldProblem(req.body || {});
      if (fieldProblem) return res.status(400).json({ error: fieldProblem });
      const cleanUrl = dashboardUrl === undefined ? undefined : cleanDashboardUrl(dashboardUrl);
      if (cleanUrl === null) return res.status(400).json({ error: 'dashboardUrl must be an http or https address' });

      const data = {};
      if (name !== undefined) data.name = name;
      if (category !== undefined) data.category = category;
      if (provider !== undefined) data.provider = provider;
      if (secretLabel !== undefined) data.secretLabel = secretLabel;
      if (secret) data.encryptedSecret = encrypt(secret, req);
      if (testType !== undefined) data.testType = testType;
      if (testConfig !== undefined) data.testConfig = testConfig ? JSON.stringify(testConfig) : null;
      if (cleanUrl !== undefined) data.dashboardUrl = cleanUrl || null;
      if (cost !== undefined) data.cost = typeof cost === 'number' && cost >= 0 ? cost : null;
      if (costCycle !== undefined) data.costCycle = normalizeCostCycle(costCycle);
      if (autoRenew !== undefined) data.autoRenew = autoRenew === true;
      if (expiresAt !== undefined) data.expiresAt = expiresAt ? new Date(expiresAt) : null;
      if (notifyDaysBefore !== undefined) data.notifyDaysBefore = notifyDaysBefore;
      if (isActive !== undefined) data.isActive = isActive;
      if (healthIgnored !== undefined) data.healthIgnored = !!healthIgnored;
      if (autoRemoveEnabled !== undefined) data.autoRemoveEnabled = !!autoRemoveEnabled;
      if (autoRemoveAfterDays !== undefined) data.autoRemoveAfterDays = typeof autoRemoveAfterDays === 'number' && Number.isFinite(autoRemoveAfterDays) && autoRemoveAfterDays >= 1 ? Math.min(Math.floor(autoRemoveAfterDays), 3650) : 7;

      // Failover partner. Guarded rather than trusted: it has to be a real
      // entry on this same account, and an entry cannot back up itself
      // (which would make resolveVaultEntry a no-op that merely looks
      // configured). Empty string clears it.
      if (backupEntryId !== undefined) {
        if (!backupEntryId) {
          data.backupEntryId = null;
        } else if (backupEntryId === existing.id) {
          return res.status(400).json({ error: 'An entry cannot be its own backup' });
        } else {
          const backup = await prisma.vaultEntry.findFirst({ where: { id: backupEntryId, accountId } });
          if (!backup) return res.status(400).json({ error: 'Backup entry not found' });
          data.backupEntryId = backup.id;
        }
      }

      // Judge the entry as it will be after this save: notes, one-time and free
      // entries carry no date, check or renewal, and only monthly/yearly renew.
      Object.assign(data, billingRulePatch({
        category: data.category ?? existing.category,
        costCycle: data.costCycle ?? existing.costCycle,
        autoRenew: data.autoRenew ?? existing.autoRenew,
        expiresAt: data.expiresAt !== undefined ? data.expiresAt : existing.expiresAt,
        cost: data.cost !== undefined ? data.cost : existing.cost,
      }));

      // Captured BEFORE the update overwrites it - the whole point of
      // rotation propagation is knowing what the old value was.
      let oldSecret = null;
      if (secret) {
        try { oldSecret = decrypt(existing.encryptedSecret, req); } catch { oldSecret = null; }
      }

      // An IPTV login is three parts (server, username, password); any of them
      // changing is a new login for the AIOStreams setups that carry it.
      let iptvBefore = null;
      if ((category || existing.category) === 'iptv' && existing.category === 'iptv') {
        let password = oldSecret;
        if (password === null) { try { password = decrypt(existing.encryptedSecret, req); } catch { password = null; } }
        let cfg = {};
        try { cfg = existing.testConfig ? JSON.parse(existing.testConfig) : {}; } catch {}
        iptvBefore = { server: cfg.url || '', username: existing.provider || '', password: password || '' };
      }

      // A new check address is where the key goes at the next check, so it is
      // held to the show/copy limit and gets its own line in History.
      const movedTo = testConfig !== undefined ? vaultAccess.newCheckAddress(existing.testConfig, testConfig) : null;
      if (movedTo && !vaultAccess.takeRevealSlot(accountId)) return res.status(429).json({ error: vaultAccess.ADDRESS_LIMIT_MESSAGE });

      await prisma.vaultEntry.update({ where: { id: existing.id }, data });
      if (movedTo) {
        await vaultAccess.recordVaultAccess(prisma, { accountId, entryId: existing.id, action: 'address', req, result: movedTo.host });
      }
      if (secret && oldSecret !== secret) {
        await vaultAccess.recordVaultAccess(prisma, { accountId, entryId: existing.id, action: 'changed', req });
      }

      // Key-rotation propagation - opt-in per account (keyRotationPropagation
      // in Settings, OFF by default). When the secret actually changed, find
      // every addon config embedding the old value, rewrite it, and re-sync
      // the users carrying those addons. See utils/keyRotation.js for the
      // safety rules. A propagation failure never fails this save - the new
      // secret is already stored.
      let rotation = null;
      if (secret && oldSecret && oldSecret !== secret) {
        try {
          // Always on - the opt-in toggle was removed at the user's own
          // call after living for one day. The mechanism is conservative
          // enough not to need one: it only ever rewrites exact matches of
          // the OLD secret (12-char minimum, base64 round-trip verified),
          // no-ops when nothing embeds it, and reports loudly via the save
          // response and a notification. The one side effect - re-syncing
          // affected users - is strictly better than leaving them on a key
          // that just stopped existing.
          {
            const { propagateSecretRotation } = require('../utils/keyRotation');
            const { getDecryptedManifestUrl } = require('../utils/encryption');
            const { manifestUrlHmac } = require('../utils/hashing');
            rotation = await propagateSecretRotation(prisma, req, { encrypt, decrypt, getDecryptedManifestUrl, manifestUrlHmac }, {
              accountId, oldSecret, newSecret: secret,
            });
            const aioUpdated = rotation.aioConfigsUpdated || [];
            if (rotation.addonsUpdated.length > 0 || aioUpdated.length > 0) {
              const { createNotification } = require('../utils/notificationStore');
              const parts = [];
              if (rotation.addonsUpdated.length > 0) parts.push(`Updated ${rotation.addonsUpdated.length} addon(s) (${rotation.addonsUpdated.map(a => a.name).join(', ')}) and re-synced ${rotation.usersSynced} user(s)${rotation.userFailures.length ? `; ${rotation.userFailures.length} sync failure(s)` : ''}`);
              if (aioUpdated.length > 0) parts.push(`updated the key in ${aioUpdated.length} AIOStreams setup(s) (${aioUpdated.map(a => a.username).join(', ')})`);
              await createNotification(prisma, accountId, {
                type: 'task',
                title: `Key rotation: "${existing.name}" propagated`,
                body: `${(() => { const t = parts.join('; '); return t.charAt(0).toUpperCase() + t.slice(1); })()}${(rotation.aioConfigFailures || []).length ? `; ${rotation.aioConfigFailures.length} AIOStreams setup(s) couldn't be reached` : ''}.`,
              }).catch(() => {});
            }
          }
        } catch (e) {
          console.warn('[Vault] Rotation propagation failed (save itself succeeded):', e?.message);
        }
      }

      // IPTV logins inside AIOStreams setups of people who switched it on.
      let iptv = null;
      if (iptvBefore) {
        try {
          const after = {
            server: testConfig !== undefined ? (testConfig?.url || '') : iptvBefore.server,
            username: provider !== undefined ? (provider || '') : iptvBefore.username,
            password: secret || iptvBefore.password,
          };
          const { rotateIptvInAioConfigs } = require('../utils/aioServiceKeys');
          iptv = await rotateIptvInAioConfigs(prisma, decrypt, { accountId, before: iptvBefore, after });
          if (iptv.updated.length || iptv.failed.length) {
            const { createNotification } = require('../utils/notificationStore');
            const parts = [];
            if (iptv.updated.length) parts.push(`Updated the login in ${iptv.updated.length} AIOStreams setup(s) (${iptv.updated.map(a => a.username).join(', ')})`);
            if (iptv.failed.length) parts.push(`${iptv.failed.length} AIOStreams setup(s) couldn't be updated (${iptv.failed.map(a => a.username).join(', ')}) - AIOStreams may have turned the new login down`);
            await createNotification(prisma, accountId, {
              type: 'task',
              title: `IPTV login: "${existing.name}" changed`,
              body: `${parts.join('; ')}.`,
            }).catch(() => {});
          }
        } catch (e) {
          console.warn('[Vault] IPTV login update failed (save itself succeeded):', e?.message);
        }
      }

      res.json({ success: true, rotation, iptv });
    } catch (error) {
      console.error('Error updating vault entry:', error);
      res.status(500).json({ error: 'Failed to update vault entry' });
    }
  });

  // DELETE /api/vault/:id
  router.delete('/:id', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const existing = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!existing) return res.status(404).json({ error: 'Vault entry not found' });
      // Into the Trash first (30-day undo, ciphertext archived as-is).
      const held = await require('../utils/trash').archiveVaultDelete(prisma, accountId, existing.id);
      await prisma.vaultEntry.delete({ where: { id: existing.id } });
      res.json({ success: true, trashId: held?.id || null });
    } catch (error) {
      console.error('Error deleting vault entry:', error);
      res.status(500).json({ error: 'Failed to delete vault entry' });
    }
  });

  // POST /api/vault/:id/test - run the active-check now. A Test sends the key
  // out, so it is listed in the key's History with its result and counts toward
  // the same show/copy limit (utils/vaultAccess.js). SlickSync's own scheduled
  // checks do neither.
  router.post('/:id/test', async (req, res) => {
    try {
      const accountId = getAccountId(req) || 'default';
      const entry = await prisma.vaultEntry.findFirst({ where: { id: req.params.id, accountId } });
      if (!entry) return res.status(404).json({ error: 'Vault entry not found' });
      if (entry.category === 'note') return res.json({ ok: null, message: 'Notes are not checked', checkedAt: new Date() });
      if (!vaultAccess.takeRevealSlot(accountId)) return res.status(429).json({ error: vaultAccess.LIMIT_MESSAGE });

      let secret;
      try { secret = decrypt(entry.encryptedSecret, req); } catch { return res.status(500).json({ error: 'Failed to decrypt secret' }); }
      const config = entry.testConfig ? JSON.parse(entry.testConfig) : {};
      config.identifier = entry.provider || config.identifier; // for stremio_auth/nuvio_auth checkers

      // AI entries created before the openai_compatible checker existed carry
      // testType 'manual' - coerced here (and in the list mapping) so they
      // become checkable without anyone having to re-save the key.
      // Notes are never checked. The shared rule (effectiveTestType) also covers
      // Usenet providers, whose connectivity-only check becomes a real sign-in.
      const result = await runCheck(effectiveTestType(entry), secret, config);
      await vaultAccess.recordVaultAccess(prisma, { accountId, entryId: entry.id, action: 'tested', req, result: vaultAccess.testResultCode(result) });

      const updateData = {
        lastCheckedAt: new Date(),
        lastCheckStatus: result.ok === null ? 'unknown' : (result.ok ? 'ok' : 'error'),
        lastCheckMessage: result.message || null,
      };
      // If the checker discovered a real expiration date (Real-Debrid, TorBox), sync it
      // - unless the entry is paid once or free, which has no end date.
      const foundExpiry = storableExpiry(entry, result);
      if (foundExpiry) updateData.expiresAt = foundExpiry;
      await prisma.vaultEntry.update({ where: { id: entry.id }, data: updateData });

      // This write replaces lastCheckStatus, which is what the scheduled
      // monitor compares against to spot an ok -> error flip. Raise the same
      // alert and automation events here, or a failure found by the Test
      // button would never be announced.
      if (entry.lastCheckStatus === 'ok' && result.ok !== true && result.ok !== null) {
        try {
          const acc = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } });
          let cfg = acc?.sync;
          if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = {}; } }
          const { raiseCheckFailed } = require('../utils/vaultMonitor');
          await raiseCheckFailed({ prisma, accountId, cfg: cfg || {}, entry, result });
        } catch (e) { console.warn('[Vault] failure alert after manual test failed:', e?.message); }
      }

      res.json({ ...result, checkedAt: updateData.lastCheckedAt });
    } catch (error) {
      console.error('Error testing vault entry:', error);
      res.status(500).json({ error: 'Failed to test vault entry' });
    }
  });

  // Vault notification config now lives in the account-wide notification
  // settings (Settings > Notifications, a "Vault notifications" toggle on
  // the same Discord webhook as Activity/Sync/Invite) - see
  // server/routes/settings.js and server/utils/vaultMonitor.js. The former
  // /settings/notifications GET/PUT/test endpoints here were removed with
  // the separate Vault-only notification config they managed.

  // POST /api/vault/backup-now - trigger an immediate backup export (in addition to the nightly schedule)
  router.post('/backup-now', async (req, res) => {
    // A backup writes every account's decrypted secrets into one file - fine
    // on a single-household install, never on an instance serving strangers.
    if (INSTANCE_TYPE === 'public') return res.status(404).json({ error: 'Not available on this instance' });
    try {
      const { performVaultBackupOnce } = require('../utils/vaultBackup');
      await performVaultBackupOnce({ prisma, decrypt });
      res.json({ success: true });
    } catch (error) {
      console.error('Error running manual vault backup:', error);
      res.status(500).json({ error: 'Failed to run backup' });
    }
  });

  return router;
};

module.exports.CATEGORIES = CATEGORIES;
