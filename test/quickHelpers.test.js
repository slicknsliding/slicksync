// client/lib/quickHelpers.ts and client/lib/effects.ts: the three motions that
// bring something into view (a picked tab, an opened section, cards that rise)
// and the four small helpers under Pages and cards (a clear button in search
// boxes, tap anywhere on a setting, a paste button, sync progress in the tab
// name). The decisions behind them are plain functions, so these cases are
// what a person sees: how far a row of tabs scrolls, how far the page scrolls
// to show an opened section, what the browser tab says, and what a Reset's
// Undo message says.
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
const opts = { skip: !q || !fx }

test('the three motions are in the Effects list, on by default and after the earlier ones', opts, () => {
  const ids = fx.EFFECTS.map((e) => e.id)
  assert.deepEqual(ids.slice(-4, -1), ['tabview', 'foldview', 'lift'])
  for (const id of ['tabview', 'foldview', 'lift']) {
    const e = fx.EFFECTS.find((x) => x.id === id)
    assert.equal(e.on, true)
    assert.ok(e.title.length > 2 && e.line.length > 10)
    assert.ok(!/[—–]/.test(e.title + e.line), `${id}: no dashes in the words`)
  }
})

test('the helpers are on by default, each once, and a choice is only kept where it differs', opts, () => {
  const ids = ['clear', 'rowtap', 'paste', 'tabtitle', 'back', 'swipe', 'shiftrange', 'topbar', 'firstfield', 'recent', 'listrefresh', 'nextperson', 'drafts', 'keyboard']
  assert.deepEqual(q.HELPERS.map((h) => h.id), ids)
  assert.equal(new Set(q.HELPERS.map((h) => h.id)).size, ids.length)
  for (const h of q.HELPERS) {
    assert.equal(h.on, true)
    assert.equal(q.helperChoice(undefined, h.id), true)
    assert.ok(!/[—–]/.test(h.title + h.line), `${h.id}: no dashes in the words`)
  }
  const off = q.withHelper(undefined, 'paste', false)
  assert.deepEqual(off, { paste: false })
  assert.equal(q.helperChoice(off, 'paste'), false)
  assert.equal(q.helperChoice(off, 'clear'), true)
  // Switching it back on leaves nothing saved, so a Reset has nothing to undo.
  assert.equal(q.withHelper(off, 'paste', true), undefined)
  assert.deepEqual(q.withHelper(off, 'clear', false), { paste: false, clear: false })
})

test('a picked tab half under the edge scrolls just enough to show whole', opts, () => {
  const box = { left: 0, right: 300 }
  // Half under the right edge: moves along by what is hidden plus the room kept clear of the edge arrow.
  assert.equal(q.fitScrollLeft(box, 100, { left: 250, right: 350 }), 100 + (350 - (300 - 30)))
  // Half under the left edge: moves back.
  assert.equal(q.fitScrollLeft(box, 100, { left: -40, right: 60 }), 100 - (30 - -40))
  // Already showing: stays put.
  assert.equal(q.fitScrollLeft(box, 100, { left: 60, right: 160 }), 100)
  // Never past the start.
  assert.equal(q.fitScrollLeft(box, 10, { left: -40, right: 60 }), 0)
  // A smaller gap for a row with no edge arrows.
  assert.equal(q.fitScrollLeft(box, 0, { left: 250, right: 310 }, 12), 22)
  // A tab wider than the room: its start shows.
  assert.equal(q.fitScrollLeft({ left: 0, right: 100 }, 0, { left: 50, right: 400 }), 20)
})

test('an opened section glides the page only as far as shows it, keeping its name on screen', opts, () => {
  // Already on screen: nothing.
  assert.equal(q.foldScroll({ headTop: 300, bodyBottom: 600, viewHeight: 800, inset: 60 }), 0)
  // Ends under the bottom edge: just enough to show the whole body (plus the margin).
  assert.equal(q.foldScroll({ headTop: 500, bodyBottom: 1000, viewHeight: 800, inset: 60 }), 1000 - (800 - 16))
  // Taller than the screen: the name goes up under the top bar instead of losing it.
  assert.equal(q.foldScroll({ headTop: 500, bodyBottom: 2000, viewHeight: 800, inset: 60 }), 500 - 60 - 16)
  // Never upward, and a hair of a move is none.
  assert.equal(q.foldScroll({ headTop: 20, bodyBottom: 2000, viewHeight: 800, inset: 60 }), 0)
  assert.equal(q.foldScroll({ headTop: 100, bodyBottom: 784.5, viewHeight: 800, inset: 60 }), 0)
})

test('the tab name carries the sync progress in place of the page name, and the unread count stays in front', opts, () => {
  assert.equal(q.progressText(2, 6), 'Syncing 3 of 6')
  assert.equal(q.progressText(5, 6), 'Syncing 6 of 6')
  // The last one counted past the end is held at the total.
  assert.equal(q.progressText(6, 6), 'Syncing 6 of 6')
  assert.equal(q.composeTitle('SlickSync - Users', 0, null), 'SlickSync - Users')
  assert.equal(q.composeTitle('SlickSync - Users', 3, null), '(3) SlickSync - Users')
  assert.equal(q.composeTitle('SlickSync - Users', 0, 'Syncing 3 of 6'), 'Syncing 3 of 6 · SlickSync')
  assert.equal(q.composeTitle('SlickSync - Users', 2, 'Syncing 3 of 6'), '(2) Syncing 3 of 6 · SlickSync')
  assert.equal(q.composeTitle('SlickSync - Users', 120, 'All synced'), '(99+) All synced · SlickSync')
  // The count in front is what the tab strips back off a title the page has just set.
  assert.equal('(3) SlickSync - Users'.replace(q.COUNT_PREFIX, ''), 'SlickSync - Users')
  assert.equal('(99+) SlickSync'.replace(q.COUNT_PREFIX, ''), 'SlickSync')
  assert.equal('SlickSync (beta)'.replace(q.COUNT_PREFIX, ''), 'SlickSync (beta)')
})

test('when Sync All ends the tab says how it went: all synced only when every one worked', opts, () => {
  assert.equal(q.syncDoneText(6, 6), 'All synced')
  assert.equal(q.syncDoneText(4, 6), 'Synced 4 of 6')
  assert.equal(q.syncDoneText(0, 6), 'Sync failed')
  assert.equal(q.syncDoneText(1, 1), 'All synced')
  assert.equal(q.syncDoneText(0, 1), 'Sync failed')
  // Not counted: as before, all synced.
  assert.equal(q.syncDoneText(undefined, 6), 'All synced')
  assert.equal(q.composeTitle('SlickSync - Users', 3, q.syncDoneText(4, 6)), '(3) Synced 4 of 6 · SlickSync')
})

test('the Undo message says how many switches went back on', opts, () => {
  assert.equal(q.switchesBackOn(3), 'Three switches went back on.')
  assert.equal(q.switchesBackOn(1), 'One switch went back on.')
  assert.equal(q.switchesBackOn(14), '14 switches went back on.')
})
