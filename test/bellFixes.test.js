const test = require('node:test')
const assert = require('node:assert/strict')

const { fixFor, fixButton, runFix } = require('../server/utils/bellFixes')

function fakePrisma({ users = ['u1'] } = {}) {
  const deleted = []
  return {
    deleted,
    user: { findFirst: async ({ where }) => (users.includes(where.id) ? { id: where.id } : null) },
    notification: { deleteMany: async ({ where }) => { deleted.push(where); return { count: 1 } } },
  }
}

test('each fixable row offers its own button, worked out from the row', () => {
  assert.deepEqual(fixButton({ dedupeKey: 'sync-guardian-u1' }), { kind: 'sync', label: 'Sync again' })
  assert.deepEqual(fixButton({ dedupeKey: 'guard:u1:abc' }), { kind: 'sync', label: 'Sync again' })
  assert.deepEqual(fixButton({ dedupeKey: 'keyhealth-tmdb-fail-Tue Dec 15 2026' }), { kind: 'key', label: 'Check again' })
  assert.deepEqual(fixButton({ dedupeKey: null, data: '{"fix":"backup"}' }), { kind: 'backup', label: 'Retry' })
})

test('rows that are not fixable carry no button', () => {
  assert.equal(fixButton({ dedupeKey: 'keyhealth-tmdb-ok-Tue Dec 15 2026' }), null)
  assert.equal(fixButton({ dedupeKey: 'keyquota-tmdb-2026-12' }), null)
  assert.equal(fixButton({ dedupeKey: null, data: null }), null)
  assert.equal(fixButton({ dedupeKey: null, data: 'not json' }), null)
})

test('Retry is left off on a public build', () => {
  assert.equal(fixButton({ data: '{"fix":"backup"}' }, { isPublic: true }), null)
  assert.equal(fixFor({ dedupeKey: 'sync-guardian-u1' }, { isPublic: true }).kind, 'sync')
})

test('Sync again that works removes every alert for that person', async () => {
  const p = fakePrisma()
  const r = await runFix(p, 'acc', { id: 'n1', dedupeKey: 'sync-guardian-u1' }, { deps: { syncUser: async () => ({ success: true }) } })
  assert.deepEqual(r, { ok: true, line: 'Synced just now' })
  assert.deepEqual(p.deleted[0], { accountId: 'acc', OR: [{ dedupeKey: 'sync-guardian-u1' }, { dedupeKey: { startsWith: 'guard:u1:' } }] })
})

test('Sync again that fails keeps the row and says so', async () => {
  const p = fakePrisma()
  const r = await runFix(p, 'acc', { id: 'n1', dedupeKey: 'guard:u1:x' }, { deps: { syncUser: async () => ({ success: false, error: 'boom' }) } })
  assert.equal(r.ok, false)
  assert.equal(r.line, 'Still not in sync. Open them on Users to see why.')
  assert.equal(p.deleted.length, 0)
})

test('Sync again for someone who was removed clears the row', async () => {
  const p = fakePrisma({ users: [] })
  let synced = false
  const r = await runFix(p, 'acc', { id: 'n1', dedupeKey: 'sync-guardian-gone' }, { deps: { syncUser: async () => { synced = true; return { success: true } } } })
  assert.equal(synced, false)
  assert.equal(r.ok, true)
  assert.deepEqual(p.deleted[0], { accountId: 'acc', id: 'n1' })
})

test('Check again: a key that works now clears its failure rows; one that still fails stays', async () => {
  const p = fakePrisma()
  const ok = await runFix(p, 'acc', { id: 'n1', dedupeKey: 'keyhealth-omdb-fail-x' }, { deps: { recheckKey: async (prov) => prov === 'omdb' } })
  assert.deepEqual(ok, { ok: true, line: 'Key works again' })
  assert.deepEqual(p.deleted[0], { accountId: 'acc', dedupeKey: { startsWith: 'keyhealth-omdb-fail-' } })

  const p2 = fakePrisma()
  const bad = await runFix(p2, 'acc', { id: 'n1', dedupeKey: 'keyhealth-omdb-fail-x' }, { deps: { recheckKey: async () => false } })
  assert.equal(bad.ok, false)
  assert.equal(p2.deleted.length, 0)
})

test('Retry runs a backup; a failed one keeps the row', async () => {
  const row = { id: 'n9', data: '{"fix":"backup"}' }
  const p = fakePrisma()
  assert.deepEqual(await runFix(p, 'default', row, { deps: { runBackup: async () => ({ file: 'x' }) } }), { ok: true, line: 'Backup done' })
  assert.deepEqual(p.deleted[0], { accountId: 'default', id: 'n9' })

  const p2 = fakePrisma()
  const r = await runFix(p2, 'default', row, { deps: { runBackup: async () => false } })
  assert.equal(r.ok, false)
  assert.equal(p2.deleted.length, 0)
})

test('Retry does nothing on a public build, even if asked directly', async () => {
  let ran = false
  const r = await runFix(fakePrisma(), 'acc', { id: 'n9', data: '{"fix":"backup"}' }, { isPublic: true, deps: { runBackup: async () => { ran = true } } })
  assert.equal(ran, false)
  assert.equal(r.ok, false)
})
