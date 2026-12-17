// "Put wiped collections back by themselves": off by default; when on, the
// first COMPLETE wipe of a profile is put back with the same write the manual
// Restore uses and announced by bell + push; a second wipe inside a day (two
// apps fighting), a partial drop, or a wipe the guard already warned about is
// left to the person. Home rows are never written.
const test = require('node:test')
const assert = require('node:assert/strict')

const pushPath = require.resolve('../server/utils/pushNotifications')
const pushed = []
require.cache[pushPath] = { id: pushPath, filename: pushPath, loaded: true, exports: { sendPushToAccount: async (_p, acct, payload) => { pushed.push({ acct, ...payload }) } } }
const guard = require('../server/utils/collectionsGuard')

const col = (n) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: `Collection ${i}`, folders: [{ id: `f${i}`, sources: [{ a: 1 }] }] }))

function makeEnv({ enabled = false, sync = null } = {}) {
  let t = 0
  const snaps = []
  const notifications = []
  const account = { id: 'acct', sync: sync || (enabled ? { nuvioAutoRestore: true, accountTimezone: 'UTC' } : { accountTimezone: 'UTC' }) }
  const match = (r, w) => Object.entries(w).every(([k, v]) => {
    if (v && typeof v === 'object' && 'gte' in v) return r[k] >= v.gte
    return r[k] === v
  })
  const prisma = {
    nuvioCollectionsSnapshot: {
      create: async ({ data }) => { snaps.push({ id: `s${snaps.length}`, autoRestored: false, createdAt: new Date(Date.now() + (t++)), ...data }) },
      findMany: async ({ where, skip = 0, take }) => snaps.filter((r) => match(r, where)).sort((a, b) => b.createdAt - a.createdAt).slice(skip, take ? skip + take : undefined),
      findFirst: async ({ where }) => snaps.find((r) => match(r, where)) || null,
      updateMany: async ({ where, data }) => { snaps.filter((r) => match(r, where)).forEach((r) => Object.assign(r, data)) },
      deleteMany: async () => {},
    },
    nuvioHomeLayoutSnapshot: { findMany: async () => [], create: async () => {}, deleteMany: async () => {} },
    appAccount: {
      findUnique: async () => ({ sync: account.sync }),
      update: async ({ data }) => { account.sync = data.sync },
    },
    notification: {
      upsert: async ({ create }) => { notifications.push(create) },
      create: async ({ data }) => { notifications.push(data) },
    },
  }
  return { prisma, snaps, notifications, account }
}

function makeProvider(initial, { homeSettings = true } = {}) {
  const state = { live: initial, sets: [], layoutPushes: 0 }
  const provider = {
    getProfiles: async () => [{ profile_index: 1, name: 'Alexandra' }],
    getCollections: async () => state.live,
    setCollections: async (_id, c) => { state.sets.push(c); state.live = c },
  }
  if (homeSettings) {
    provider.getHomeCatalogSettings = async () => []
    provider.pushHomeCatalogSettings = async () => { state.layoutPushes++ }
  }
  return { provider, state }
}

const user = { id: 'u1', username: 'alexandra@example.invalid' }
const pass = (env, provider) => guard.runGuardPass(env.prisma, {
  createProvider: () => provider,
  decrypt: (x) => x,
}).catch(() => {})
// runGuardPass reads users from prisma; drive checkUser through it with a stub.
async function runOnce(env, provider) {
  env.prisma.user = { findMany: async () => [{ ...user, accountId: 'acct', providerType: 'nuvio' }] }
  await pass(env, provider)
}

test('off by default: a complete wipe only warns', async () => {
  const env = makeEnv()
  const { provider, state } = makeProvider(col(14))
  await runOnce(env, provider)            // baseline: 14
  state.live = []
  pushed.length = 0
  await runOnce(env, provider)
  assert.equal(state.sets.length, 0)
  assert.match(env.notifications.at(-1).title, /may have been overwritten/)
})

test('on: the first complete wipe is put back, announced by bell and push, home rows untouched', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(14))
  await runOnce(env, provider)
  state.live = []
  pushed.length = 0
  await runOnce(env, provider)
  assert.equal(state.sets.length, 1)
  assert.equal(state.sets[0].length, 14)
  assert.equal(state.layoutPushes, 0)
  const bell = env.notifications.at(-1)
  assert.equal(bell.title, 'Alexandra’s Nuvio collections were put back')
  assert.match(bell.body, /^All 14 were emptied at \d{1,2}:\d{2} [AP]M/)
  assert.match(bell.body, /They’re back from the .* copy\.$/)
  assert.equal(pushed.length, 1)
  assert.equal(pushed[0].title, bell.title)
  assert.ok(env.snaps.some((s) => s.autoRestored))
})

test('on: wiped again soon after the put-back, it stops and asks', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(14))
  await runOnce(env, provider)
  state.live = []
  await runOnce(env, provider)            // auto put-back
  state.live = []                         // the other app wipes again
  await runOnce(env, provider)
  assert.equal(state.sets.length, 1)      // not restored a second time
  assert.match(env.notifications.at(-1).title, /may have been overwritten/)
  const alarms = await guard.getAlarms(env.prisma, 'acct')
  assert.equal(alarms.length, 1)
})

test('on: a wipe more than a day after the last put-back gets its own put-back', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(3))
  await runOnce(env, provider)
  state.live = []
  await runOnce(env, provider)
  env.snaps.forEach((s) => { if (s.autoRestored) s.createdAt = new Date(Date.now() - 25 * 3600 * 1000) })
  state.live = []
  await runOnce(env, provider)
  assert.equal(state.sets.length, 2)
})

test('a manual Restore re-arms the put-back', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(3))
  await runOnce(env, provider)
  state.live = []
  await runOnce(env, provider)
  await guard.restoreSnapshot(env.prisma, 'acct', 'u1', 1, provider)
  assert.ok(!env.snaps.some((s) => s.autoRestored))
  state.live = []
  await runOnce(env, provider)
  assert.equal(state.sets.length, 3)      // auto, manual, auto
})

test('on: a partial drop still only warns', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(10))
  await runOnce(env, provider)
  state.live = col(2)
  await runOnce(env, provider)
  assert.equal(state.sets.length, 0)
  assert.match(env.notifications.at(-1).title, /may have been overwritten/)
})

test('on: a wipe that is gone on the confirming read is not restored over', async () => {
  const env = makeEnv({ enabled: true })
  const { provider, state } = makeProvider(col(4))
  await runOnce(env, provider)
  let reads = 0
  provider.getCollections = async () => (++reads === 1 ? [] : col(4))
  await runOnce(env, provider)
  assert.equal(state.sets.length, 0)
})

test('the switch is stored on the account, string or object', async () => {
  const env = makeEnv()
  assert.equal(await guard.getAutoRestoreEnabled(env.prisma, 'acct'), false)
  await guard.setAutoRestoreEnabled(env.prisma, 'acct', true)
  assert.equal(await guard.getAutoRestoreEnabled(env.prisma, 'acct'), true)
  assert.equal(env.account.sync.accountTimezone, 'UTC')   // other settings kept
  env.account.sync = JSON.stringify({ nuvioAutoRestore: true })
  assert.equal(await guard.getAutoRestoreEnabled(env.prisma, 'acct'), true)
})
