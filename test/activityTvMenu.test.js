// TV: the remote reaches an Activity poster's menu. A component can't run
// under node:test, so this pins the wiring in the page source.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const src = fs.readFileSync(path.join(__dirname, '..', 'client', 'app', '(admin)', 'activity', 'page.tsx'), 'utf8')
const card = src.slice(src.indexOf('const ActivityCardGrid = memo'), src.indexOf('const ActivityRowV2 = memo'))

test('the poster card lights its ... on Right and OK opens the menu', () => {
  assert.match(card, /dir === 'right' && !lit\) \{ setLit\(true\); return false; \}/)
  assert.match(card, /lit && onMenu \? openMenuFromRemote\(\) : onOpenDetails/)
  assert.match(card, /if \(dir === 'left'\) return false/)
})

test('the button is TV only and sits at the poster bottom-right', () => {
  assert.match(card, /\{focusable && onMenu && \(\s*<button[\s\S]*?absolute bottom-2 right-2 z-\[2\]/)
  assert.match(card, /focusable && onMenu \? 'absolute bottom-\[17px\] right-12'/)
})

test('the grid gets the menu handler on TV too; the list keeps none', () => {
  const grid = src.slice(src.indexOf('<ActivityCardGrid\n'))
  assert.match(grid.slice(0, 400), /onMenu=\{handleMenu\}\s+focusable=\{isTV\}/)
  assert.match(src, /<ActivityCard\n[\s\S]*?onMenu=\{isTV \? undefined : handleMenu\}/)
})
