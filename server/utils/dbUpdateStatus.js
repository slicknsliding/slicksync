// "Database update didn't finish" for the host's Superadmin panel (public
// installs). scripts/start.sh runs the Postgres schema update before the server
// starts and leaves data/db-update.json behind:
//   {"status":"ok"|"failed","left":N|null,"at":"..."}
// The server reads it once at boot (and removes it), so a restart loop tells
// the host once per start. A failed start raises the "dbUpdate" alert and keeps
// a note for the warning box at the top of the panel; a clean start clears it.
// The file and the note hold a count, a version and a time - never the
// database address.
const fs = require('fs')
const path = require('path')
const signals = require('./superadminAlerts')

const NOTE_KEY = 'dbUpdate'
const defaultDataDir = () => path.join(process.cwd(), 'data')

/** The status start.sh left, then removed. Null when there is none. */
function readStatusFile(dataDir = defaultDataDir()) {
  const file = path.join(dataDir, 'db-update.json')
  let info = null
  try {
    if (!fs.existsSync(file)) return null
    try { info = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { info = {} }
    fs.unlinkSync(file)
  } catch { /* best-effort */ }
  if (!info || (info.status !== 'ok' && info.status !== 'failed')) return null
  return info
}

/** Changes left as a count, or null when unknown. */
function leftCount(info) {
  return Number.isInteger(info && info.left) && info.left > 0 ? info.left : null
}

/**
 * Boot step. Returns 'failed', 'ok' or null (no status file: a private
 * instance, or a start that did not run the update).
 */
async function reportDbUpdate(prisma, { dataDir, version = null, deps = {}, now = new Date() } = {}) {
  const info = readStatusFile(dataDir)
  if (!info) return null
  if (info.status === 'ok') {
    await prisma.superadminSetting.deleteMany({ where: { key: NOTE_KEY } }).catch(() => {})
    return 'ok'
  }
  const left = leftCount(info)
  await prisma.superadminSetting.upsert({
    where: { key: NOTE_KEY },
    create: { key: NOTE_KEY, value: JSON.stringify({ version, left, at: now.toISOString() }) },
    update: { value: JSON.stringify({ version, left, at: now.toISOString() }) },
  })
  await signals.raiseAlert(prisma, { type: 'dbUpdate', count: left || 0, shortId: version }, deps, now)
  return 'failed'
}

/** The note for the warning box, or null once a start has gone clean. */
async function getDbUpdateNote(prisma) {
  const row = await prisma.superadminSetting.findUnique({ where: { key: NOTE_KEY } })
  if (!row) return null
  try {
    const n = JSON.parse(row.value)
    return { version: n.version || null, left: leftCount(n), at: n.at || null }
  } catch { return null }
}

module.exports = { readStatusFile, reportDbUpdate, getDbUpdateNote }
