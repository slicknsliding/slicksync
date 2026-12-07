const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { bootRestore, checkLiveDb } = require('../scripts/boot-restore')
const { encryptBuffer, withInstallKeys } = require('../server/utils/dataBackup')
const { describeRestore, describeRestart, postBootNotes, writeAutoRestartFlag } = require('../server/utils/bootNotes')

const HEADER = 'SQLite format 3\0'
const good = (tag) => Buffer.from(`${HEADER}GOOD ${tag}`)
const bad = Buffer.from(`${HEADER}BAD pages`)
// Stand-in for the integrity check: the fake files say what they are.
const verify = (file) => {
  const t = fs.readFileSync(file).toString('latin1')
  if (t.includes('GOOD')) return { verified: true }
  return { verified: false, reason: 'integrity_check did not return ok' }
}

function setup({ enabled = true, passphrase = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootrestore-'))
  fs.mkdirSync(path.join(dir, 'backup', 'data'), { recursive: true })
  if (enabled !== null) fs.writeFileSync(path.join(dir, 'data-backup-settings.json'), JSON.stringify({ enabled }))
  if (passphrase) fs.writeFileSync(path.join(dir, 'backup-targets.json'), JSON.stringify({ encryptPassphrase: passphrase }))
  return { dir, db: path.join(dir, 'sqlite.db') }
}
function snap(dir, stamp, bytes, passphrase) {
  const name = `data-snapshot-${stamp}.db.gz${passphrase ? '.enc' : ''}`
  const gz = zlib.gzipSync(bytes)
  fs.writeFileSync(path.join(dir, 'backup', 'data', name), passphrase ? encryptBuffer(passphrase, withInstallKeys(gz, [Buffer.alloc(32, 1).toString('base64')])) : gz)
  return name
}
const run = (env, extra = {}) => bootRestore({ dbPath: env.db, verify, log: () => {}, ...extra })

test('a fine database is left alone', () => {
  const e = setup(); fs.writeFileSync(e.db, good('live')); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
  assert.strictEqual(run(e).action, 'fine')
  assert.ok(fs.readFileSync(e.db).includes('live'))
})

test('a missing database is never restored over', () => {
  const e = setup(); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
  assert.strictEqual(run(e).action, 'skip')
  assert.ok(!fs.existsSync(e.db))
})

test('a fresh empty database file is never restored over', () => {
  const e = setup(); fs.writeFileSync(e.db, ''); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
  assert.strictEqual(run(e).action, 'skip')
  assert.strictEqual(fs.statSync(e.db).size, 0)
})

test('nothing happens with backups off, no settings, or on a public instance', () => {
  for (const enabled of [false, null]) {
    const e = setup({ enabled }); fs.writeFileSync(e.db, bad); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
    assert.strictEqual(run(e).action, 'skip')
    assert.ok(fs.readFileSync(e.db).equals(bad))
  }
  const e = setup(); fs.writeFileSync(e.db, bad); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
  assert.strictEqual(run(e, { instance: 'public' }).action, 'skip')
  assert.strictEqual(bootRestore({ dbPath: null }).action, 'skip')
})

test('a database that could not be read is not called broken', () => {
  const e = setup(); fs.writeFileSync(e.db, bad); snap(e.dir, '2026-12-01T04-00-00', good('s1'))
  assert.strictEqual(run(e, { verify: () => ({ verified: null, reason: 'database is locked' }) }).action, 'unknown')
  assert.ok(fs.readFileSync(e.db).equals(bad))
  assert.strictEqual(checkLiveDb('x', () => ({ verified: false, reason: 'no such table: users' })), 'ok')
})

test('a broken database starts from the newest snapshot that verifies, keeping the damaged files', () => {
  const e = setup(); fs.writeFileSync(e.db, bad)
  fs.writeFileSync(e.db + '-wal', 'wal'); fs.writeFileSync(e.db + '-shm', 'shm')
  snap(e.dir, '2026-12-01T04-00-00', good('older'))
  snap(e.dir, '2026-12-03T04-00-00', good('middle'))
  snap(e.dir, '2026-12-05T04-00-00', bad) // newest, but does not verify
  const r = run(e, { now: new Date('2026-12-06T10:00:00Z') })
  assert.strictEqual(r.action, 'restored')
  assert.match(r.snapshot, /2026-12-03/)
  assert.ok(fs.readFileSync(e.db).includes('middle'))
  assert.ok(!fs.existsSync(e.db + '-wal'))
  const damaged = path.join(e.dir, r.damagedFile)
  assert.ok(fs.readFileSync(damaged).equals(bad))
  assert.strictEqual(fs.readFileSync(damaged + '-wal', 'utf8'), 'wal')
  assert.strictEqual(fs.readFileSync(damaged + '-shm', 'utf8'), 'shm')
  assert.deepStrictEqual(fs.readdirSync(e.dir).filter((f) => f.includes('restore-candidate')), [])
  const marker = JSON.parse(fs.readFileSync(path.join(e.dir, 'boot-restore.json'), 'utf8'))
  assert.strictEqual(marker.snapshot, r.snapshot)
  assert.strictEqual(marker.snapshotAt, '2026-12-03T04:00:00.000Z')
})

test('an encrypted snapshot is opened with the stored passphrase, and skipped without one', () => {
  const e = setup({ passphrase: 'example-passphrase' }); fs.writeFileSync(e.db, bad)
  snap(e.dir, '2026-12-04T04-00-00', good('secret'), 'example-passphrase')
  assert.strictEqual(run(e).action, 'restored')
  assert.ok(fs.readFileSync(e.db).includes('secret'))
  assert.strictEqual(fs.readFileSync(path.join(e.dir, 'server_secret.key'), 'utf8'), Buffer.alloc(32, 1).toString('base64'))

  const n = setup(); fs.writeFileSync(n.db, bad)
  snap(n.dir, '2026-12-04T04-00-00', good('secret'), 'example-passphrase')
  assert.strictEqual(run(n).action, 'no-snapshot')
  assert.ok(fs.readFileSync(n.db).equals(bad))
  const w = setup({ passphrase: 'wrong' }); fs.writeFileSync(w.db, bad)
  snap(w.dir, '2026-12-04T04-00-00', good('secret'), 'example-passphrase')
  assert.strictEqual(run(w).action, 'no-snapshot')
})

test('no snapshot at all, or none that verifies, changes nothing', () => {
  const a = setup(); fs.writeFileSync(a.db, bad)
  assert.strictEqual(run(a).action, 'no-snapshot')
  assert.ok(fs.readFileSync(a.db).equals(bad))
  const b = setup(); fs.writeFileSync(b.db, bad); snap(b.dir, '2026-12-01T04-00-00', bad)
  fs.writeFileSync(path.join(b.dir, 'backup', 'data', 'data-snapshot-2026-12-02T04-00-00.db.gz'), 'not gzip')
  assert.strictEqual(run(b).action, 'no-snapshot')
  assert.ok(fs.readFileSync(b.db).equals(bad))
  assert.deepStrictEqual(fs.readdirSync(b.dir).sort(), ['backup', 'data-backup-settings.json', 'sqlite.db'])
})

test('bell text says which snapshot, how old, what is lost, and where the damaged file is', () => {
  const n = describeRestore({ restoredAt: '2026-12-06T10:00:00Z', snapshot: 'data-snapshot-x.db.gz', snapshotAt: '2026-12-05T04:00:00.000Z', damagedFile: 'sqlite.db.damaged-1' })
  assert.match(n.body, /data-snapshot-x\.db\.gz/)
  assert.match(n.body, /30 hours before/)
  assert.match(n.body, /lost/)
  assert.match(n.body, /sqlite\.db\.damaged-1/)
  assert.strictEqual(describeRestore(null), null)
  assert.match(describeRestart({ reason: 'frozen', at: '2026-12-06T10:00:00Z' }).body, /five minutes/)
  assert.match(describeRestart({ reason: 'backend-exited' }).body, /app server stopped/)
  assert.strictEqual(describeRestart({}), null)
})

test('boot notes are posted once and the markers removed; the switch file defaults to on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootnotes-'))
  fs.writeFileSync(path.join(dir, 'boot-restore.json'), JSON.stringify({ snapshot: 's', snapshotAt: '2026-12-05T04:00:00Z', restoredAt: '2026-12-06T10:00:00Z', damagedFile: 'd' }))
  fs.writeFileSync(path.join(dir, 'self-restart.json'), JSON.stringify({ reason: 'frozen', at: '2026-12-06T10:00:00Z' }))
  const seen = []
  const out = await postBootNotes({}, 'default', { dataDir: dir, createNotification: async (_p, acct, n) => { seen.push([acct, n]) } })
  assert.strictEqual(out.length, 2)
  assert.strictEqual(seen.length, 2)
  assert.deepStrictEqual(fs.readdirSync(dir), [])
  assert.strictEqual((await postBootNotes({}, 'default', { dataDir: dir, createNotification: async () => { throw new Error('no') } })).length, 0)
  writeAutoRestartFlag(false, dir)
  assert.strictEqual(fs.readFileSync(path.join(dir, 'auto-restart'), 'utf8'), 'off')
  writeAutoRestartFlag(true, dir)
  assert.strictEqual(fs.readFileSync(path.join(dir, 'auto-restart'), 'utf8'), 'on')
})

test('start.sh stays LF, runs the restore before the schema update, and no longer ends on a bare wait', () => {
  const sh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8')
  assert.ok(!sh.includes('\r'))
  assert.ok(sh.indexOf('scripts/boot-restore.js') > 0 && sh.indexOf('scripts/boot-restore.js') < sh.indexOf('Applying Prisma schema'))
  assert.ok(!/\nwait \$BACKEND_PID \$FRONTEND_PID\s*$/.test(sh))
  assert.match(sh, /restart_exit frozen/)
  assert.match(sh, /pending-update-check\.json/)
})
