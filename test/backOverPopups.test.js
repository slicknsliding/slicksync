// client/lib/backCloses.ts, the listening part: Back over popups that were
// closed some other way, run against a browser history made of plain objects.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

function load(window) {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', 'backCloses.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'window', outputText)(mod, mod.exports, window)
  return mod.exports
}

function browser() {
  const entries = [{ page: 'users' }]
  let at = 0
  let pop = null
  const go = (n) => { if (entries[at + n]) { at += n; pop({ state: entries[at] }) } }
  const history = {
    get state() { return entries[at] },
    replaceState: (s) => { entries[at] = s },
    pushState: (s) => { entries.splice(at + 1, Infinity, s); at++ },
    back: () => go(-1),
    forward: () => go(1),
  }
  const window = { history, addEventListener: (_, f) => { pop = f }, removeEventListener() {}, setTimeout: () => 0, clearTimeout() {} }
  const lib = load(window)
  if (!lib) return null
  lib.watchBackCloses()
  return {
    lib, history,
    visit: (page) => history.pushState({ page }),
    page: () => entries[at].page,
    onWindow: () => !!entries[at].slickWindow,
    popups: (n) => { for (let i = 0; i < n; i++) lib.openWindowEntry(() => {})() },
  }
}
const opts = { skip: !browser() }

for (const n of [0, 1, 2, 7]) {
  test(`one Back leaves the page after ${n} closed popups`, opts, () => {
    const b = browser()
    b.visit('in-step')
    b.popups(n)
    b.history.back()
    assert.equal(b.page(), 'users')
  })
}

test('coming back to a page with closed popups stops at that page', opts, () => {
  const b = browser()
  b.visit('in-step')
  b.popups(3)
  b.visit('tasks')
  b.history.back()
  assert.equal(b.page(), 'in-step')
  assert.equal(b.onWindow(), false)
  b.history.back()
  assert.equal(b.page(), 'users')
})

test('leaving stops at the page before, popups closed there included', opts, () => {
  const b = browser()
  b.popups(2)
  b.visit('in-step')
  b.popups(2)
  b.history.back()
  assert.equal(b.page(), 'users')
  assert.equal(b.onWindow(), false)
})

test('Back still only closes an open popup, over closed ones too', opts, () => {
  const b = browser()
  b.visit('in-step')
  b.popups(2)
  let closed = 0
  b.lib.openWindowEntry(() => { closed++ })
  b.history.back()
  assert.equal(closed, 1)
  assert.equal(b.page(), 'in-step')
})
