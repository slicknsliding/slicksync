// client/lib/saveWindow.ts (Ctrl+Enter saves the open window) and keyboardRoom
// in client/lib/quickHelpers.ts (windows rise above the phone keyboard).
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

const s = load('saveWindow.ts')
const q = load('quickHelpers.ts')
const opts = { skip: !s || !q }

function el(tagName, extra = {}) {
  const e = { tagName, pressed: 0, submitted: 0, getAttribute: () => null, click() { this.pressed++ }, ...extra }
  if (tagName === 'FORM') e.requestSubmit = () => { e.submitted++ }
  return e
}
const key = (o) => ({ key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...o })

test('only Enter with Ctrl or Cmd and nothing else is the save key', opts, () => {
  assert.equal(s.isSaveKey(key({})), true)
  assert.equal(s.isSaveKey(key({ ctrlKey: false, metaKey: true })), true)
  assert.equal(s.isSaveKey(key({ ctrlKey: false })), false)
  assert.equal(s.isSaveKey(key({ shiftKey: true })), false)
  assert.equal(s.isSaveKey(key({ key: 's' })), false)
  assert.equal(s.isSaveKey(key({ isComposing: true })), false)
  assert.equal(s.isSaveKey(key({ defaultPrevented: true })), false)
})

test('a marked button is pressed, a form is submitted, anything unclear does nothing', opts, () => {
  const b = el('BUTTON')
  assert.equal(s.pressSave([b]), true)
  assert.equal(b.pressed, 1)
  const f = el('FORM')
  assert.equal(s.pressSave([f]), true)
  assert.equal(f.submitted, 1)
  assert.equal(f.pressed, 0)
  assert.equal(s.pressSave([]), false)
  const a = el('BUTTON'), c = el('BUTTON')
  assert.equal(s.pressSave([a, c]), false)
  assert.equal(a.pressed + c.pressed, 0)
})

test('a disabled or hidden save is left alone', opts, () => {
  const off = el('BUTTON', { disabled: true })
  assert.equal(s.pressSave([off]), false)
  assert.equal(off.pressed, 0)
  const aria = el('BUTTON', { getAttribute: (n) => (n === 'aria-disabled' ? 'true' : null) })
  assert.equal(s.pressSave([aria]), false)
  const hidden = el('BUTTON', { getClientRects: () => [] })
  const shown = el('BUTTON', { getClientRects: () => [{}] })
  assert.equal(s.pressSave([hidden, shown]), true)
  assert.equal(hidden.pressed, 0)
  assert.equal(shown.pressed, 1)
})

test('keyboardRoom: the room above a keyboard, nothing when none is up or zoomed', opts, () => {
  // A 844 tall page, keyboard taking the bottom 300.
  assert.deepEqual(q.keyboardRoom({ innerHeight: 844, height: 544, offsetTop: 0, scale: 1 }), { top: 0, bottom: 300, height: 544 })
  // iOS scrolls the visible part down a little: the room moves with it.
  assert.deepEqual(q.keyboardRoom({ innerHeight: 844, height: 500, offsetTop: 44, scale: 1 }), { top: 44, bottom: 300, height: 500 })
  // A browser bar sliding away is not a keyboard.
  assert.equal(q.keyboardRoom({ innerHeight: 844, height: 790, offsetTop: 0, scale: 1 }), null)
  assert.equal(q.keyboardRoom({ innerHeight: 844, height: 844, offsetTop: 0, scale: 1 }), null)
  // Pinch zoom shrinks the visible part too.
  assert.equal(q.keyboardRoom({ innerHeight: 844, height: 400, offsetTop: 0, scale: 2 }), null)
})
