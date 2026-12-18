// The two mistakes a first install makes most: a data folder the container
// can't write to, and the public image with no database. Each is said once and
// waited on, instead of a restart loop that buries it.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const startSh = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'start.sh'), 'utf8')
const hasSh = spawnSync('sh', ['-c', 'true']).status === 0
// From the top to the end of the data folder check, with the folder moved somewhere a test owns.
const top = (dir) => startSh.slice(0, startSh.indexOf('# If Full-data backups are on')).replaceAll('///app/data', `//${dir}`) + '\necho BOOT_CONTINUES\n'

function run(script, env) {
  const child = spawn('sh', ['-c', script], { env: { PATH: process.env.PATH, SLICKSYNC_SETUP_WAIT_SECONDS: '0.2', ...env } })
  let out = ''
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { out += d })
  const until = async (text) => { for (let i = 0; i < 100 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 100)); return out.includes(text) }
  const ended = new Promise((r) => child.on('exit', (code) => r(code)))
  return { child, until, ended, out: () => out }
}

test('a data folder that cannot be written to: says what to run, then carries on by itself', { skip: !hasSh || process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-')); const data = path.join(dir, 'data')
  // A file where the folder should be: not writable for anyone, root included.
  fs.writeFileSync(data, '')
  const r = run(top(data), { INSTANCE: 'private' })
  try {
    assert.ok(await r.until('sudo chown -R'), r.out())
    await new Promise((ok) => setTimeout(ok, 700))
    assert.equal(r.out().split('sudo chown -R').length, 2, 'said once')
    assert.ok(!r.out().includes('BOOT_CONTINUES'))
    fs.rmSync(data); fs.mkdirSync(data)
    assert.ok(await r.until('BOOT_CONTINUES'), r.out())
    assert.equal(await r.ended, 0)
    assert.ok(fs.existsSync(path.join(data, 'sqlite.db')))
  } finally { r.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a writable data folder says nothing', { skip: !hasSh || process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'))
  const r = run(top(dir), { INSTANCE: 'private' })
  assert.equal(await r.ended, 0, r.out())
  assert.ok(r.out().includes('BOOT_CONTINUES') && !r.out().includes('chown'), r.out())
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the public image with no database names the private one and waits; with one it starts', { skip: !hasSh || process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'))
  const r = run(top(dir), { INSTANCE: 'public' })
  assert.ok(await r.until('slicksync:private'), r.out())
  assert.ok(!r.out().includes('BOOT_CONTINUES'))
  r.child.kill('SIGTERM')
  assert.equal(await r.ended, 0, 'docker stop ends it cleanly')
  const ok = run(top(dir), { INSTANCE: 'public', DATABASE_URL: 'postgresql://u:secret@h/db' })
  assert.equal(await ok.ended, 0)
  assert.ok(ok.out().includes('BOOT_CONTINUES') && !ok.out().includes('secret'), ok.out())
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a household install needs no secret typed in', () => {
  for (const f of ['docker-compose.private.yml', 'docker-compose.beta.yml']) {
    const yml = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    assert.ok(!/JWT_SECRET:\?/.test(yml), f)
    assert.ok(!/^\s*JWT_SECRET:/m.test(yml), `${f}: an empty value here would override the one in .env`)
  }
})
