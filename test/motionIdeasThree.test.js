// The rules behind the third batch of motions and helpers: Shift-click picking
// a run of cards, the top bar tucking away while a page scrolls, recent
// searches, Back closing an open window, the iPhone app's edge swipe, and the
// Vault form saying which box needs fixing. Each is a plain function, so these
// cases are what a person sees.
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
const tuck = load('topbarTuck.ts')
const recent = load('recentSearches.ts')
const back = load('backCloses.ts')
const vault = load('vaultKinds.ts')
const opts = { skip: !q || !tuck || !recent || !back || !vault }

test('Shift-click picks every card from the last one clicked to this one, in the order the page shows', opts, () => {
  const order = ['a', 'b', 'c', 'd', 'e']
  assert.deepEqual(q.pickRun(order, 'b', 'd'), ['b', 'c', 'd'])
  // Upward works the same.
  assert.deepEqual(q.pickRun(order, 'e', 'c'), ['c', 'd', 'e'])
  // A card drawn twice (grid and list both on the page) counts once.
  assert.deepEqual(q.pickRun(['a', 'b', 'b', 'c'], 'a', 'c'), ['a', 'b', 'c'])
  // The first one filtered away since: just the one card.
  assert.equal(q.pickRun(order, 'x', 'c'), null)
})

test('the top bar tucks away on a run down, comes back on a short run up, and always shows near the top', opts, () => {
  const base = { down: 0, up: 0, barHeight: 80, maxY: 5000 }
  // Near the top: always shows.
  assert.equal(tuck.tuckStep({ ...base, y: 60, last: 40 }).tuck, false)
  // A short run down is not enough; a longer one tucks it.
  let s = tuck.tuckStep({ ...base, y: 210, last: 200 })
  assert.equal(s.tuck, null)
  s = tuck.tuckStep({ ...base, down: s.down, y: 215, last: 210 })
  assert.equal(s.tuck, true)
  // A small run up brings it back.
  s = tuck.tuckStep({ ...base, y: 1000, last: 1005 })
  assert.equal(s.tuck, null)
  s = tuck.tuckStep({ ...base, up: s.up, y: 996, last: 1000 })
  assert.equal(s.tuck, false)
  // The bounce at the bottom of a page is not a scroll up.
  assert.equal(tuck.tuckStep({ ...base, y: 4990, last: 5000 }).tuck, null)
})

test('the top bar tucks on phones and computers by default, on phones only, or not at all', opts, () => {
  assert.equal(q.topbarWhere(undefined, undefined), 'both')
  assert.equal(q.topbarWhere({}, 'phones'), 'phones')
  assert.equal(q.topbarWhere({ topbar: false }, undefined), 'off')
  // Off wins over a leftover Phones only.
  assert.equal(q.topbarWhere({ topbar: false }, 'phones'), 'off')
  assert.equal(q.topbarTucksHere('both', true), true)
  assert.equal(q.topbarTucksHere('both', false), true)
  assert.equal(q.topbarTucksHere('phones', true), false)
  assert.equal(q.topbarTucksHere('phones', false), true)
  assert.equal(q.topbarTucksHere('off', false), false)
  assert.equal(q.topbarTucksHere('off', true), false)
})

test('recent searches keep the last five, newest first, without repeats or half-typed words', opts, () => {
  let list = []
  list = recent.withRecent(list, 'Maya')
  list = recent.withRecent(list, 'Jordan')
  assert.deepEqual(list, ['Jordan', 'Maya'])
  // The same words in another case move to the front.
  assert.deepEqual(recent.withRecent(list, 'maya'), ['maya', 'Jordan'])
  // One letter is a start of typing, not a search.
  assert.deepEqual(recent.withRecent(list, 'P'), list)
  // A pause mid-word that the typing carried on from is replaced, not kept beside it.
  assert.deepEqual(recent.withRecent(['Pri', 'Jordan'], 'Priya', 'Pri'), ['Priya', 'Jordan'])
  // Cut short (a backspace) replaces it the same way.
  assert.deepEqual(recent.withRecent(['Priya', 'Jordan'], 'Pri', 'Priya'), ['Pri', 'Jordan'])
  // A search from an earlier visit that happens to start the same stays.
  assert.deepEqual(recent.withRecent(['Priya'], 'Pri'), ['Pri', 'Priya'])
  // Five at most; spaces tidied.
  let many = []
  for (const w of ['one', 'two', 'three', 'four', 'five', 'six']) many = recent.withRecent(many, w)
  assert.deepEqual(many, ['six', 'five', 'four', 'three', 'two'])
  assert.deepEqual(recent.withRecent([], '  lee   ann '), ['lee ann'])
})

test('Back closes an open window, and a window closed another way is passed over', opts, () => {
  const open = new Set(['t1'])
  const isOpen = (t) => open.has(t)
  const P = { slickBase: 't1' }
  const W = { slickWindow: 't1' }
  // Open, Back: the window closes and the page stays.
  assert.equal(back.backStep(W, P, isOpen), 'close')
  open.delete('t1')
  // Closed by its X, the person still on its entry: Back goes one more step, to the page before.
  assert.equal(back.backStep(W, P, isOpen), 'back')
  // ...unless that step was itself a pass: then the page under it is where they were going.
  assert.equal(back.backStep(W, P, isOpen, true), null)
  // Back from a page opened out of the window: its entry is passed over on the way.
  assert.equal(back.backStep({}, W, isOpen), 'back')
  // Forward from the page under it: on past it.
  assert.equal(back.backStep(P, W, isOpen), 'forward')
  // Three closed windows in a row: passing over keeps going until a real page.
  const W1 = { slickWindow: 'a', slickBase: 'b' }
  const W2 = { slickWindow: 'b', slickBase: 'c' }
  const W3 = { slickWindow: 'c' }
  const none = () => false
  assert.equal(back.backStep(W3, W2, none), 'back')
  assert.equal(back.backStep(W2, W1, none, true), 'back')
  assert.equal(back.backStep(W1, { slickBase: 'a' }, none, true), null)
  // Ordinary trips between pages are left alone.
  assert.equal(back.backStep({}, {}, isOpen), null)
  assert.equal(back.backStep(null, null, isOpen), null)
})

test('a window and the page under it are one place: no page change between them', opts, () => {
  assert.equal(back.isWindowStep({ slickWindow: 't' }, { slickBase: 't' }), true)
  assert.equal(back.isWindowStep({ slickBase: 't' }, { slickWindow: 't' }), true)
  assert.equal(back.isWindowStep({ slickWindow: 't' }, {}), false)
  assert.equal(back.isWindowStep({}, { slickWindow: 't' }), false)
})

test('the edge swipe goes back past a third of the screen, or on a quick flick that has come some way', opts, () => {
  assert.equal(q.swipeBackGoes(130, 390, 0.1), true)
  assert.equal(q.swipeBackGoes(120, 390, 0.1), false)
  assert.equal(q.swipeBackGoes(60, 390, 0.9), true)
  // A twitch at the edge is not a flick.
  assert.equal(q.swipeBackGoes(30, 390, 2), false)
})

test('the Vault form says which box needs fixing', opts, () => {
  const base = { ...vault.EMPTY_VALUES }
  const v = (patch) => ({ ...base, ...patch })
  assert.deepEqual(vault.problemOf(v({ kind: 'debrid', form: undefined, name: '' })), { text: 'Give it a name', at: 'name' })
  const debrid = vault.startValues('debrid')
  const p = vault.problemOf({ ...debrid, name: 'Mine' })
  assert.equal(p.at, 'secret')
  assert.match(p.text, /is needed$/)
  // The message alone, as before, for anything that only wants the words.
  assert.equal(vault.missing({ ...debrid, name: 'Mine' }), p.text)
  assert.deepEqual(vault.problemOf({ ...debrid, name: 'Mine', secret: 'k', billing: 'monthly', cost: 'abc' }), { text: 'Cost is a number, like 5.00', at: 'cost' })
  assert.equal(vault.problemOf({ ...debrid, name: 'Mine', secret: 'k' }), null)
})
