// client/lib/motionRules.ts and client/lib/effects.ts: the ten newer motion
// effects (folds, list moves, working line, jump to what you added, sync
// diff, theme spread, tab slide, wrong-entry shake, toast swipe, long names).
// The decisions behind them are plain functions, so these cases are what a
// person sees: which change glides, which way a list slides in, what a sync
// added and took off, when the page jumps, when a swipe closes a message, and
// which effects run on a TV.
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

const rules = load('motionRules.ts')
const fx = load('effects.ts')
const opts = { skip: !rules || !fx }

const NEW = ['fold', 'moves', 'working', 'arrival', 'diff', 'theme', 'tabslide', 'fields', 'toastswipe', 'names']

test('the ten newer effects are in the list, each on by default and each once', opts, () => {
  const ids = fx.EFFECTS.map((e) => e.id)
  for (const id of NEW) {
    assert.ok(ids.includes(id), `${id} is missing`)
    assert.equal(fx.EFFECTS.find((e) => e.id === id).on, true, `${id} is not on by default`)
  }
  assert.equal(new Set(ids).size, ids.length, 'an id is used twice')
  assert.equal(ids.length, 33)
  for (const e of fx.EFFECTS) {
    assert.ok(e.title.length > 2 && e.line.length > 10, `${e.id} needs its words`)
    assert.ok(!/[—–]/.test(e.title + e.line), `${e.id}: no dashes in the words`)
  }
})

test('a saved choice only exists where it differs from the default, so Reset has nothing left to undo', opts, () => {
  assert.equal(fx.effectChoice(undefined, 'fold'), true)
  assert.equal(fx.effectChoice({ fold: false }, 'fold'), false)
  const off = fx.withEffect(undefined, 'moves', false)
  assert.deepEqual(off, { moves: false })
  assert.equal(fx.withEffect(off, 'moves', true), undefined)
  assert.deepEqual(fx.withEffect({ fold: false }, 'names', false), { fold: false, names: false })
})

test('Reset counts only real effects that are off: a saved key that is no longer an effect neither lights Reset nor adds to its message', opts, () => {
  assert.equal(fx.effectsChanged(undefined), 0)
  assert.equal(fx.effectsChanged({ press: false, fold: false }), 2)
  assert.equal(fx.effectsChanged({ press: false, fold: false, lists: false }), 2, 'lists is not an effect')
  assert.equal(fx.effectsChanged({ gone: false }), 0, 'only a stale key: nothing to reset')
  assert.equal(fx.effectsChanged({ press: true }), 0, 'saved at its default')
})

test('on a TV every effect is off except Long names slide; the switch and Reduced motion still turn that one off', opts, () => {
  const make = (tv, off) => {
    const attrs = { ...(tv ? { 'data-tv': '' } : {}), ...(off != null ? { 'data-fx-off': off } : {}) }
    return {
      documentElement: {
        dataset: {},
        hasAttribute: (k) => k in attrs,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
      },
    }
  }
  const before = { document: global.document, window: global.window }
  try {
    global.window = { matchMedia: () => ({ matches: false }) }
    global.document = make(true, null)
    for (const id of NEW) assert.equal(fx.fxOn(id), id === 'names', `${id} on a TV`)
    global.document = make(true, 'names')
    assert.equal(fx.fxOn('names'), false)
    global.document = make(false, null)
    for (const id of NEW) assert.equal(fx.fxOn(id), true, `${id} on a computer`)
    global.document = make(false, 'fold tabslide')
    assert.equal(fx.fxOn('fold'), false)
    assert.equal(fx.fxOn('tabslide'), false)
    assert.equal(fx.fxOn('moves'), true)
  } finally {
    global.document = before.document
    global.window = before.window
  }
})

test('a first load, or a drag, is left alone; one card in or a few out is the small change; a search or sort is the big one', opts, () => {
  const base = { before: 10, after: 10, added: 0, removed: 0, moved: false }
  assert.equal(rules.listChange({ ...base, before: 0, after: 10, added: 10 }), 'none', 'first load')
  assert.equal(rules.listChange({ ...base, added: 1, after: 11 }), 'small')
  assert.equal(rules.listChange({ ...base, removed: 3, after: 7 }), 'small')
  assert.equal(rules.listChange({ ...base, removed: 4, after: 6 }), 'big', 'a filter that drops four')
  assert.equal(rules.listChange({ ...base, added: 3, removed: 3 }), 'big', 'a search that swaps cards')
  assert.equal(rules.listChange({ ...base, moved: true, added: 1, removed: 1 }), 'big', 'a sort')
  assert.equal(rules.listChange({ ...base, moved: true, added: 1, removed: 1, dragging: true }), 'none', 'a drop has already moved')
  assert.equal(rules.listChange({ ...base, removed: 2, dragging: true, after: 8 }), 'none')
  assert.equal(rules.listChange(base), 'none')
  assert.equal(rules.listChange({ ...base, before: 0, after: 1, added: 1, playing: true }), 'small', 'the first Now Playing banner drops in')
  assert.equal(rules.listChange({ ...base, before: 0, after: 1, added: 1 }), 'none')
  assert.equal(rules.listChange({ before: 12, after: 0, added: 0, removed: 12, moved: false }), 'big', 'a search with no matches')
})

test('the list slides in from the side of the tab picked', opts, () => {
  assert.equal(rules.slideDirection(0, 2), 1)
  assert.equal(rules.slideDirection(3, 1), -1)
  assert.equal(rules.slideDirection(1, 1), 0)
  assert.equal(rules.slideDirection(-1, 1), 0, 'no tab was picked before')
  assert.equal(rules.slideDirection(1, -1), 0)
})

test('what a sync added and took off is found by id', opts, () => {
  assert.deepEqual(rules.diffIds(['a', 'b', 'c'], ['a', 'c', 'd']), { added: ['d'], removed: ['b'] })
  assert.deepEqual(rules.diffIds([], ['a']), { added: ['a'], removed: [] })
  assert.deepEqual(rules.diffIds(['a'], ['a']), { added: [], removed: [] })
})

test('a removed addon stays where it was until the gap closes', opts, () => {
  const m = rules.mergeWithRemoved(['cinemeta', 'watchhub', 'opensubs', 'trakt'], ['cinemeta', 'opensubs', 'anime', 'trakt'])
  assert.deepEqual(m.order, ['cinemeta', 'watchhub', 'opensubs', 'anime', 'trakt'])
  assert.deepEqual(m.added, ['anime'])
  assert.deepEqual(m.removed, ['watchhub'])
  // The first one gone goes back to the top; two in a row keep their order.
  assert.deepEqual(rules.mergeWithRemoved(['x', 'y', 'z'], ['z']).order, ['x', 'y', 'z'])
  assert.deepEqual(rules.mergeWithRemoved(['a', 'x', 'y', 'b'], ['a', 'b']).order, ['a', 'x', 'y', 'b'])
  assert.deepEqual(rules.mergeWithRemoved(['a'], ['a']), { order: ['a'], added: [], removed: [] })
})

test('the page only jumps to a new card that is out of sight', opts, () => {
  assert.equal(rules.needsJump(300, 420, 800, 60), false, 'in the middle of the screen')
  assert.equal(rules.needsJump(796, 916, 800, 60), true, 'just under the fold')
  assert.equal(rules.needsJump(1500, 1620, 800, 60), true, 'far below')
  assert.equal(rules.needsJump(-400, -280, 800, 60), true, 'above')
  assert.equal(rules.needsJump(40, 160, 800, 60), false, 'partly under the top bar is still seen')
  assert.equal(rules.needsJump(700, 900, 800, 60), false, 'the top of it is showing')
})

test('a change right after a press is probably the person’s own', opts, () => {
  assert.equal(rules.isRecent(5000, 3000), true)
  assert.equal(rules.isRecent(20000, 3000), false)
  assert.equal(rules.isRecent(5000, 0), false, 'nothing was pressed yet')
  assert.equal(rules.isRecent(2000, 3000), false, 'a clock that went back')
  assert.equal(rules.isRecent(4400, 3000, 1500), true)
  assert.equal(rules.isRecent(4600, 3000, 1500), false)
})

test('a long name slides just far enough, never rushed and never a crawl', opts, () => {
  assert.equal(rules.nameSlide(120, 120), null, 'it fits')
  assert.equal(rules.nameSlide(121, 120), null, 'a pixel over is not worth moving for')
  const a = rules.nameSlide(220, 120)
  assert.equal(a.distance, 102)
  assert.equal(a.ms, 2244)
  assert.equal(rules.nameSlide(130, 120).ms, 700, 'a short slide still takes a moment')
  assert.equal(rules.nameSlide(2000, 100).ms, 4000, 'a very long name does not crawl')
})

test('a swipe closes a message by distance or by a quick flick, and a short slow drag springs back', opts, () => {
  assert.equal(rules.swipeCloses(120, 380), true, 'past the cap')
  assert.equal(rules.swipeCloses(-120, 380), true, 'either side')
  assert.equal(rules.swipeCloses(60, 380), false, 'a short drag')
  assert.equal(rules.swipeCloses(40, 380, 0.8), true, 'a quick flick')
  assert.equal(rules.swipeCloses(10, 380, 2), false, 'a twitch is not a flick')
  assert.equal(rules.swipeCloses(60, 120), true, 'a narrow message needs a third of its width, at least 56')
  assert.equal(rules.swipeCloses(50, 120), false)
})
