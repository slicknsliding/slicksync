// Round-4 ideas, the plain decisions behind them:
// - Effects and motion → Progress bars fill in (client/lib/effects.ts).
// - Pages and cards → Next and previous person (client/lib/quickHelpers.ts):
//   who is before and after someone in the Users order, a person's address,
//   which way a touch is going.
// - Settings → Notifications → One notification for several episodes (client/lib/bellFold.ts).
// - Pages and cards → Half-filled windows come back: its switch.
// - A rejected sign-in is read hourly after its first hour (server/utils/deadSignInBackoff.js).
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function load(file) {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', file), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, () => ({}))
  return mod.exports
}

const q = load('quickHelpers.ts')
const fx = load('effects.ts')
const bell = load('bellFold.ts')
const opts = { skip: !q || !fx || !bell }

test('Progress bars fill in is the last effect, on by default', opts, () => {
  const e = fx.EFFECTS[fx.EFFECTS.length - 1]
  assert.equal(e.id, 'barfill')
  assert.equal(e.on, true)
  assert.ok(!/[—–]/.test(e.title + e.line))
})

test('the two new helpers are on by default', opts, () => {
  for (const id of ['nextperson', 'drafts']) {
    const h = q.HELPERS.find((x) => x.id === id)
    assert.ok(h, id)
    assert.equal(h.on, true)
    assert.equal(q.helperChoice(undefined, id), true)
  }
})

test('next and previous person follow the Users order and stop at either end', opts, () => {
  const order = ['a', 'b', 'c']
  assert.deepEqual(q.personNeighbors(order, 'a'), { index: 0, total: 3, prev: null, next: 'b' })
  assert.deepEqual(q.personNeighbors(order, 'b'), { index: 1, total: 3, prev: 'a', next: 'c' })
  assert.deepEqual(q.personNeighbors(order, 'c'), { index: 2, total: 3, prev: 'b', next: null })
  // Opened from somewhere else, or a list of one: no arrows.
  assert.equal(q.personNeighbors(order, 'z'), null)
  assert.equal(q.personNeighbors(['a'], 'a'), null)
  assert.equal(q.personNeighbors(null, 'a'), null)
})

test('a person\'s address gives their id; other addresses give nothing', opts, () => {
  assert.equal(q.personIdFromHref('/users/abc-123'), 'abc-123')
  assert.equal(q.personIdFromHref('/users/abc-123/'), 'abc-123')
  assert.equal(q.personIdFromHref('/users'), null)
  assert.equal(q.personIdFromHref('/users/abc/history'), null)
  assert.equal(q.personIdFromHref('/users/new'), null)
  assert.equal(q.personIdFromHref(null), null)
})

test('a touch counts as sideways only when it clearly goes sideways', opts, () => {
  assert.equal(q.swipeAxis(4, 3), null)
  assert.equal(q.swipeAxis(30, 5), 'x')
  assert.equal(q.swipeAxis(-30, 5), 'x')
  assert.equal(q.swipeAxis(20, 18), 'y')
  assert.equal(q.swipeAxis(2, 40), 'y')
})

const NOW = Date.parse('2026-12-01T20:00:00Z')
const at = (min) => new Date(NOW - min * 60000)
const row = (id, title, message, min, extra = {}) => ({ id, type: 'activity', title, message, timestamp: at(min), read: false, ...extra })

test('a watch row is read for who, which show and which episode, in either episode style', opts, () => {
  assert.deepEqual(bell.watchRowParts(row('1', 'Sam started watching', 'Severance S2E7', 1)), { who: 'Sam', show: 'Severance', season: 2, episode: 7 })
  assert.deepEqual(bell.watchRowParts(row('2', 'Sam watched', 'Severance S02E06', 1)), { who: 'Sam', show: 'Severance', season: 2, episode: 6 })
  assert.deepEqual(bell.watchRowParts(row('3', 'Alex started watching', 'Dune: Part Two', 1)), { who: 'Alex', show: 'Dune: Part Two', season: null, episode: null })
  assert.deepEqual(bell.watchRowParts(row('4', 'Sam started watching', 'Probably Severance - resumed from Continue Watching', 1)), { who: 'Sam', show: 'Severance', season: null, episode: null })
  assert.equal(bell.watchRowParts(row('5', 'Unknown device started watching', 'Severance', 1)), null)
  assert.equal(bell.watchRowParts({ ...row('6', 'TorBox renews in 7 days', 'x', 1), type: 'vault' }), null)
})

test('one person, one show, one sitting: one row, where the newest one was', opts, () => {
  const items = [
    row('b1', 'Sam started watching', 'Severance S2E7', 4, { poster: 'p.jpg' }),
    row('b2', 'Sam watched', 'Severance S02E06', 9),
    row('b3', 'Maya started watching', 'Arcane S2E3', 22),
    row('b4', 'Sam started watching', 'Severance S2E6', 58),
    row('b5', 'Sam watched', 'Severance S02E05', 63, { read: true }),
    { ...row('b6', 'TorBox Essential renews in 7 days', 'TorBox Essential renews on December 8.', 95), type: 'vault' },
    row('b7', 'Sam started watching', 'Severance S2E5', 112),
  ]
  const out = bell.foldBellRows(items, NOW)
  assert.deepEqual(out.map((e) => (e.kind === 'one' ? e.item.id : e.id)), ['fold:b1', 'b3', 'b6'])
  const f = out[0]
  assert.equal(f.title, 'Sam is watching Severance')
  assert.equal(f.message, 'S2E5 to S2E7')
  assert.deepEqual(f.items.map((r) => r.id), ['b1', 'b2', 'b4', 'b5', 'b7'])
  assert.equal(f.read, false)
  assert.equal(f.poster, 'p.jpg')
})

test('a single row stays as it is; a long gap starts a new sitting; an old sitting says watched', opts, () => {
  const lone = bell.foldBellRows([row('a', 'Sam started watching', 'Severance S2E7', 4)], NOW)
  assert.equal(lone[0].kind, 'one')
  const twoNights = bell.foldBellRows([
    row('n1', 'Sam started watching', 'Severance S2E8', 10),
    row('n2', 'Sam watched', 'Severance S02E07', 15),
    row('o1', 'Sam started watching', 'Severance S2E2', 60 * 24),
    row('o2', 'Sam watched', 'Severance S02E01', 60 * 24 + 5),
  ], NOW)
  assert.equal(twoNights.length, 2)
  assert.equal(twoNights[0].title, 'Sam is watching Severance')
  assert.equal(twoNights[1].title, 'Sam watched Severance')
  assert.equal(twoNights[1].message, 'S2E1 to S2E2')
})

test('a film started and finished folds with no episodes to show', opts, () => {
  const out = bell.foldBellRows([row('f1', 'Alex watched', 'Dune: Part Two', 5), row('f2', 'Alex started watching', 'Dune: Part Two', 170)], NOW)
  assert.equal(out.length, 1)
  assert.equal(out[0].message, 'Started and finished')
  assert.equal(out[0].read, false)
})

test('two people watching the same show keep a row each', opts, () => {
  const out = bell.foldBellRows([
    row('s1', 'Sam started watching', 'Severance S2E7', 4),
    row('m1', 'Maya started watching', 'Severance S1E1', 6),
    row('s2', 'Sam watched', 'Severance S02E06', 9),
  ], NOW)
  assert.deepEqual(out.map((e) => (e.kind === 'one' ? e.item.id : e.id)), ['fold:s1', 'm1'])
})

const backoff = require('../server/utils/deadSignInBackoff')
const HOUR = backoff.HOUR_MS
const rejected = (minsAgo, extra = {}) => ({ id: 'u1', providerType: 'stremio', stremioAuthKey: 'k1', providerConnectionError: 'Reconnect needed: Session does not exist', providerConnectionErrorAt: new Date(Date.now() - minsAgo * 60000), ...extra })

test('a sign-in rejected under an hour ago is still read every pass', () => {
  backoff.forgetForTests()
  const u = rejected(30)
  assert.equal(backoff.shouldSkipLiveRead(u), false)
  assert.equal(backoff.shouldSkipLiveRead(u), false)
})

test('after an hour rejected, it is read once an hour, and at once with new sign-in details', () => {
  backoff.forgetForTests()
  const u = rejected(90)
  const t0 = Date.now()
  assert.equal(backoff.shouldSkipLiveRead(u, t0), false, 'the first pass asks')
  assert.equal(backoff.shouldSkipLiveRead(u, t0 + 5 * 60000), true, 'five minutes later it waits')
  assert.equal(backoff.shouldSkipLiveRead(u, t0 + HOUR + 1000), false, 'an hour later it asks again')
  assert.equal(backoff.shouldSkipLiveRead({ ...u, stremioAuthKey: 'k2' }, t0 + HOUR + 2000), false, 'signed in again: asks straight away')
})

test('a connection problem that is not a rejection, a working sign-in or a profile is never slowed', () => {
  backoff.forgetForTests()
  const t0 = Date.now()
  const down = rejected(300, { providerConnectionError: 'Connection issue: ETIMEDOUT' })
  assert.equal(backoff.shouldSkipLiveRead(down, t0), false)
  assert.equal(backoff.shouldSkipLiveRead(down, t0 + 60000), false)
  const ok = rejected(300, { providerConnectionError: null })
  assert.equal(backoff.shouldSkipLiveRead(ok, t0), false)
  const profile = rejected(300, { __stremioProfileRowId: 'p1' })
  assert.equal(backoff.shouldSkipLiveRead(profile, t0), false)
  assert.equal(backoff.shouldSkipLiveRead(profile, t0 + 60000), false)
})
