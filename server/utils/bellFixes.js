// Fix it from the bell: three kinds of bell row carry one button that fixes
// what the row is about, right there.
//
//   Addons changed outside SlickSync  ->  Sync again   (the Sync button's sync)
//   A metadata key stopped working    ->  Check again  (one recheck of that key)
//   A backup failed                   ->  Retry        (a backup now; private only)
//
// The row says which fix it takes, worked out here from the row itself (its
// dedupeKey, or the marker a backup row is written with) - never from what a
// client sends. A fix that works removes the row, because the problem is gone;
// one that doesn't leaves the row and says so. These live only in the app's
// bell, never as buttons on a phone's lock screen.

const BACKUP_FIX = 'backup'

function parseData(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try { return JSON.parse(raw) } catch { return null }
}

/**
 * The fix a stored bell row offers, or null.
 * { kind: 'sync', userId } | { kind: 'key', provider } | { kind: 'backup' }
 */
function fixFor(row, { isPublic = false } = {}) {
  const key = typeof row?.dedupeKey === 'string' ? row.dedupeKey : ''
  let m = /^sync-guardian-(.+)$/.exec(key)
  if (m) return { kind: 'sync', userId: m[1] }
  m = /^guard:([^:]+):/.exec(key)
  if (m) return { kind: 'sync', userId: m[1] }
  m = /^keyhealth-([a-z0-9]+)-fail-/i.exec(key)
  if (m) return { kind: 'key', provider: m[1] }
  // Backups from the app are refused on a public build, so no Retry there.
  if (!isPublic && parseData(row?.data)?.fix === BACKUP_FIX) return { kind: 'backup' }
  return null
}

const LABELS = { sync: 'Sync again', key: 'Check again', backup: 'Retry' }

/** What the bell gets: the button's words, nothing else. */
function fixButton(row, opts) {
  const fix = fixFor(row, opts)
  return fix ? { kind: fix.kind, label: LABELS[fix.kind] } : null
}

/**
 * Runs the row's fix. Returns { ok, line } - line is what the row says
 * afterwards. On success the row (and its siblings for the same problem) is
 * removed. deps: { syncUser(userId), recheckKey(provider), runBackup() } for
 * tests; the real ones by default.
 */
async function runFix(prisma, accountId, row, { isPublic = false, deps = {} } = {}) {
  const fix = fixFor(row, { isPublic })
  if (!fix) return { ok: false, line: 'Nothing to fix here.' }

  if (fix.kind === 'sync') {
    const user = await prisma.user.findFirst({ where: { id: fix.userId, accountId }, select: { id: true } })
    if (!user) {
      await prisma.notification.deleteMany({ where: { accountId, id: row.id } })
      return { ok: true, line: 'They are no longer here.' }
    }
    const syncUser = deps.syncUser || (async (userId) => {
      const { syncUserAddons } = require('../routes/users')
      const { decrypt } = require('./encryption')
      const reqLike = { appAccountId: accountId, headers: {} }
      return syncUserAddons(prisma, userId, false, reqLike, decrypt, () => accountId, true, { source: 'manual' })
    })
    let result
    try { result = await syncUser(fix.userId) } catch (e) { result = { success: false, error: e?.message } }
    if (!result?.success) return { ok: false, line: 'Still not in sync. Open them on Users to see why.' }
    await prisma.notification.deleteMany({
      where: { accountId, OR: [{ dedupeKey: `sync-guardian-${fix.userId}` }, { dedupeKey: { startsWith: `guard:${fix.userId}:` } }] },
    })
    return { ok: true, line: 'Synced just now' }
  }

  if (fix.kind === 'key') {
    const recheckKey = deps.recheckKey || (async (provider) => {
      const report = {}
      const { checkAndPersistAccountKeys } = require('./metadataKeyHealth')
      // Same as Settings' check of one key: no "working again" row on top of
      // the button's own line.
      await checkAndPersistAccountKeys(prisma, accountId, { notify: false, only: provider, report })
      return report.results?.[provider]?.ok === true
    })
    let works = false
    try { works = await recheckKey(fix.provider) } catch { works = false }
    if (!works) return { ok: false, line: 'Still failing. Check the key in Settings.' }
    await prisma.notification.deleteMany({ where: { accountId, dedupeKey: { startsWith: `keyhealth-${fix.provider}-fail-` } } })
    return { ok: true, line: 'Key works again' }
  }

  // backup
  const runBackup = deps.runBackup || (async () => {
    const { performBackupOnce } = require('./backup')
    return performBackupOnce(prisma, {})
  })
  let result
  try { result = await runBackup() } catch { result = false }
  if (result === false) return { ok: false, line: 'Failed again. See the server logs.' }
  await prisma.notification.deleteMany({ where: { accountId, id: row.id } })
  return { ok: true, line: 'Backup done' }
}

module.exports = { fixFor, fixButton, runFix, BACKUP_FIX, LABELS }
