// "Database update didn't finish": the start.sh block that leaves the status,
// and the server side that turns it into an alert, a Recent entry and the
// warning box. A failed update must never stop the boot.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const status = require('../server/utils/dbUpdateStatus')
const signals = require('../server/utils/superadminAlerts')

// ------------------------------------------------------------ start.sh block

const startSh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8')
const block = startSh.split('# >>> db-update-status')[1].split('# <<< db-update-status')[0]
const hasSh = spawnSync('sh', ['-c', 'true']).status === 0

function runBlock(pushCmd, { keepOld = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbstatus-'))
  if (keepOld) fs.writeFileSync(path.join(dir, 'db-update.json'), keepOld)
  // set -e like start.sh, and a line after the block that must still run.
  const script = `set -e\n${block}\necho BOOT_CONTINUES\n`
  const r = spawnSync('sh', ['-c', script], {
    env: { ...process.env, SLICKSYNC_DATA_DIR: dir, DB_PUSH_CMD: pushCmd, DATABASE_URL: 'postgresql://u:secret@h/db' },
    encoding: 'utf8',
  })
  const file = path.join(dir, 'db-update.json')
  const out = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  fs.rmSync(dir, { recursive: true, force: true })
  return { r, out }
}

test('start.sh stays LF and the block is present', () => {
  assert.ok(!startSh.includes('\r'))
  assert.ok(block.includes('DB_PUSH_CMD'))
})

test('start.sh: a failing push leaves "failed" and the boot goes on', { skip: !hasSh }, () => {
  const { r, out } = runBlock('false')
  assert.match(r.stdout, /BOOT_CONTINUES/)
  const j = JSON.parse(out)
  assert.equal(j.status, 'failed')
  assert.equal(j.left, null)
  assert.ok(!out.includes('secret'), 'no database address in the status')
})

test('start.sh: the helper\'s own count is kept', { skip: !hasSh }, () => {
  const fake = path.join(os.tmpdir(), `fake-push-${process.pid}.sh`)
  fs.writeFileSync(fake, 'printf \'{"status":"failed","left":2}\' > "$SLICKSYNC_DATA_DIR/db-update.json"\nexit 1\n')
  try {
    const { r, out } = runBlock(`sh ${fake.replace(/\\/g, '/')}`)
    assert.match(r.stdout, /BOOT_CONTINUES/)
    assert.deepEqual(JSON.parse(out), { status: 'failed', left: 2 })
  } finally { fs.rmSync(fake, { force: true }) }
})

test('start.sh: a clean push leaves "ok" and a stale failure is not carried over', { skip: !hasSh }, () => {
  const { r, out } = runBlock('true', { keepOld: '{"status":"failed","left":3}' })
  assert.match(r.stdout, /BOOT_CONTINUES/)
  assert.equal(JSON.parse(out).status, 'ok')
})

test('start.sh: an unwritable data folder does not stop the boot', { skip: !hasSh }, () => {
  const r = spawnSync('sh', ['-c', `set -e\n${block}\necho BOOT_CONTINUES\n`], {
    env: { ...process.env, SLICKSYNC_DATA_DIR: '/nonexistent/nowhere', DB_PUSH_CMD: 'false' }, encoding: 'utf8',
  })
  assert.match(r.stdout, /BOOT_CONTINUES/)
})

// ------------------------------------------------------------------- server

function fakePrisma() {
  const settings = new Map()
  const alerts = []
  const subs = [{ id: 's1', endpoint: 'https://push.example.invalid/1', p256dh: 'p', auth: 'a' }]
  return {
    alerts, settings,
    superadminSetting: {
      findUnique: async ({ where }) => (settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null),
      upsert: async ({ where, create, update }) => { settings.set(where.key, settings.has(where.key) ? update.value : create.value) },
      deleteMany: async ({ where }) => { settings.delete(where.key) },
    },
    superadminAlert: {
      create: async ({ data }) => { const r = { id: `a${alerts.length + 1}`, ...data }; alerts.push(r); return r },
    },
    superadminPushSubscription: { findMany: async () => subs, delete: async () => {} },
  }
}

function withStatus(json) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbstatus-'))
  if (json) fs.writeFileSync(path.join(dir, 'db-update.json'), json)
  return dir
}

test('a failed update raises one alert, pushes the drawn text, and sets the box', async () => {
  const prisma = fakePrisma()
  const dir = withStatus('{"status":"failed","left":2,"at":"2026-12-16T10:00:00Z"}')
  const pushes = []
  const hooks = []
  const deps = { sendPush: async (_s, payload) => { pushes.push(payload); return 'ok' }, postDiscord: async (u, t) => { hooks.push(t) } }
  process.env.SUPERADMIN_NOTIFY_WEBHOOK_URL = 'https://discord.example.invalid/hook'
  try {
    assert.equal(await status.reportDbUpdate(prisma, { dataDir: dir, version: '1.115.0', deps }), 'failed')
    assert.equal(prisma.alerts.length, 1)
    assert.deepEqual({ type: prisma.alerts[0].type, count: prisma.alerts[0].count, shortId: prisma.alerts[0].shortId }, { type: 'dbUpdate', count: 2, shortId: '1.115.0' })
    assert.equal(pushes[0].title, 'Database update didn’t finish')
    assert.equal(pushes[0].body, 'v1.115.0 started with 2 changes left. Check the server log.')
    assert.match(hooks[0], /Database update didn’t finish/)
    const note = await status.getDbUpdateNote(prisma)
    assert.deepEqual({ version: note.version, left: note.left }, { version: '1.115.0', left: 2 })
    // Once per start: the file is gone, so reading again tells nobody.
    assert.equal(await status.reportDbUpdate(prisma, { dataDir: dir, version: '1.115.0', deps }), null)
    assert.equal(prisma.alerts.length, 1)
  } finally {
    delete process.env.SUPERADMIN_NOTIFY_WEBHOOK_URL
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the switch off: no alert, but the warning box still shows', async () => {
  const prisma = fakePrisma()
  prisma.settings.set('alerts', JSON.stringify({ dbUpdate: false }))
  const dir = withStatus('{"status":"failed","left":1}')
  try {
    await status.reportDbUpdate(prisma, { dataDir: dir, version: '1.115.0', deps: { sendPush: async () => 'ok' } })
    assert.equal(prisma.alerts.length, 0)
    assert.equal((await status.getDbUpdateNote(prisma)).left, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the count unknown reads plainly; a clean start clears the box; no file changes nothing', async () => {
  const prisma = fakePrisma()
  const dir = withStatus('{"status":"failed","left":null}')
  const pushes = []
  try {
    await status.reportDbUpdate(prisma, { dataDir: dir, version: '1.115.0', deps: { sendPush: async (_s, p) => { pushes.push(p); return 'ok' } } })
    assert.equal(pushes[0].body, 'v1.115.0 started before its database update finished. Check the server log.')
    assert.equal((await status.getDbUpdateNote(prisma)).left, null)
    assert.equal(await status.reportDbUpdate(prisma, { dataDir: dir }), null, 'no file: box stays')
    assert.ok(await status.getDbUpdateNote(prisma))
    fs.writeFileSync(path.join(dir, 'db-update.json'), '{"status":"ok"}')
    assert.equal(await status.reportDbUpdate(prisma, { dataDir: dir }), 'ok')
    assert.equal(await status.getDbUpdateNote(prisma), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('defaults: the Database update switch is on', () => {
  assert.equal(signals.DEFAULT_SETTINGS.dbUpdate, true)
})
