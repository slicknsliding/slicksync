// Background jobs skip disabled accounts, a re-seed keeps
// every account's slot, log tables are trimmed on Postgres, and the shared
// growth paths (automation text, follow sweep, metrics periods, digest) are bounded.
const test = require('node:test')
const assert = require('node:assert/strict')

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

test('sync scheduler: a re-seed keeps an overdue account in place and skips disabled ones', async (t) => {
  const { scheduleSyncs, clearSyncSchedule } = require('../server/utils/syncScheduler')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-17T12:00:00') })
  const runs = []
  const accounts = [
    { id: 'a1', disabled: false, sync: { enabled: true, frequency: '1h' } },
    { id: 'off', disabled: true, sync: { enabled: true, frequency: '1h' } },
  ]
  const prisma = {
    group: { findMany: async ({ where }) => { runs.push(where.accountId); return [] } },
    appAccount: {
      findMany: async ({ where } = {}) => accounts.filter((a) => !(where && where.disabled === false) || !a.disabled),
      findFirst: async ({ where }) => accounts.find((a) => a.id === where.id) || null,
      findUnique: async ({ where }) => accounts.find((a) => a.id === where.id) || null,
      update: async ({ where }) => { stamped.push(where.id); return {} },
      updateMany: async ({ where }) => { stamped.push(where.id); return { count: 1 } },
    },
  }
  const stamped = []
  const scopedWhere = (req) => ({ accountId: req.appAccountId })
  const seed = () => scheduleSyncs(1, prisma, () => null, scopedWhere, null, null, {}, 'public')
  seed()
  await flush()
  t.mock.timers.tick(59 * 60 * 1000); await flush()
  // Another household saves its settings: clear, then re-seed.
  scheduleSyncs(0, prisma, () => null, scopedWhere, null, null, {}, 'public')
  seed()
  await flush()
  t.mock.timers.tick(2 * 60 * 1000); await flush()
  assert.deepEqual(runs, ['a1'], 'ran at its original time, and the disabled account never ran')
  assert.ok(!stamped.includes('off'), 'and is not recorded as having run')
  // Switched back on with nobody saving any settings since: it syncs again.
  accounts[1].disabled = false
  t.mock.timers.tick(61 * 60 * 1000); await flush()
  assert.ok(runs.includes('off'), 'a household switched back on syncs at its next turn')
  clearSyncSchedule()
})

test('dbMaintenance: Postgres trims run history and health history', async () => {
  const saved = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://slicksync:pw@db.example.com:5432/slicksync'
  delete require.cache[require.resolve('../server/utils/dbMaintenance')]
  const m = require('../server/utils/dbMaintenance')
  const deleted = []
  const prisma = {
    notification: { deleteMany: async () => ({ count: 0 }), groupBy: async () => [] },
    addon: { findMany: async () => [{ id: 'ad1' }] },
    addonHealthHistory: { findMany: async () => [{ checkedAt: new Date(1) }], deleteMany: async (a) => { deleted.push('health'); return { count: 3 } } },
    automationRun: { groupBy: async () => [{ accountId: 'x' }], findMany: async () => [{ createdAt: new Date(1) }], deleteMany: async () => { deleted.push('runs'); return { count: 2 } } },
  }
  try {
    await m.checkAndRun(prisma)
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved
    delete require.cache[require.resolve('../server/utils/dbMaintenance')]
  }
  assert.deepEqual(deleted.sort(), ['health', 'runs'])
})

test('automation: long rule text is refused and stored results are clipped', async () => {
  const { validateRule, runActions } = require('../server/utils/automation/engine')
  const base = { name: 'r', triggerType: 'time.daily', triggerConfig: { hour: 1, minute: 0 }, actions: [{ type: 'notify', config: { title: 't', message: 'x'.repeat(5000) } }] }
  const res = validateRule(base)
  assert.equal(res.ok, false)
  assert.match(res.error, /too long/)
  const registry = require('../server/utils/automation/registry')
  const orig = registry.ACTIONS.notify.run
  registry.ACTIONS.notify.run = async () => 'y'.repeat(5000)
  try {
    const results = await runActions({}, 'a', { actions: JSON.stringify([{ type: 'notify', config: {} }]) }, {})
    assert.ok(results[0].message.length <= 500)
  } finally { registry.ACTIONS.notify.run = orig }
})

test('follows: check-now sweeps only the caller account', async () => {
  const { runFollowSweep } = require('../server/utils/followWatch')
  let where
  const prisma = { followedSubject: { findMany: async (a) => { where = a.where; return [] } } }
  await runFollowSweep(prisma, { accountId: 'mine' })
  assert.equal(where.accountId, 'mine')
  await runFollowSweep(prisma, {})
  assert.equal(where.accountId, undefined)
})

test('metrics: unknown periods share the default entry', () => {
  const c = require('../server/utils/metricsCache')
  c.setCachedMetrics('acc', 'made-up-1', { a: 1 })
  c.getCachedMetrics('acc', 'made-up-2')
  assert.deepEqual(c.recentlyRequestedPeriods('acc', 60000), ['30d'])
  assert.equal(c.normalizePeriod('7d'), '7d')
  // The Metrics page offers 24 Hours: it keeps its own cache entry, never shares 30 days'.
  assert.equal(c.normalizePeriod('24h'), '24h')
  assert.equal(c.normalizePeriod('7d:deep3'), '7d:deep3')
  assert.equal(c.normalizePeriod('zzz:deep3'), '30d:deep3')
  assert.equal(c.normalizePeriod('7d:evil'), '7d')
})

test('digest: stored summary is clipped and the read is bounded', async () => {
  const { queueDigestEntry, sendDueDigests } = require('../server/utils/notificationDigest')
  let created
  await queueDigestEntry({ notificationDigestEntry: { create: async (a) => { created = a.data } } }, 'a', 'automation', 'z'.repeat(50000))
  assert.ok(created.summary.length <= 1000)
  let seen
  const prisma = {
    appAccount: { findMany: async (a) => { seen = a.where; return [] } },
  }
  await sendDueDigests(prisma)
  assert.deepEqual(seen, { disabled: false })
})

test('catalog refresh and vault auto-remove skip switched-off accounts and keep everyone else', async () => {
  // A household's rows can carry no account, and its account row may not exist
  // yet: both are still worked on. Only an account switched off is left out.
  const worked = { lists: [], keys: [] }
  const smart = require('../server/utils/smartCatalogs')
  const listImport = require('../server/utils/listImport')
  const originals = { refresh: smart.refreshSmartCatalog, tmdb: listImport.resolveTmdbKeyForAccount }
  smart.refreshSmartCatalog = async (_p, _a, list) => { worked.lists.push(list.id); return null }
  listImport.resolveTmdbKeyForAccount = async () => null
  const rows = (prefix) => [
    { id: `${prefix}-off`, accountId: 'off' },
    { id: `${prefix}-none`, accountId: null },
    { id: `${prefix}-default`, accountId: 'default' },
  ]
  const prisma = {
    appAccount: { findMany: async (a) => (a.where.disabled === true ? [{ id: 'off' }] : []) },
    customList: { findMany: async () => rows('list').map((r) => ({ ...r, autoRefresh: true, smartRuleJson: '{}' })), update: async () => ({}) },
    vaultEntry: { findMany: async () => rows('key').map((r) => ({ ...r, encryptedSecret: 'x' })) },
  }
  try {
    await require('../server/utils/catalogAutoRefresh').runCatalogAutoRefresh(prisma)
    await require('../server/utils/debridAutoRemove').runDebridAutoRemove(prisma, (_v, req) => { worked.keys.push(req.appAccountId); return null })
  } finally {
    smart.refreshSmartCatalog = originals.refresh
    listImport.resolveTmdbKeyForAccount = originals.tmdb
  }
  assert.deepEqual(worked.lists, ['list-none', 'list-default'])
  assert.deepEqual(worked.keys, [null, 'default'])
})
