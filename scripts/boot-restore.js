#!/usr/bin/env bun
// Runs from start.sh BEFORE anything opens the database. If Full-data backups
// are on and the SQLite file fails its integrity check, the damaged file is
// set aside (renamed, never deleted, with its -wal/-shm) and the newest
// snapshot that verifies takes its place. A marker is left in the data folder
// so the server can say what happened in the bell (utils/bootNotes.js).
//
// What it never does:
//  - touch a missing or empty (0 byte) database: start.sh creates an empty
//    file on a fresh install, and a fresh install must never be "restored";
//  - run on Postgres / public instances;
//  - run when Full-data backups are off;
//  - change anything if the file merely could not be read (locked, no
//    permission): only a file SQLite itself calls damaged counts as broken;
//  - change anything if no snapshot verifies.
//
// Always exits 0: a problem here must never stop the container booting as it
// always has.

const fs = require('fs')
const path = require('path')

const DAMAGED = /malformed|not a database|disk image|corrupt|file is encrypted|database or disk is full/i

function stamp(d = new Date()) {
  return d.toISOString().replace(/[:]/g, '-').split('.')[0]
}

// Same test as verifySnapshot in server/utils/dataBackup.js: integrity_check
// returns ok and the users table exists. Returns { verified: true|false|null }.
function verifyDbFile(file) {
  let Database
  try { ({ Database } = require('bun:sqlite')) } catch (e) { return { verified: null, reason: 'bun:sqlite is not available' } }
  let db
  try {
    db = new Database(file)
    const rows = db.query('PRAGMA integrity_check').all()
    const ok = rows.length > 0 && rows.every((r) => String(Object.values(r || {})[0] || '').toLowerCase() === 'ok')
    if (!ok) return { verified: false, reason: 'integrity_check did not return ok' }
    db.query('SELECT COUNT(*) AS n FROM users').get()
    return { verified: true }
  } catch (e) {
    const msg = String(e?.message || e)
    // A snapshot that SQLite calls damaged, or that has no users table, is a
    // bad candidate; anything else (cannot open here) is "could not tell".
    if (DAMAGED.test(msg) || /no such table/i.test(msg)) return { verified: false, reason: msg }
    return { verified: null, reason: msg }
  } finally {
    try { db && db.close() } catch {}
  }
}

// 'ok' | 'broken' | 'unknown' for the live file. Only called on a non-empty file.
function checkLiveDb(file, verify = verifyDbFile) {
  const r = verify(file)
  if (r.verified === true) return 'ok'
  if (r.verified === false) {
    // "no such table: users" on a non-empty file is not corruption (an empty
    // schema, a half-set-up install): leave it to the schema update.
    return /no such table/i.test(r.reason || '') ? 'ok' : 'broken'
  }
  return 'unknown'
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// Snapshots newest first, by the time in the filename (mtime as a fallback).
function listSnapshotFiles(dir) {
  let names = []
  try { names = fs.readdirSync(dir).filter((f) => f.startsWith('data-snapshot-')) } catch { return [] }
  return names
    .map((f) => {
      const m = f.match(/^data-snapshot-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/)
      let t = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : NaN
      if (!Number.isFinite(t)) { try { t = fs.statSync(path.join(dir, f)).mtimeMs } catch { t = 0 } }
      return { file: path.join(dir, f), name: f, takenAt: t }
    })
    .sort((a, b) => b.takenAt - a.takenAt)
}

/**
 * The whole decision. Returns { action, ... } and changes nothing unless it
 * finds a verified snapshot, in which case it performs the swap.
 * action: 'skip' (why in .reason), 'fine', 'unknown', 'no-snapshot', 'restored'.
 */
function bootRestore({ dbPath, instance = 'private', verify = verifyDbFile, now = new Date(), log = console.log, readSnapshot } = {}) {
  if (instance === 'public' || !dbPath) return { action: 'skip', reason: 'not a SQLite instance' }
  const dataDir = path.dirname(dbPath)
  const settings = readJson(path.join(dataDir, 'data-backup-settings.json'))
  if (!settings || settings.enabled !== true) return { action: 'skip', reason: 'full-data backups are off' }

  let size = 0
  try { size = fs.statSync(dbPath).size } catch { return { action: 'skip', reason: 'no database file yet' } }
  if (size === 0) return { action: 'skip', reason: 'database is empty (fresh install)' }

  const state = checkLiveDb(dbPath, verify)
  if (state === 'ok') return { action: 'fine' }
  if (state === 'unknown') return { action: 'unknown', reason: 'could not check the database' }

  log('[boot-restore] The database failed its integrity check.')
  const backupDir = path.join(dataDir, 'backup', 'data')
  const passphrase = String((readJson(path.join(dataDir, 'backup-targets.json')) || {}).encryptPassphrase || '').trim()
  // eslint-disable-next-line global-require
  const read = readSnapshot || require('./restore-data-snapshot').readSnapshotBytes

  const id = stamp(now)
  const candidate = `${dbPath}.restore-candidate-${id}`
  let chosen = null
  let keys = null
  for (const snap of listSnapshotFiles(backupDir)) {
    try {
      if (snap.name.endsWith('.enc') && !passphrase) { log(`[boot-restore] ${snap.name}: encrypted and no passphrase is set, skipping`); continue }
      const out = read(snap.file, passphrase)
      if (!out.db.subarray(0, 15).toString('utf8').startsWith('SQLite format 3')) { log(`[boot-restore] ${snap.name}: not a SQLite file, skipping`); continue }
      fs.writeFileSync(candidate, out.db)
      const v = verify(candidate)
      if (v.verified === true) { chosen = snap; keys = out.keys; break }
      log(`[boot-restore] ${snap.name}: did not verify (${v.reason || 'unknown'}), skipping`)
    } catch (e) {
      log(`[boot-restore] ${snap.name}: ${e?.message || e}, skipping`)
    }
    try { fs.unlinkSync(candidate) } catch {}
  }
  if (!chosen) {
    try { fs.unlinkSync(candidate) } catch {}
    log('[boot-restore] No snapshot verified. Changing nothing.')
    return { action: 'no-snapshot' }
  }

  // Swap. Renames inside one folder only, so ownership never changes and a
  // failure part-way can be undone.
  const aside = `${dbPath}.damaged-${id}`
  const moved = []
  try {
    fs.renameSync(dbPath, aside); moved.push([dbPath, aside])
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) { fs.renameSync(dbPath + suffix, aside + suffix); moved.push([dbPath + suffix, aside + suffix]) }
    }
    fs.renameSync(candidate, dbPath)
  } catch (e) {
    for (const [from, to] of moved.reverse()) { try { fs.renameSync(to, from) } catch {} }
    try { fs.unlinkSync(candidate) } catch {}
    log(`[boot-restore] Could not swap the files (${e?.message || e}). Changing nothing.`)
    return { action: 'no-snapshot', reason: 'swap failed' }
  }

  if (keys && keys.length) {
    try { require('./restore-data-snapshot').restoreKey(dataDir, keys) } catch (e) { log(`[boot-restore] Key restore: ${e?.message || e}`) }
  }
  const marker = {
    restoredAt: now.toISOString(),
    snapshot: chosen.name,
    snapshotAt: new Date(chosen.takenAt).toISOString(),
    damagedFile: path.basename(aside),
  }
  try { fs.writeFileSync(path.join(dataDir, 'boot-restore.json'), JSON.stringify(marker)) } catch {}
  log(`[boot-restore] Restored ${chosen.name}. The damaged file is kept as ${path.basename(aside)}.`)
  return { action: 'restored', ...marker }
}

module.exports = { bootRestore, checkLiveDb, listSnapshotFiles, verifyDbFile }

if (require.main === module) {
  try {
    const url = process.env.DATABASE_URL || ''
    if (url.startsWith('file:') && process.env.INSTANCE !== 'public') {
      let p = url.slice('file:'.length).replace(/^\/\/+/, '/')
      if (!p.startsWith('/')) p = path.resolve(process.cwd(), p)
      bootRestore({ dbPath: p, instance: process.env.INSTANCE || 'private' })
    }
  } catch (e) {
    console.warn('[boot-restore] skipped:', e?.message || e)
  }
  process.exit(0)
}
