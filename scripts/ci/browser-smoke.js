// Browser smoke test for the Checks workflow: opens every admin page of a
// fresh private install in Chromium, on a computer and on a phone, and fails
// when a page crashes - an error thrown in the page, Next's "Application
// error" screen, or a page that answers 500. Type checks and the build can't
// catch a page that builds fine and then falls over when it opens.
//
// Expects the backend on :4000 and the frontend on :3000 (see checks.yml).
// Usage: node scripts/ci/browser-smoke.js [baseUrl]
// BROWSER=webkit runs it in WebKit; Chromium by default.

const path = require('path')
const playwright = require(require.resolve('playwright', { paths: [path.join(__dirname, '..', '..', 'client')] }))
const ENGINE = ['chromium', 'webkit'].includes(process.env.BROWSER) ? process.env.BROWSER : 'chromium'

const BASE = process.argv[2] || 'http://127.0.0.1:3000'
const PAGES = [
  '/users', '/groups', '/addons', '/activity', '/discover', '/catalogs', '/catalogs/nuvio-collections',
  '/catalogs/aiostreams-collections', '/invitations', '/vault', '/metrics', '/tasks', '/tasks/aiosync',
  '/settings', '/themes', '/guides', '/changelog',
]
const SIZES = [
  { name: 'computer', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]
// Noise that says nothing about the page: a fresh install has no TMDb key,
// no outside servers and no avatars, so those requests fail on purpose.
const IGNORED = [/Failed to load resource/i, /net::ERR_/i, /ResizeObserver loop/i]

async function waitForServer(url, ms = 120000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try { if ((await fetch(url)).status < 500) return } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`${url} did not come up`)
}

async function main() {
  await waitForServer(`${BASE}/api/health`)
  await waitForServer(`${BASE}/users`)
  const browser = await playwright[ENGINE].launch()
  const failures = []
  try {
    for (const size of SIZES) {
      const context = await browser.newContext({ viewport: size.viewport, isMobile: !!size.isMobile, hasTouch: !!size.hasTouch, serviceWorkers: 'block' })
      for (const route of PAGES) {
        const page = await context.newPage()
        const problems = []
        page.on('pageerror', (e) => problems.push(`error in the page: ${String(e?.message || e).split('\n')[0]}`))
        page.on('console', (m) => {
          if (m.type() === 'error' && !IGNORED.some((re) => re.test(m.text()))) problems.push(`console error: ${m.text().split('\n')[0].slice(0, 200)}`)
        })
        let status = 0
        try {
          const res = await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 60000 })
          status = res ? res.status() : 0
          await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
          await page.waitForTimeout(1000)
          const text = await page.locator('body').innerText().catch(() => '')
          if (/Application error: a (client|server)-side exception has occurred/i.test(text)) problems.push('Next showed "Application error"')
          if (text.trim().length < 20) problems.push('the page is empty')
        } catch (e) {
          problems.push(`did not load: ${String(e?.message || e).split('\n')[0]}`)
        }
        if (status >= 500) problems.push(`answered ${status}`)
        const line = `${size.name.padEnd(8)} ${route.padEnd(36)} ${problems.length ? 'FAIL' : 'ok'}`
        console.log(line)
        for (const p of problems) console.log(`           - ${p}`)
        if (problems.length) failures.push(`${size.name} ${route}`)
        await page.close()
      }
      await context.close()
    }
  } finally {
    await browser.close()
  }
  if (failures.length) {
    console.error(`\n${failures.length} page(s) failed: ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log(`\nAll ${PAGES.length * SIZES.length} page opens passed (${ENGINE}).`)
}

main().catch((e) => { console.error(e); process.exit(1) })
