// Notes the container's start script leaves in the data folder for the
// server to say out loud once it is up:
//   boot-restore.json  - scripts/boot-restore.js started from a snapshot
//   self-restart.json  - scripts/start.sh restarted the container itself
// Each is read once, turned into a bell note, and removed.
//
// The freeze watchdog's on/off switch also lives here: start.sh cannot read
// the database, so the setting is mirrored into data/auto-restart ("on" or
// "off"; a missing file means on) whenever it is saved.

const fs = require('fs')
const path = require('path')

const defaultDataDir = () => path.join(process.cwd(), 'data')

function readAndRemove(file) {
  let info = null
  try {
    if (!fs.existsSync(file)) return null
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { info = {} }
    fs.unlinkSync(file)
  } catch { /* best-effort */ }
  return info
}

function ago(fromMs, toMs) {
  const mins = Math.max(0, Math.round((toMs - fromMs) / 60000))
  if (mins < 90) return `${mins} minute${mins === 1 ? '' : 's'}`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours} hours`
  return `${Math.round(hours / 24)} days`
}

// In the account's own time zone when one is set (Settings -> General), else UTC.
function fmt(ms, zone = null) {
  if (zone) {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ms))
    } catch { /* fall through to UTC */ }
  }
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

/** Bell text for a database restore, or null. Pure, for tests. */
function describeRestore(info, nowMs = Date.now(), zone = null) {
  if (!info || !info.snapshot) return null
  const takenMs = Date.parse(info.snapshotAt)
  const when = Number.isFinite(takenMs) ? `taken ${fmt(takenMs, zone)}, ${ago(takenMs, Date.parse(info.restoredAt) || nowMs)} before the restore` : 'of unknown age'
  return {
    title: 'Database restored from a backup',
    body: `The database file was damaged, so SlickSync started from the newest full-data backup that checked out (${info.snapshot}, ${when}). Anything changed after that backup is lost. The damaged file was kept as ${info.damagedFile || 'a .damaged- file'} next to the database; keep it until you are sure nothing is missing.`,
  }
}

const RESTART_REASONS = {
  frozen: 'its health check kept failing for about five minutes',
  'backend-exited': 'the app server stopped running',
  'web-exited': 'the web server stopped running',
}

/** Bell text for a self-restart, or null. Pure, for tests. */
function describeRestart(info, zone = null) {
  if (!info || !info.reason) return null
  const why = RESTART_REASONS[info.reason] || 'it stopped responding'
  const at = Date.parse(info.at)
  return {
    title: 'SlickSync restarted itself',
    body: `SlickSync restarted itself${Number.isFinite(at) ? ` at ${fmt(at, zone)}` : ''} because ${why}. Nothing needs to be done. If this keeps happening, check the logs.`,
  }
}

async function postBootNotes(prisma, accountId, { createNotification, dataDir = defaultDataDir() } = {}) {
  const create = createNotification || require('./notificationStore').createNotification
  let zone = null
  try {
    const account = await prisma.appAccount.findFirst({ where: { id: accountId }, select: { sync: true } })
    zone = require('./zonedClock').zoneFromConfig(account && account.sync)
  } catch { /* UTC */ }
  const out = []
  const restore = describeRestore(readAndRemove(path.join(dataDir, 'boot-restore.json')), Date.now(), zone)
  if (restore) out.push({ type: 'task', ...restore, url: '/tasks', dedupeKey: null })
  const restart = describeRestart(readAndRemove(path.join(dataDir, 'self-restart.json')), zone)
  // One entry per kind: a crash loop must not fill the bell.
  if (restart) out.push({ type: 'task', ...restart, url: '/tasks', dedupeKey: 'self-restart' })
  for (const n of out) {
    try { await create(prisma, accountId, n) } catch (e) { console.warn('[BootNotes] Could not post note:', e?.message) }
  }
  return out
}

/** Mirrors the setting where start.sh can read it. Default (no file) is on. */
function writeAutoRestartFlag(enabled, dataDir = defaultDataDir()) {
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'auto-restart'), enabled === false ? 'off' : 'on')
  } catch (e) {
    console.warn('[BootNotes] Could not save the auto-restart switch:', e?.message)
  }
}

module.exports = { postBootNotes, describeRestore, describeRestart, writeAutoRestartFlag }
