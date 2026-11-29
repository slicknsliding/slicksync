// client/lib/pinnedMove.ts: drag and drop on a list that draws pinned cards
// first (Users, page design v2). The picture while dragging and the drop both
// come from pinnedMove, so these cases are what a person sees.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function load() {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', 'pinnedMove.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, () => ({}))
  return mod.exports
}

const lib = load()
const opts = { skip: !lib }
const pin = (key) => ({ key, pinned: true })
const card = (key) => ({ key, pinned: false })
const order = (keys) => keys.join(',')

test('with nothing pinned, a card lands on the place of the card it was dropped on', opts, () => {
  const list = [card('A'), card('B'), card('C'), card('D')]
  assert.equal(order(lib.pinnedMove(list, 'A', 'C')), 'B,C,A,D')
  assert.equal(order(lib.pinnedMove(list, 'D', 'B')), 'A,D,B,C')
  assert.equal(lib.pinnedMove(list, 'A', 'A'), null)
  assert.equal(lib.pinnedMove(list, 'A', 'nobody'), null)
})

test('pinned cards move among the pinned ones; others cannot go in front of them', opts, () => {
  const list = [pin('Alex'), pin('Riley'), card('Sam'), card('LR'), card('MN')]
  assert.equal(order(lib.pinnedMove(list, 'Riley', 'Alex')), 'Riley,Alex,Sam,LR,MN')
  // A pinned card dragged among the others stops at the end of the pinned ones.
  assert.equal(order(lib.pinnedMove(list, 'Alex', 'MN')), 'Riley,Alex,Sam,LR,MN')
  // Already the last pinned one, dragged among the others: nothing moves.
  assert.equal(lib.pinnedMove(list, 'Riley', 'LR'), null)
  // A card dragged onto a pinned one goes first among the others.
  assert.equal(order(lib.pinnedMove(list, 'MN', 'Alex')), 'Alex,Riley,MN,Sam,LR')
  assert.equal(order(lib.pinnedMove(list, 'Sam', 'MN')), 'Alex,Riley,LR,MN,Sam')
})

test('a list showing only some people reorders those and leaves everyone else in place', opts, () => {
  // Search or a filter shows Sam, Alex and LR; Hidden and Kim are not in the list.
  const next = lib.pinnedMove([card('Sam'), card('Alex'), card('LR')], 'LR', 'Sam')
  assert.equal(order(next), 'LR,Sam,Alex')
  assert.equal(order(lib.slotFill(['Sam', 'Hidden', 'Alex', 'Kim', 'LR'], next)), 'LR,Hidden,Sam,Kim,Alex')
})

test('while dragging, each card slides to the place the drop will give it, without stretching', opts, () => {
  const items = [pin('P'), card('A'), card('B'), card('C')]
  const rects = [0, 1, 2, 3].map((i) => ({ left: i * 100, top: 0, width: 90, height: i === 1 ? 60 : 120 }))
  const strategy = lib.pinnedStrategy(items)
  // Dragging C onto P: C goes first among the unpinned, so A and B shift one place right and P stays.
  const at = (index) => strategy({ rects, activeIndex: 3, overIndex: 0, index, activeNodeRect: null })
  assert.equal(at(0), null)
  assert.deepEqual(at(1), { x: 100, y: 0, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(2), { x: 100, y: 0, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(3), { x: -200, y: 0, scaleX: 1, scaleY: 1 })
})

test('in a single column, rows of different heights stack again without overlap or gaps', opts, () => {
  // A (100 tall), a (40), then B (100); 10 between rows.
  const items = [card('A'), card('a'), card('B')]
  const rects = [{ left: 0, top: 0, width: 300, height: 100 }, { left: 0, top: 110, width: 300, height: 40 }, { left: 0, top: 160, width: 300, height: 100 }]
  const strategy = lib.pinnedStrategy(items)
  const at = (index) => strategy({ rects, activeIndex: 2, overIndex: 0, index, activeNodeRect: null })
  // B goes first: A now starts at 110 (B's 100 + 10), a at 220.
  assert.deepEqual(at(0), { x: 0, y: 110, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(1), { x: 0, y: 110, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(2), { x: 0, y: -160, scaleX: 1, scaleY: 1 })
})
