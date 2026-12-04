// A key found failing is rechecked quickly (5, 10, 20, 40, 80, then every 2
// hours) for up to 24 hours, then left to the normal schedule. API keys only:
// sign-ins and debrid / usenet provider credentials are never hammered.
// Made-up keys and addresses only.
const test = require('node:test')
const assert = require('node:assert/strict')
const monitor = require('../server/utils/vaultMonitor')
const { CHECKERS } = require('../server/utils/vaultCheckers')
const { checkAndPersistAccountKeys } = require('../server/utils/metadataKeyHealth')

const { rechecks, recheckGapMs } = monitor._test
const MIN = 60 * 1000
const realFetch = globalThis.fetch

const settle = () => new Promise((resolve) => setImmediate(resolve))
// Moves the clock a minute at a time: the next try is only scheduled once the
// previous one has finished, so one big jump would fire only the first.
async function tick(t, ms) {
  for (let left = ms; left > 0; left -= MIN) { t.mock.timers.tick(Math.min(MIN, left)); await settle() }
}
function clock(t) { t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }) }
function clean(t) { t.after(() => { for (const k of [...rechecks.keys()]) monitor.cancelRecheck(k); globalThis.fetch = realFetch }) }

test('the gaps grow 5, 10, 20, 40, 80 minutes and stay at 2 hours', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map((s) => recheckGapMs(s) / MIN), [5, 10, 20, 40, 80, 120, 120, 120])
})

test('a failing recheck keeps going on the growing gaps and stops 24 hours after the first failure', async (t) => {
  clock(t); clean(t)
  const at = []
  monitor.startRecheck('a:vault:1', async () => { at.push(Date.now() / MIN); return 'fail' })
  await tick(t, 24 * 60 * MIN + 10 * MIN)
  assert.deepEqual(at.slice(0, 6), [5, 15, 35, 75, 155, 275])
  assert.ok(at.every((m) => m <= 24 * 60), 'no try after the 24 hours')
  assert.ok(at.length > 6)
  assert.equal(rechecks.has('a:vault:1'), false, 'the chain is gone')
  const n = at.length
  await tick(t, 6 * 60 * MIN)
  assert.equal(at.length, n, 'nothing runs after the window')
})

test('a busy answer is no answer: the same gap is tried again', async (t) => {
  clock(t); clean(t)
  const answers = ['transient', 'transient', 'fail', 'fail']
  const at = []
  monitor.startRecheck('a:vault:1', async () => { at.push(Date.now() / MIN); return answers[at.length - 1] || 'transient' })
  await tick(t, 40 * MIN)
  // 5 (busy) -> 10 (busy) -> 15 (fail, next gap 10) -> 25 (fail, next gap 20) -> 45
  assert.deepEqual(at, [5, 10, 15, 25])
  assert.equal(rechecks.get('a:vault:1').step, 2)
})

test('a pass ends the chain', async (t) => {
  clock(t); clean(t)
  let runs = 0
  monitor.startRecheck('a:vault:1', async () => { runs++; return runs === 2 ? 'pass' : 'fail' })
  await tick(t, 3 * 60 * MIN)
  assert.equal(runs, 2)
  assert.equal(rechecks.has('a:vault:1'), false)
})

test('only one chain runs per key, and accounts stay separate', async (t) => {
  clock(t); clean(t)
  assert.equal(monitor.startRecheck(monitor.recheckKey('acc-1', 'vault', 'e1'), async () => 'fail'), true)
  assert.equal(monitor.startRecheck(monitor.recheckKey('acc-1', 'vault', 'e1'), async () => 'fail'), false)
  assert.equal(monitor.startRecheck(monitor.recheckKey('acc-2', 'vault', 'e1'), async () => 'fail'), true)
  monitor.cancelVaultRecheck('acc-1', 'e1')
  assert.equal(rechecks.has(monitor.recheckKey('acc-1', 'vault', 'e1')), false)
  assert.equal(rechecks.has(monitor.recheckKey('acc-2', 'vault', 'e1')), true)
})

test('cancelling while a check is in flight stops the next try', async (t) => {
  clock(t); clean(t)
  let runs = 0
  let release
  monitor.startRecheck(monitor.recheckKey('acc-1', 'vault', 'e1'), () => { runs++; return new Promise((r) => { release = () => r('fail') }) }, { entryId: 'e1' })
  await tick(t, 5 * MIN)
  assert.equal(runs, 1)
  monitor.cancelVaultRecheck('acc-1', 'e1')
  release(); await settle()
  await tick(t, 3 * 60 * MIN)
  assert.equal(runs, 1)
})

test('only API-key checks are fast-rechecked; sign-ins and provider credentials never', () => {
  const allowed = [...monitor.FAST_RECHECK_TYPES].sort()
  assert.deepEqual(allowed, ['generic_http', 'mdblist_key', 'newznab_caps', 'omdb_key', 'openai_compatible', 'rpdb_key', 'tmdb_key'])
  const never = ['stremio_auth', 'nuvio_auth', 'jellyfin_auth', 'aiostreams_config', 'real_debrid', 'torbox', 'alldebrid', 'premiumize', 'debrid_link', 'nntp_auth', 'tcp_reachability', 'xtream_auth', 'm3u_playlist']
  for (const type of never) {
    assert.ok(CHECKERS[type], `${type} is a real check type`)
    assert.equal(monitor.FAST_RECHECK_TYPES.has(type), false, type)
    const started = monitor.startVaultRecheck({ prisma: {}, decrypt: () => '', accountId: 'acc-1', entry: { id: `e-${type}`, category: 'custom', testType: type } })
    assert.equal(started, false, `${type} must not start a chain`)
  }
  assert.equal(rechecks.size, 0)
  // Every check type is either allowed or listed as never.
  for (const type of Object.keys(CHECKERS)) assert.ok(allowed.includes(type) || never.includes(type), `${type} was not decided`)
})

// ---- the whole path through a mock account ---------------------------------

function vaultWorld({ status = 'ok', testType = 'tmdb_key', category = 'metadata' } = {}) {
  const entry = {
    id: 'v1', accountId: 'acc-1', name: 'TMDb key', category, provider: 'TMDb', testType, isActive: true,
    encryptedSecret: 'enc-1', testConfig: null, lastCheckStatus: status, lastCheckMessage: null, expiresAt: null,
    costCycle: 'free', backupEntryId: null,
  }
  const account = { id: 'acc-1', sync: JSON.stringify({}) }
  const events = []
  const prisma = {
    appAccount: { findMany: async () => [account], findUnique: async () => account },
    vaultEntry: {
      findMany: async () => [{ ...entry }],
      findFirst: async ({ where }) => (where.id === entry.id && where.isActive === true && entry.isActive ? { ...entry } : null),
      update: async ({ data }) => { Object.assign(entry, data); return entry },
    },
    automationRule: { findMany: async ({ where }) => { events.push(where.triggerType); return [] } },
    notification: { create: async () => ({}) },
  }
  const run = () => monitor.runVaultChecks({ prisma, decrypt: (v) => v, getAccountId: () => 'acc-1' })
  return { entry, prisma, events, run }
}

function tmdbAnswers(t, ref) {
  globalThis.fetch = async () => (ref.ok
    ? new Response(JSON.stringify({ success: true }), { status: 200 })
    : new Response(JSON.stringify({ success: false }), { status: 401 }))
  t.after(() => { globalThis.fetch = realFetch })
}

test('a Vault key that starts failing is rechecked after 5 minutes, and recovers without a second alert', async (t) => {
  clock(t); clean(t)
  const ref = { ok: false }
  tmdbAnswers(t, ref)
  const w = vaultWorld({ status: 'ok' })
  await w.run()
  assert.equal(w.entry.lastCheckStatus, 'error')
  assert.equal(w.events.filter((e) => e === 'vault.check_failed').length, 1, 'one alert from the scheduled check')
  assert.equal(rechecks.size, 1)

  await tick(t, 5 * MIN)
  assert.equal(w.entry.lastCheckStatus, 'error', 'still failing at the first recheck')
  assert.equal(w.events.filter((e) => e === 'vault.check_failed').length, 1, 'no second identical alert')
  assert.equal(rechecks.size, 1)

  ref.ok = true
  await tick(t, 10 * MIN)
  assert.equal(w.entry.lastCheckStatus, 'ok')
  assert.equal(rechecks.size, 0)
})

test('a failure that was already known does not start a new chain on the schedule', async (t) => {
  clock(t); clean(t)
  tmdbAnswers(t, { ok: false })
  const w = vaultWorld({ status: 'error' })
  await w.run()
  assert.equal(rechecks.size, 0)
})

test('a sign-in or debrid entry that fails is not fast-rechecked', async (t) => {
  clock(t); clean(t)
  for (const [testType, category] of [['real_debrid', 'debrid'], ['nuvio_auth', 'nuvio'], ['nntp_auth', 'usenet_provider']]) {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'bad' }), { status: 401 })
    const w = vaultWorld({ status: 'ok', testType, category })
    await w.run()
    assert.equal(rechecks.size, 0, testType)
  }
})

test('deleting or editing the entry ends its recheck', async (t) => {
  clock(t); clean(t)
  const ref = { ok: false }
  tmdbAnswers(t, ref)
  let calls = 0
  const real = globalThis.fetch
  globalThis.fetch = async (...a) => { calls++; return real(...a) }

  const edited = vaultWorld({ status: 'ok' })
  await edited.run()
  assert.equal(rechecks.size, 1)
  const afterScheduled = calls
  edited.entry.encryptedSecret = 'enc-2' // a new key typed in
  await tick(t, 5 * MIN)
  assert.equal(calls, afterScheduled, 'an edited entry is not rechecked')
  assert.equal(rechecks.size, 0)

  const deleted = vaultWorld({ status: 'ok' })
  await deleted.run()
  assert.equal(rechecks.size, 1)
  const afterSecond = calls
  deleted.entry.isActive = false // the lookup no longer finds it
  await tick(t, 5 * MIN)
  assert.equal(calls, afterSecond)
  assert.equal(rechecks.size, 0)
})

test('a busy answer during a Vault recheck changes nothing and keeps the same gap', async (t) => {
  clock(t); clean(t)
  let mode = 'fail'
  globalThis.fetch = async () => (mode === 'busy' ? new Response('{}', { status: 429 }) : new Response('{}', { status: 401 }))
  const w = vaultWorld({ status: 'ok' })
  await w.run()
  assert.equal(w.entry.lastCheckStatus, 'error')
  mode = 'busy'
  const stamp = w.entry.lastCheckMessage
  await tick(t, 5 * MIN)
  assert.equal(w.entry.lastCheckStatus, 'error')
  assert.equal(w.entry.lastCheckMessage, stamp)
  assert.equal(rechecks.get(monitor.recheckKey('acc-1', 'vault', 'v1')).step, 0)
})

// ---- Settings keys (TMDb, OMDb, MDBList, RPDB) ---------------------------------

function settingsWorld(sync) {
  const account = { id: 'acc-1', sync: JSON.stringify(sync) }
  const prisma = {
    appAccount: {
      findMany: async () => [account],
      findUnique: async () => ({ ...account }),
      update: async ({ data }) => { account.sync = data.sync; return account },
    },
    automationRule: { findMany: async () => [] },
    notification: { create: async () => ({}), upsert: async () => ({}), findFirst: async () => null },
  }
  return { account, prisma, health: () => JSON.parse(account.sync).keyHealth || {} }
}

test('a failing Settings key is rechecked, and the recheck stops once it passes', async (t) => {
  clock(t); clean(t)
  const ref = { ok: false }
  tmdbAnswers(t, ref)
  const w = settingsWorld({ tmdbApiKey: 'tmdb-key-one', keyHealth: { tmdb: { ok: true } } })
  await checkAndPersistAccountKeys(w.prisma, 'acc-1', { notify: true })
  assert.equal(w.health().tmdb.ok, false)
  const key = monitor.recheckKey('acc-1', 'meta', 'tmdb')
  assert.ok(rechecks.has(key))
  assert.equal(rechecks.size, 1, 'only the key that failed')

  await tick(t, 5 * MIN)
  assert.equal(w.health().tmdb.ok, false)
  assert.ok(rechecks.has(key))
  assert.equal(rechecks.get(key).step, 1)

  ref.ok = true
  await tick(t, 10 * MIN)
  assert.equal(w.health().tmdb.ok, true)
  assert.equal(rechecks.size, 0)
})

test('a Settings key that is rate limited never starts or advances a chain', async (t) => {
  clock(t); clean(t)
  globalThis.fetch = async () => new Response('{}', { status: 429 })
  t.after(() => { globalThis.fetch = realFetch })
  const w = settingsWorld({ tmdbApiKey: 'tmdb-key-one', keyHealth: { tmdb: { ok: true } } })
  await checkAndPersistAccountKeys(w.prisma, 'acc-1', { notify: true })
  assert.equal(rechecks.size, 0)
})

test('editing a Settings key ends the old recheck', async (t) => {
  clock(t); clean(t)
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 401 }) }
  t.after(() => { globalThis.fetch = realFetch })
  const w = settingsWorld({ tmdbApiKey: 'tmdb-key-one', keyHealth: { tmdb: { ok: true } } })
  await checkAndPersistAccountKeys(w.prisma, 'acc-1', { notify: true })
  assert.equal(rechecks.size, 1)
  const before = calls
  w.account.sync = JSON.stringify({ ...JSON.parse(w.account.sync), tmdbApiKey: 'tmdb-key-two' })
  await tick(t, 5 * MIN)
  assert.equal(calls, before, 'the new key is left to its own check')
  assert.equal(rechecks.size, 0)
})

test('a Settings key that was already known failing does not start a chain on the daily check', async (t) => {
  clock(t); clean(t)
  tmdbAnswers(t, { ok: false })
  const w = settingsWorld({ tmdbApiKey: 'tmdb-key-one', keyHealth: { tmdb: { ok: false, message: 'Key rejected' } } })
  await checkAndPersistAccountKeys(w.prisma, 'acc-1', { notify: true })
  assert.equal(rechecks.size, 0)
})
