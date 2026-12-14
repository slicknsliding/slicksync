// client/lib/activityCards.ts: the Watched tab's cards. In the grid, one title
// on one day is one card, with every other sign-in that watched it that day
// stacked on it as an avatar.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function load() {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', 'activityCards.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, require)
  return mod.exports
}

const lib = load()
const opts = { skip: !lib }

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const person = (id, providerType) => ({ id, username: id, email: null, colorIndex: 0, providerType })
const FILM = { id: 'tt0000001', name: 'A Film', type: 'movie', poster: null }

// A viewing with a real time, local to wherever the test runs.
function at(user, when, seconds, extra = {}) {
  return { user, item: FILM, videoId: null, watchedAt: when.toISOString(), watchedAtTimestamp: when.getTime(), durationSeconds: seconds, completed: false, rewatchCount: 0, ...extra }
}
// An earlier day of a title, which the server sends as a date alone.
function onDay(user, day, seconds) {
  return { user, item: FILM, videoId: null, watchedAt: day + 'T12:00:00.000Z', watchedAtTimestamp: Date.parse(day + 'T12:00:00.000Z'), day, dateOnly: true, durationSeconds: seconds, completed: null, rewatchCount: 0 }
}

function gridByDay(recentActivity) {
  const cards = lib.transformMetricsToActivity({ recentActivity, watchSessions: [] })
  const days = new Map()
  for (const c of cards) {
    const k = dayKey(c.timestamp)
    if (!days.has(k)) days.set(k, [])
    days.get(k).push(c)
  }
  return new Map([...days].map(([k, list]) => [k, lib.buildGridWatchers(list)]))
}

test('the stacked card shows the viewing, not a few seconds another sign-in caught of it', opts, () => {
  // Real case, Dec 12 2026: a film watched in full on an AIOStreams sign-in
  // (1h 8m, a date alone since its History row moved to the next day's
  // rewatch), and 42 seconds of it on a Nuvio sign-in at 8:08 PM. The card
  // read 42s.
  const aio = person('aio-user', 'jellyfin')
  const nuvio = person('nuvio-user', 'nuvio')
  const grid = gridByDay([
    at(aio, new Date(2026, 11, 13, 16, 42), 22, { completed: true, rewatchCount: 1 }),
    at(nuvio, new Date(2026, 11, 12, 20, 8), 42, { profileLabel: 'Main Profile' }),
    onDay(aio, '2026-12-12', 4061),
  ])
  const card = grid.get('2026-12-12')
  assert.equal(card.length, 1, 'one card for the title on that day')
  assert.equal(card[0].durationSeconds, 4061)
  assert.equal(card[0].userId, 'aio-user')
  assert.deepEqual(card[0].additionalWatchers.map((w) => w.userId), ['nuvio-user'])
})

test('two people on the same day: the card is the longer viewing, the other is stacked', opts, () => {
  const grid = gridByDay([
    at(person('alex', 'stremio'), new Date(2026, 11, 12, 21, 0), 600),
    at(person('sam', 'stremio'), new Date(2026, 11, 12, 15, 0), 5400),
  ])
  const [card] = grid.get('2026-12-12')
  assert.equal(card.userId, 'sam')
  assert.equal(card.durationSeconds, 5400)
  assert.deepEqual(card.additionalWatchers.map((w) => w.userId), ['alex'])
})

test('equal or unknown watch times: the most recent viewing is the card, as before', opts, () => {
  const grid = gridByDay([
    at(person('alex', 'stremio'), new Date(2026, 11, 12, 21, 0), undefined),
    at(person('sam', 'stremio'), new Date(2026, 11, 12, 15, 0), undefined),
  ])
  const [card] = grid.get('2026-12-12')
  assert.equal(card.userId, 'alex')
  assert.deepEqual(card.additionalWatchers.map((w) => w.userId), ['sam'])
})
