const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { createOldFiles, KEEP_BUILDS } = require('../scripts/next-old-files')

// A build's static folder: { 'chunks/a.js': 'contents', ... }
function writeBuild(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true })
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), body)
  }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oldfiles-'))
  const staticDir = path.join(root, 'static')
  const storeDir = path.join(root, 'data', 'kept-page-files')
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  // One "update": the static folder becomes the new build's, and a new server starts.
  const start = (buildId, files) => {
    writeBuild(staticDir, files)
    const o = createOldFiles({ staticDir, storeDir, buildId, log: () => {} })
    return { o, result: o.keepThisBuild() }
  }
  return { root, staticDir, storeDir, start, done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

// A real server with the wrapper in front of a stand-in for Next that answers 404.
async function serve(o, fn) {
  let reachedNext = 0
  const server = http.createServer(o.withOldFiles((req, res) => { reachedNext++; res.writeHead(404); res.end('next 404') }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try { await fn(base, () => reachedNext) } finally { await new Promise((r) => server.close(r)) }
}

const A = { 'chunks/a1.js': 'console.log("a1")', 'chunks/shared.js': 'shared', 'css/a.css': 'body{}', 'media/font.woff2': 'FONT', 'buildA/_buildManifest.js': 'self.A=1' }
const B = { 'chunks/b1.js': 'console.log("b1")', 'chunks/shared.js': 'shared', 'css/b.css': 'p{}', 'media/font.woff2': 'FONT', 'buildB/_buildManifest.js': 'self.B=1' }

test('after an update, a file only the earlier build had is still answered', async () => {
  const t = setup()
  try {
    assert.equal(t.start('buildA', A).result.ok, true)
    const { o, result } = t.start('buildB', B)
    assert.equal(result.ok, true)
    await serve(o, async (base, reachedNext) => {
      const js = await fetch(`${base}/_next/static/chunks/a1.js`)
      assert.equal(js.status, 200)
      assert.equal(await js.text(), 'console.log("a1")')
      assert.match(js.headers.get('content-type'), /^application\/javascript/)
      assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable')
      assert.equal(js.headers.get('x-content-type-options'), 'nosniff')
      const css = await fetch(`${base}/_next/static/css/a.css?v=1`)
      assert.equal(css.status, 200)
      assert.match(css.headers.get('content-type'), /^text\/css/)
      assert.equal((await fetch(`${base}/_next/static/buildA/_buildManifest.js`)).status, 200)
      const head = await fetch(`${base}/_next/static/chunks/a1.js`, { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-length'), String('console.log("a1")'.length))
      assert.equal(await head.text(), '')
      assert.equal(reachedNext(), 0)
    })
  } finally { t.done() }
})

test("this build's own files, and everything else, still go to Next", async () => {
  const t = setup()
  try {
    t.start('buildA', A)
    const { o } = t.start('buildB', B)
    await serve(o, async (base, reachedNext) => {
      for (const p of [
        '/_next/static/chunks/b1.js', // this build has it
        '/_next/static/chunks/shared.js', // both have it: Next's own answer
        '/_next/static/chunks/never-existed.js',
        '/', '/users', '/api/health', '/_next/image?url=x',
      ]) assert.equal((await fetch(base + p)).status, 404, p)
      assert.equal(reachedNext(), 7)
      // Not a read: never answered from the copies.
      assert.equal((await fetch(`${base}/_next/static/chunks/a1.js`, { method: 'POST' })).status, 404)
    })
  } finally { t.done() }
})

test('a path that climbs out of the folder is never answered from the copies', async () => {
  const t = setup()
  try {
    fs.writeFileSync(path.join(t.root, 'data', 'secret.txt'), 'SECRET')
    t.start('buildA', A)
    const { o } = t.start('buildB', B)
    for (const url of [
      '/_next/static/../secret.txt', '/_next/static/../../data/secret.txt', '/_next/static/chunks/../../../secret.txt',
      '/_next/static/%2e%2e/secret.txt', '/_next/static/%2e%2e%2f%2e%2e%2fsecret.txt', '/_next/static/..%5c..%5csecret.txt',
      '/_next/static/chunks/a1.js/../../../secret.txt', '/_next/static/%00', '/_next/static/%zz', '/_next/static/', '/_next/static/chunks',
      '/_next/static/files/../builds.json', '/_next/static//chunks/a1.js',
    ]) assert.equal(o.keptFileFor('GET', url), null, url)
    assert.ok(o.keptFileFor('GET', '/_next/static/chunks/a1.js'))
    assert.equal(o.keptFileFor('GET', '/_next/static/builds.json'), null)
  } finally { t.done() }
})

test(`the ${KEEP_BUILDS - 1} builds before this one are kept, older files go`, () => {
  const t = setup()
  try {
    const build = (n) => ({ [`chunks/only-${n}.js`]: `only ${n}`, 'chunks/shared.js': 'shared', [`b${n}/_buildManifest.js`]: `m${n}` })
    let last
    for (let n = 1; n <= KEEP_BUILDS + 2; n++) last = t.start(`b${n}`, build(n))
    const newest = KEEP_BUILDS + 2
    for (let n = 1; n <= newest; n++) {
      const there = fs.existsSync(path.join(t.storeDir, 'files', 'chunks', `only-${n}.js`))
      assert.equal(there, n > newest - KEEP_BUILDS, `only-${n}.js`)
      const hit = last.o.keptFileFor('GET', `/_next/static/chunks/only-${n}.js`)
      // The current build's own file is Next's to answer; the kept ones before it are ours.
      assert.equal(!!hit, n > newest - KEEP_BUILDS && n !== newest, `lookup only-${n}.js`)
    }
    assert.equal(fs.existsSync(path.join(t.storeDir, 'files', 'b1')), false, 'an emptied folder is removed')
    const builds = JSON.parse(fs.readFileSync(path.join(t.storeDir, 'builds.json'), 'utf8'))
    assert.deepEqual(builds.map((b) => b.id), ['b3', 'b4', 'b5', 'b6'].slice(-KEEP_BUILDS))
  } finally { t.done() }
})

test('starting the same build again, or going back to an earlier one, loses nothing', async () => {
  const t = setup()
  try {
    t.start('buildA', A)
    t.start('buildB', B)
    assert.equal(t.start('buildB', B).result.copied, 0)
    const back = t.start('buildA', A) // rolled back: a tab from B still finds B's files
    assert.ok(back.o.keptFileFor('GET', '/_next/static/chunks/b1.js'))
    assert.equal(back.o.keptFileFor('GET', '/_next/static/chunks/a1.js'), null)
    const builds = JSON.parse(fs.readFileSync(path.join(t.storeDir, 'builds.json'), 'utf8'))
    assert.deepEqual(builds.map((b) => b.id), ['buildB', 'buildA'])
  } finally { t.done() }
})

test('a damaged list, a half-written copy or a folder that cannot be written never stops anything', async () => {
  const t = setup()
  try {
    t.start('buildA', A)
    fs.writeFileSync(path.join(t.storeDir, 'builds.json'), '{not json')
    fs.writeFileSync(path.join(t.storeDir, 'files', 'chunks', 'zz.js.part-999'), 'half')
    const { o, result } = t.start('buildB', B)
    assert.equal(result.ok, true)
    // With the list gone, only this build is known: the stray and A's files are cleared out.
    assert.equal(fs.existsSync(path.join(t.storeDir, 'files', 'chunks', 'zz.js.part-999')), false)
    assert.equal(o.keptFileFor('GET', '/_next/static/chunks/a1.js'), null)

    // The store is a file, not a folder: nothing can be written there.
    const blocked = path.join(t.root, 'blocked')
    fs.writeFileSync(blocked, 'x')
    const said = []
    const bad = createOldFiles({ staticDir: t.staticDir, storeDir: blocked, buildId: 'buildC', log: (m) => said.push(m) })
    assert.equal(bad.keepThisBuild().ok, false)
    assert.equal(bad.keepThisBuild().ok, false)
    assert.equal(said.length, 1, 'said once')
    await serve(bad, async (base, reachedNext) => {
      assert.equal((await fetch(`${base}/_next/static/chunks/b1.js`)).status, 404)
      assert.equal(reachedNext(), 1)
    })
    // Nothing set up at all (no build id): every request simply goes on.
    const none = createOldFiles({})
    assert.equal(none.keepThisBuild().ok, false)
    assert.equal(none.keptFileFor('GET', '/_next/static/chunks/a1.js'), null)
  } finally { t.done() }
})

test('a kept file that vanished from disk falls through to Next instead of failing', async () => {
  const t = setup()
  try {
    t.start('buildA', A)
    const { o } = t.start('buildB', B)
    fs.unlinkSync(path.join(t.storeDir, 'files', 'chunks', 'a1.js'))
    await serve(o, async (base, reachedNext) => {
      assert.equal((await fetch(`${base}/_next/static/chunks/a1.js`)).status, 404)
      assert.equal(reachedNext(), 1)
    })
  } finally { t.done() }
})
