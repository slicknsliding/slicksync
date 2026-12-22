// A merged person's other sign-ins follow the hourly rule for a rejected
// sign-in too (server/utils/deadSignInBackoff.js), and the look for a Stremio
// account's profiles does not go back every ten minutes to a sign-in Stremio
// refused (server/utils/stremioProfiles.js).
const test = require('node:test')
const assert = require('node:assert/strict')

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-32-chars-long'
const backoff = require('../server/utils/deadSignInBackoff')
const sp = require('../server/utils/stremioProfiles')
const { encrypt } = require('../server/utils/encryption')

const HOUR = backoff.HOUR_MS
const MIN = 60 * 1000
const T0 = Date.UTC(2026, 11, 21, 12, 0, 0)

// As the activity read builds one (utils/activityMonitor.js, absorbedLogins):
// the sign-in's own id and details, and no connection state, because that
// state is the person's main sign-in's.
const merged = (extra = {}) => ({
  id: 'donor-1', providerType: 'stremio', stremioAuthKey: 'k1',
  providerConnectionError: null, providerConnectionErrorAt: null, __recordAs: 'person-1', ...extra,
})

// The activity read's own steps for one sign-in on one pass.
function pass(user, now, answer) {
  if (backoff.shouldSkipLiveRead(user, now)) return 'waited'
  if (answer === 'rejected') backoff.noteRejected(user, now)
  else backoff.noteNotRejected(user)
  return 'asked'
}

// Passes two minutes apart from `from` up to `to` minutes; when it asked.
function run(user, from, to, answer) {
  const asked = []
  for (let m = from; m < to; m += 2) if (pass(typeof user === 'function' ? user(m) : user, T0 + m * MIN, answer) === 'asked') asked.push(m)
  return asked
}

test('a merged sign-in its app rejects is asked every pass for an hour, then once an hour', () => {
  backoff.forgetForTests()
  const asked = run(merged(), 0, 24 * 60, 'rejected')
  const firstHour = asked.filter((m) => m < 60)
  const later = asked.filter((m) => m >= 60)
  assert.equal(firstHour.length, 30, 'every pass in the first hour')
  assert.deepEqual(later, Array.from({ length: 23 }, (_, i) => (i + 1) * 60), 'then on the hour')
  assert.equal(asked.length, 53, 'a day of passes asks 53 times, where every pass was 720')
})

test('a merged sign-in that someone signs in again is asked on the very next pass', () => {
  backoff.forgetForTests()
  run(merged(), 0, 190, 'rejected') // the last hourly ask was at 180 minutes
  assert.equal(pass(merged(), T0 + 190 * MIN, 'rejected'), 'waited', 'still the old details: waits')
  assert.equal(pass(merged({ stremioAuthKey: 'k2' }), T0 + 192 * MIN, 'ok'), 'asked', 'new details: asks')
  assert.equal(run(merged({ stremioAuthKey: 'k2' }), 194, 254, 'ok').length, 30, 'and every pass after')
})

test('a read that works puts a merged sign-in back to every pass, and a later rejection starts its own hour', () => {
  backoff.forgetForTests()
  run(merged(), 0, 120, 'rejected')
  assert.equal(pass(merged(), T0 + 120 * MIN, 'ok'), 'asked', 'the hourly ask works')
  assert.equal(run(merged(), 122, 182, 'ok').length, 30, 'every pass again')
  const again = run(merged(), 182, 302, 'rejected')
  assert.equal(again.filter((m) => m < 242).length, 30, 'rejected again: its first hour is every pass')
  assert.deepEqual(again.filter((m) => m >= 242), [242], 'then hourly')
})

test('a merged sign-in that fails for another reason is never slowed, and that clears a rejection held', () => {
  backoff.forgetForTests()
  assert.equal(run(merged(), 0, 180, 'down').length, 90, 'a server that does not answer: every pass')
  backoff.forgetForTests()
  run(merged(), 0, 120, 'rejected')
  assert.equal(pass(merged(), T0 + 120 * MIN, 'down'), 'asked', 'the hourly ask finds the server down')
  assert.equal(run(merged(), 122, 182, 'down').length, 30, 'no longer a rejection: every pass')
})

test('two merged sign-ins are kept apart, and so is a person from their merged sign-in', () => {
  backoff.forgetForTests()
  const a = merged()
  const b = merged({ id: 'donor-2', providerType: 'nuvio', stremioAuthKey: null, nuvioRefreshToken: 'r1' })
  const person = merged({ id: 'person-1', stremioAuthKey: 'main', __recordAs: undefined })
  run(a, 0, 130, 'rejected') // the last hourly ask was at 120 minutes
  assert.equal(pass(a, T0 + 130 * MIN, 'rejected'), 'waited')
  assert.equal(pass(b, T0 + 130 * MIN, 'ok'), 'asked', 'the other merged sign-in is its own')
  assert.equal(pass(person, T0 + 130 * MIN, 'ok'), 'asked', 'the person\'s main sign-in is its own')
  assert.equal(pass(a, T0 + 132 * MIN, 'rejected'), 'waited', 'and neither cleared the first')
})

test('a merged Nuvio or Jellyfin sign-in follows the same rule', () => {
  for (const details of [
    { providerType: 'nuvio', stremioAuthKey: null, nuvioRefreshToken: 'r1' },
    { providerType: 'jellyfin', stremioAuthKey: null, jellyfinServerUrl: 'https://media.example.com', jellyfinToken: 't1' },
  ]) {
    backoff.forgetForTests()
    const asked = run(merged(details), 0, 240, 'rejected')
    assert.equal(asked.length, 33, `${details.providerType}: 30 in the first hour, then 60, 120 and 180`)
  }
})

test('a person with a row of their own is judged by that row, as before', () => {
  backoff.forgetForTests()
  const row = (minsAgo, extra = {}) => merged({
    id: 'u1', __recordAs: undefined,
    providerConnectionError: 'Reconnect needed: Session does not exist',
    providerConnectionErrorAt: new Date(T0 - minsAgo * MIN), ...extra,
  })
  assert.equal(backoff.shouldSkipLiveRead(row(30), T0), false, 'rejected half an hour ago: asks')
  assert.equal(backoff.shouldSkipLiveRead(row(30), T0 + MIN), false)
  assert.equal(backoff.shouldSkipLiveRead(row(90), T0), false, 'rejected long ago: the first pass asks')
  assert.equal(backoff.shouldSkipLiveRead(row(95), T0 + 5 * MIN), true, 'then waits')
  assert.equal(backoff.shouldSkipLiveRead(row(150), T0 + HOUR), false, 'and asks on the hour')
  // What the reads saw never outlives a row that says the sign-in works.
  backoff.noteRejected(row(0), T0 - 3 * HOUR)
  const working = row(0, { providerConnectionError: null, providerConnectionErrorAt: null })
  backoff.noteNotRejected(working)
  assert.equal(backoff.shouldSkipLiveRead(working, T0), false)
  assert.equal(backoff.shouldSkipLiveRead(working, T0 + MIN), false)
})

test('a Stremio profile is never slowed and nothing is held for it', () => {
  backoff.forgetForTests()
  const profile = merged({ id: 'sp-row1', __stremioProfileRowId: 'row1' })
  assert.equal(run(profile, 0, 180, 'rejected').length, 90)
})

test('what is held stays small: sign-ins no pass has asked for hours are let go', () => {
  backoff.forgetForTests()
  for (let i = 0; i < 2000; i++) backoff.noteRejected(merged({ id: `gone-${i}` }), T0)
  const kept = merged({ id: 'kept' })
  backoff.noteRejected(kept, T0)
  backoff.noteRejected(kept, T0 + 4 * HOUR)
  assert.equal(backoff.shouldSkipLiveRead(merged({ id: 'gone-7' }), T0 + 4 * HOUR + MIN), false, 'a sign-in let go starts again')
  assert.equal(backoff.shouldSkipLiveRead(merged({ id: 'gone-7' }), T0 + 4 * HOUR + 2 * MIN), false)
  assert.equal(backoff.shouldSkipLiveRead(kept, T0 + 4 * HOUR + MIN), false, 'one still being asked keeps its first rejection: the hourly ask')
  assert.equal(backoff.shouldSkipLiveRead(kept, T0 + 4 * HOUR + 2 * MIN), true)
})

// ---- The look for a Stremio account's profiles ----

const ACC = 'acc'
const req = { appAccountId: ACC }
const SIX_HOURS = 6 * HOUR

/** Stremio's API, answered rather than called: `answer(authKey)` says how. */
function fakeStremio(answer) {
  const asked = []
  const original = global.fetch
  global.fetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body)
    asked.push(body.authKey)
    const how = answer(body.authKey)
    if (how === 'refused') return { ok: true, status: 200, json: async () => ({ error: { message: 'Session does not exist', code: 1 } }) }
    if (how === 'down') return { ok: false, status: 503, json: async () => { throw new Error('not JSON') } }
    return { ok: true, status: 200, json: async () => ({ result: { _id: 'stremio-main-id', premiumPrefs: { userProfiles: {} }, features: { profiles: 0 } } }) }
  }
  return { asked, restore: () => { global.fetch = original } }
}

function fakePrisma(users) {
  const rows = []
  const matches = (row, where) => Object.entries(where).every(([k, v]) => (row[k] ?? null) === (v ?? null))
  return {
    user: {
      findMany: async ({ where }) => users.filter((u) => matches(u, where)),
      update: async ({ where, data }) => Object.assign(users.find((u) => u.id === where.id), data),
    },
    stremioProfile: {
      findMany: async ({ where }) => rows.filter((r) => matches(r, where)),
      findFirst: async ({ where }) => rows.find((r) => matches(r, where)) || null,
      create: async ({ data }) => { const row = { id: `row${rows.length + 1}`, authKey: null, pin: null, ...data }; rows.push(row); return row },
      update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
      delete: async ({ where }) => { rows.splice(rows.findIndex((r) => r.id === where.id), 1) },
    },
    nuvioProfileRoute: { findMany: async () => [] },
  }
}

const person = (key, extra = {}) => ({
  id: 'u-main', username: 'Sam', email: 'sam@example.com', accountId: ACC, providerType: 'stremio',
  stremioAuthKey: encrypt(key, req), stremioAccountId: null, stremioProfileId: null, nuvioProfileId: 1,
  isActive: true, createdAt: new Date(0), ...extra,
})

// A pass a minute from `from` up to `to` minutes; how many times Stremio was asked.
async function looks(prisma, users, api, from, to) {
  const before = api.asked.length
  const quiet = console.warn
  console.warn = () => {}
  try {
    for (let m = from; m < to; m++) await sp.discover(prisma, ACC, users, T0 + m * MIN)
  } finally { console.warn = quiet }
  return api.asked.length - before
}

test('profiles: a sign-in Stremio refuses is asked once, not every ten minutes', async () => {
  sp._resetDiscovery()
  const users = [person('gone')]
  const api = fakeStremio(() => 'refused')
  try {
    assert.equal(await looks(fakePrisma(users), users, api, 0, 6 * 60), 1, 'once in six hours, where it was 36 times')
    assert.equal(await looks(fakePrisma(users), users, api, 6 * 60, 24 * 60), 3, 'then with everyone else, every six hours')
  } finally { api.restore() }
})

test('profiles: signing in again is looked at on the next pass', async () => {
  sp._resetDiscovery()
  const users = [person('gone')]
  const api = fakeStremio((key) => (key === 'gone' ? 'refused' : 'fine'))
  const prisma = fakePrisma(users)
  try {
    assert.equal(await looks(prisma, users, api, 0, 30), 1)
    users[0].stremioAuthKey = encrypt('fresh', req)
    assert.equal(await looks(prisma, users, api, 30, 31), 1, 'the new sign-in is asked at once')
    assert.equal(api.asked.at(-1), 'fresh')
    assert.equal(await looks(prisma, users, api, 31, 30 + 6 * 60), 0, 'it worked: not again for six hours')
    assert.equal(await looks(prisma, users, api, 30 + 6 * 60, 31 + 6 * 60), 1)
  } finally { api.restore() }
})

test('profiles: Stremio not answering is still tried again in ten minutes', async () => {
  sp._resetDiscovery()
  const users = [person('main-key')]
  const api = fakeStremio(() => 'down')
  try {
    assert.equal(await looks(fakePrisma(users), users, api, 0, 60), 6, 'at 0, 10, 20, 30, 40 and 50 minutes')
  } finally { api.restore() }
})

test('profiles: a working sign-in is looked at on the first pass and every six hours, as before', async () => {
  sp._resetDiscovery()
  const users = [person('main-key')]
  const api = fakeStremio(() => 'fine')
  const prisma = fakePrisma(users)
  try {
    assert.equal(await looks(prisma, users, api, 0, 6 * 60), 1)
    assert.equal(await looks(prisma, users, api, 6 * 60, 12 * 60), 1)
    assert.equal(users[0].stremioAccountId, 'stremio-main-id', 'and the look itself still does its work')
  } finally { api.restore() }
})

test('profiles: each person keeps a wait of their own', async () => {
  sp._resetDiscovery()
  const users = [person('gone'), person('main-key', { id: 'u-two', email: 'two@example.com' })]
  const api = fakeStremio((key) => (key === 'gone' ? 'refused' : 'fine'))
  try {
    assert.equal(await looks(fakePrisma(users), users, api, 0, 60), 2, 'one look each')
    assert.deepEqual([...api.asked].sort(), ['gone', 'main-key'])
  } finally { api.restore() }
})

test.after(() => { backoff.forgetForTests(); sp._resetDiscovery() })
