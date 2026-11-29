// client/lib/blockMove.ts: drag and drop on the Users page, where a person's
// separated people and profiles travel with them. The picture while dragging
// and the drop both come from blockMove, so these cases are what a person sees.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function load() {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', 'blockMove.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, () => ({}))
  return mod.exports
}

const lib = load()
const opts = { skip: !lib }
const head = (key) => ({ key, block: key, role: 'head' })
const member = (key, block) => ({ key, block, role: 'member' })
const profile = (key, block) => ({ key, block, role: 'profile' })
const pin = (key) => ({ key, block: key, role: 'pin' })

// Sam (Maya separated from his account, Kids and Grandma his profiles), Alex
// (Teens, Guest), Living Room (Jordan, Riley), Movie Night (Casey, Robin).
const PAGE = [
  head('Sam'), member('Maya', 'Sam'), profile('Kids', 'Sam'), profile('Grandma', 'Sam'),
  head('Alex'), profile('Teens', 'Alex'), profile('Guest', 'Alex'),
  head('LR'), profile('Jordan', 'LR'), profile('Riley', 'LR'),
  head('MN'), profile('Casey', 'MN'), profile('Robin', 'MN'),
]
const order = (keys) => keys.join(',')

test('a person moved up takes their whole block before the block they were dropped on', opts, () => {
  assert.equal(order(lib.blockMove(PAGE, 'Alex', 'Sam')), 'Alex,Teens,Guest,Sam,Maya,Kids,Grandma,LR,Jordan,Riley,MN,Casey,Robin')
})

test('dropped on any card of another block, a person lands beside that whole block', opts, () => {
  // Down onto one of Living Room's profiles: after Living Room's block, not inside it.
  assert.equal(order(lib.blockMove(PAGE, 'Alex', 'Jordan')), 'Sam,Maya,Kids,Grandma,LR,Jordan,Riley,Alex,Teens,Guest,MN,Casey,Robin')
  // Up onto Sam's separated person or profile: before Sam's block.
  assert.equal(order(lib.blockMove(PAGE, 'LR', 'Kids')), 'LR,Jordan,Riley,Sam,Maya,Kids,Grandma,Alex,Teens,Guest,MN,Casey,Robin')
  assert.equal(order(lib.blockMove(PAGE, 'MN', 'Teens')), 'Sam,Maya,Kids,Grandma,MN,Casey,Robin,Alex,Teens,Guest,LR,Jordan,Riley')
})

test('a person dropped on their own block does not move', opts, () => {
  assert.equal(lib.blockMove(PAGE, 'Sam', 'Kids'), null)
  assert.equal(lib.blockMove(PAGE, 'Sam', 'Sam'), null)
})

test('a profile moves among its own person’s profiles and nowhere else', opts, () => {
  assert.equal(order(lib.blockMove(PAGE, 'Grandma', 'Kids')), 'Sam,Maya,Grandma,Kids,Alex,Teens,Guest,LR,Jordan,Riley,MN,Casey,Robin')
  assert.equal(order(lib.blockMove(PAGE, 'Teens', 'Guest')), 'Sam,Maya,Kids,Grandma,Alex,Guest,Teens,LR,Jordan,Riley,MN,Casey,Robin')
  assert.equal(lib.blockMove(PAGE, 'Teens', 'Kids'), null, 'another person’s profile')
  assert.equal(lib.blockMove(PAGE, 'Kids', 'Maya'), null, 'a separated person, not a profile')
  assert.equal(lib.blockMove(PAGE, 'Kids', 'Sam'), null, 'the person themselves')
})

test('a separated person stays with the person they were separated from', opts, () => {
  assert.equal(lib.blockMove(PAGE, 'Maya', 'LR'), null)
  const two = [head('Sam'), member('Maya', 'Sam'), member('Ed', 'Sam'), profile('Kids', 'Sam'), head('Alex')]
  assert.equal(order(lib.blockMove(two, 'Ed', 'Maya')), 'Sam,Ed,Maya,Kids,Alex')
})

test('pinned cards move among the pinned ones; others cannot go in front of them', opts, () => {
  // Alex pinned: at the front on his own, his profiles keep his old place.
  const pinned = [pin('Alex'), pin('Riley'), head('Sam'), profile('Kids', 'Sam'), profile('Teens', 'Alex'), head('LR'), profile('Jordan', 'LR')]
  assert.equal(order(lib.blockMove(pinned, 'Riley', 'Alex')), 'Riley,Alex,Sam,Kids,Teens,LR,Jordan')
  // A pinned card dragged among the others stops at the end of the pinned ones.
  assert.equal(lib.blockMove(pinned, 'Alex', 'LR') ? order(lib.blockMove(pinned, 'Alex', 'LR')) : null, 'Riley,Alex,Sam,Kids,Teens,LR,Jordan')
  // A person dragged onto a pinned card goes first among the others.
  assert.equal(order(lib.blockMove(pinned, 'LR', 'Alex')), 'Alex,Riley,LR,Jordan,Sam,Kids,Teens')
  // Alex's profiles, left where Alex was, move as Alex's place.
  assert.equal(order(lib.blockMove(pinned, 'Sam', 'Teens')), 'Alex,Riley,Teens,Sam,Kids,LR,Jordan')
})

test('the order of people to save follows the blocks, pinned people keeping their place', opts, () => {
  const pinned = [pin('Alex'), head('Sam'), profile('Kids', 'Sam'), profile('Teens', 'Alex'), head('LR')]
  const next = lib.blockMove(pinned, 'LR', 'Sam')
  assert.equal(order(next), 'Alex,LR,Sam,Kids,Teens')
  const people = lib.blockPeople(pinned, next)
  // Alex's place is where his profiles are, so it is saved after Sam.
  assert.equal(order(people), 'LR,Sam,Alex')
  assert.equal(order(lib.slotFill(['Sam', 'Hidden', 'Alex', 'LR'], people)), 'LR,Hidden,Sam,Alex')
})

test('on the Profiles tab, reordering separated people leaves the main people where they are', opts, () => {
  // Runs for Alex (Maya, Ed, Teens) and Sam (Kim, Kids); Alex and Sam are not in the list.
  const tab = [member('Maya', 'Alex'), member('Ed', 'Alex'), profile('Teens', 'Alex'), member('Kim', 'Sam'), profile('Kids', 'Sam')]
  const next = lib.blockMove(tab, 'Ed', 'Maya')
  assert.equal(order(next), 'Ed,Maya,Teens,Kim,Kids')
  const people = lib.blockPeople(tab, next)
  assert.equal(order(people), 'Ed,Maya,Kim')
  assert.equal(order(lib.slotFill(['Sam', 'Alex', 'Maya', 'Kim', 'Ed'], people)), 'Sam,Alex,Ed,Maya,Kim')
})

test('while dragging, each card slides to the place the drop will give it, without stretching', opts, () => {
  const items = [head('A'), profile('a1', 'A'), head('B'), head('C')]
  const rects = [0, 1, 2, 3].map((i) => ({ left: i * 100, top: 0, width: 90, height: i === 1 ? 60 : 120 }))
  const strategy = lib.blockStrategy(items)
  // Dragging C onto A: C (the dragged card follows the pointer), then A, a1, B shift one place right.
  const at = (index) => strategy({ rects, activeIndex: 3, overIndex: 0, index, activeNodeRect: null })
  assert.deepEqual(at(0), { x: 100, y: 0, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(1), { x: 100, y: 0, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(2), { x: 100, y: 0, scaleX: 1, scaleY: 1 })
  // Over its own profile: nothing moves.
  assert.equal(strategy({ rects, activeIndex: 0, overIndex: 1, index: 2, activeNodeRect: null }), null)
})

test('in a single column, rows of different heights stack again without overlap or gaps', opts, () => {
  // A (100 tall) with its profile a1 (40), then B (100); 10 between rows.
  const items = [head('A'), profile('a1', 'A'), head('B')]
  const rects = [{ left: 0, top: 0, width: 300, height: 100 }, { left: 0, top: 110, width: 300, height: 40 }, { left: 0, top: 160, width: 300, height: 100 }]
  const strategy = lib.blockStrategy(items)
  const at = (index) => strategy({ rects, activeIndex: 2, overIndex: 0, index, activeNodeRect: null })
  // B goes first: A now starts at 110 (B's 100 + 10), a1 at 220.
  assert.deepEqual(at(0), { x: 0, y: 110, scaleX: 1, scaleY: 1 })
  assert.deepEqual(at(1), { x: 0, y: 110, scaleX: 1, scaleY: 1 })
})
