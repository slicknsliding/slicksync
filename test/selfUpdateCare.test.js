const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const su = require('../server/utils/selfUpdate')
const { nextBackupAt } = require('../server/utils/backup')
const zc = require('../server/utils/zonedClock')

function fakePrisma(sync = {}) {
  const account = { id: 'default', sync: JSON.stringify(sync) }
  return {
    account,
    cfg: () => JSON.parse(account.sync),
    appAccount: {
      findFirst: async () => ({ ...account }),
      update: async ({ data }) => { account.sync = data.sync },
    },
  }
}

const quiet = () => { const l = console.log; console.log = () => {}; return () => { console.log = l } }
const latest = (v) => async () => ({ latestRelease: `v${v}`, updateAvailable: true })
const capOk = async () => ({ canSelfUpdate: true })

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'selfupdate-')) }
const noPrune = () => {}

// ---- skip after rollback ----------------------------------------------------

test('a rolled-back release is skipped until a newer one appears', async () => {
  const prisma = fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4, accountTimezone: 'UTC' })
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', toVersion: '1.114.0' }))
  const notes = []
  const verdict = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(verdict.kind, 'rolledBack')
  assert.equal(prisma.cfg().skippedVersion, '1.114.0')
  assert.match(notes[0].body, /skip v1\.114\.0/)
  assert.ok(!fs.existsSync(path.join(dataDir, 'pending-update-check.json')))

  const restore = quiet()
  try {
    let started = 0
    const deps = (v, now) => ({ now, getVersionStatus: latest(v), getCapability: capOk, isWatching: async () => false, performSelfUpdate: async () => { started++ } })
    // Same broken release the next night: not tried.
    let r = await su.autoUpdateTick(prisma, deps('1.114.0', '2026-12-08T04:10:00Z'))
    assert.equal(r.action, 'skipped')
    assert.equal(started, 0)
    assert.equal(su.autoUpdateView(prisma.cfg()).autoUpdateStatus.line, 'Skipped v1.114.0: it was rolled back')
    // A newer release: tried, and the skip is forgotten.
    r = await su.autoUpdateTick(prisma, deps('1.114.1', '2026-12-09T04:10:00Z'))
    assert.equal(r.action, 'started')
    assert.equal(started, 1)
    assert.equal(prisma.cfg().skippedVersion, undefined)
  } finally { restore() }
})

test('a rollback after the new version had already booted is still noticed', async () => {
  const prisma = fakePrisma({})
  const dataDir = tmp()
  // New version boots healthy enough to read its marker and leaves a proof file.
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', toVersion: '1.114.0', auto: true }))
  const v1 = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.114.0', dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v1.kind, 'updated')
  assert.equal(prisma.cfg().lastAutoUpdateResult.kind, 'updated')
  assert.ok(fs.existsSync(path.join(dataDir, 'update-proof.json')))
  // The watchdog then brings 1.113.0 back: no marker, but the proof file is there.
  const v2 = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v2.kind, 'rolledBack')
  assert.equal(prisma.cfg().skippedVersion, '1.114.0')
  assert.ok(!fs.existsSync(path.join(dataDir, 'update-proof.json')))
})

test('a manual rollback skips the release it left', async () => {
  const prisma = fakePrisma({})
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', rolledBackVersion: '1.114.0', manualRollback: true }))
  const v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v.manual, true)
  assert.equal(prisma.cfg().skippedVersion, '1.114.0')
})

// ---- hold while watching ----------------------------------------------------

test('the update waits while someone is watching, then goes anyway after the cap', async () => {
  const restore = quiet()
  try {
    const prisma = fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4, accountTimezone: 'UTC' })
    let started = 0
    const deps = (now) => ({ now, getVersionStatus: latest('1.115.0'), getCapability: capOk, isWatching: async () => true, performSelfUpdate: async () => { started++ } })
    // Three nights held, each night once even if the hour is looked at again.
    for (const [i, night] of ['2026-12-07', '2026-12-08', '2026-12-09'].entries()) {
      let r = await su.autoUpdateTick(prisma, deps(`${night}T04:05:00Z`))
      assert.equal(r.action, 'held')
      assert.equal(r.heldNights, i + 1)
      r = await su.autoUpdateTick(prisma, deps(`${night}T06:05:00Z`)) // retry two hours later, same night
      assert.equal(r.action, 'held')
      assert.equal(r.heldNights, i + 1)
    }
    assert.equal(started, 0)
    assert.equal(su.autoUpdateView(prisma.cfg()).autoUpdateStatus.line, 'Held: someone was watching')
    // Too late to retry (5 hours after the hour) does nothing.
    assert.equal((await su.autoUpdateTick(prisma, deps('2026-12-09T09:05:00Z'))).action, 'not-time')
    // Fourth night: goes ahead although someone is watching.
    const r = await su.autoUpdateTick(prisma, deps('2026-12-10T04:05:00Z'))
    assert.equal(r.action, 'started')
    assert.equal(started, 1)
    assert.equal(prisma.cfg().autoUpdateHeldNights, undefined)
  } finally { restore() }
})

test('a held update goes as soon as the stream ends, within the retry hours', async () => {
  const restore = quiet()
  try {
    const prisma = fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4, accountTimezone: 'UTC' })
    let watching = true
    let started = 0
    const deps = (now) => ({ now, getVersionStatus: latest('1.115.0'), getCapability: capOk, isWatching: async () => watching, performSelfUpdate: async () => { started++ } })
    assert.equal((await su.autoUpdateTick(prisma, deps('2026-12-07T04:05:00Z'))).action, 'held')
    watching = false
    assert.equal((await su.autoUpdateTick(prisma, deps('2026-12-07T05:05:00Z'))).action, 'started')
    assert.equal(started, 1)
  } finally { restore() }
})

// ---- tidy-up ----------------------------------------------------------------

test('tidy-up removes only SlickSync images older than the previous one', async () => {
  const repo = 'ghcr.io/example/slicksync'
  const images = [
    { Id: 'sha256:new', Created: 300, RepoTags: [`${repo}:latest`], RepoDigests: [`${repo}@sha256:n`] }, // running
    { Id: 'sha256:prev', Created: 200, RepoTags: [], RepoDigests: [`${repo}@sha256:p`] }, // previous (untagged by the pull)
    { Id: 'sha256:old1', Created: 100, RepoTags: [], RepoDigests: [`${repo}@sha256:o1`] },
    { Id: 'sha256:old2', Created: 50, RepoTags: [`${repo}:old`], RepoDigests: [] },
    { Id: 'sha256:inuse', Created: 40, RepoTags: [], RepoDigests: [`${repo}@sha256:u`] },
    { Id: 'sha256:other', Created: 10, RepoTags: ['postgres:16'], RepoDigests: ['postgres@sha256:x'] },
    { Id: 'sha256:mixed', Created: 10, RepoTags: [`${repo}:x`, 'other/thing:1'], RepoDigests: [] },
    { Id: 'sha256:built', Created: 10, RepoTags: [], RepoDigests: [] }, // a local build: no repository at all
    { Id: 'sha256:newer', Created: 400, RepoTags: [`${repo}:next`], RepoDigests: [] }, // not older than previous
  ]
  const deleted = []
  const docker = async (method, p) => {
    if (method === 'GET' && p === '/images/json') return images
    if (method === 'GET' && p.startsWith('/containers/json')) return [{ ImageID: 'sha256:inuse' }, { ImageID: 'sha256:new' }]
    if (method === 'DELETE') { deleted.push(decodeURIComponent(p.replace('/images/', ''))); return [] }
    throw new Error(`unexpected ${method} ${p}`)
  }
  const out = await su.pruneOldImages({ docker, image: `${repo}:latest`, runningImageId: 'sha256:new', previousImageId: 'sha256:prev' })
  assert.deepEqual(deleted.sort(), ['sha256:old1', 'sha256:old2'])
  assert.ok(!deleted.includes('sha256:new') && !deleted.includes('sha256:prev'))
  assert.equal(out.removed.length, 2)
})

test('tidy-up removes nothing without both ids, or when the previous image is missing', async () => {
  const docker = async () => { throw new Error('should not be called') }
  assert.equal((await su.pruneOldImages({ docker, image: 'a/b:latest', runningImageId: 'x', previousImageId: null })).removed.length, 0)
  const docker2 = async (m, p) => (p === '/images/json' ? [{ Id: 'x', Created: 1, RepoTags: ['a/b:latest'] }] : [])
  assert.equal((await su.pruneOldImages({ docker: docker2, image: 'a/b:latest', runningImageId: 'x', previousImageId: 'gone' })).reason, 'previous image not found')
  assert.equal(su.repoOf('registry:5000/a/b:tag'), 'registry:5000/a/b')
  assert.equal(su.repoOf('a/b@sha256:abc'), 'a/b')
})

test('proveAndPrune waits for a healthy container and then clears its marker', async () => {
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'update-proof.json'), '{}')
  fs.writeFileSync(path.join(dataDir, 'update-rollback.json'), JSON.stringify({ oldImageId: 'sha256:prev' }))
  let health = 'starting'
  const docker = async (m, p) => {
    if (p.startsWith('/containers/me')) return { Image: 'sha256:new', Config: { Image: 'a/b:latest' }, State: { Health: { Status: health } } }
    if (p === '/images/json') return [{ Id: 'sha256:new', Created: 3, RepoTags: ['a/b:latest'] }, { Id: 'sha256:prev', Created: 2, RepoDigests: ['a/b@sha256:p'] }, { Id: 'sha256:old', Created: 1, RepoDigests: ['a/b@sha256:o'] }]
    if (p.startsWith('/containers/json')) return []
    if (m === 'DELETE') return []
    throw new Error(p)
  }
  let r = await su.proveAndPrune({ docker, dataDir, hostname: 'me' })
  assert.equal(r.done, false)
  assert.ok(fs.existsSync(path.join(dataDir, 'update-proof.json')))
  health = 'healthy'
  const restore = quiet()
  try { r = await su.proveAndPrune({ docker, dataDir, hostname: 'me' }) } finally { restore() }
  assert.equal(r.done, true)
  assert.deepEqual(r.pruned.removed, ['sha256:old'])
  assert.ok(!fs.existsSync(path.join(dataDir, 'update-proof.json')))
})

// ---- time zones -------------------------------------------------------------

test('the update hour follows the account time zone, including a non-UTC one', async () => {
  const restore = quiet()
  try {
    const mk = (extra) => fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4, ...extra })
    const run = async (prisma, now) => {
      let started = 0
      const r = await su.autoUpdateTick(prisma, { now, getVersionStatus: latest('1.115.0'), getCapability: capOk, isWatching: async () => false, performSelfUpdate: async () => { started++ } })
      return { r, started }
    }
    // 19:30 UTC is 04:30 in Tokyo: time. 04:30 UTC is 13:30 there: not time.
    assert.equal((await run(mk({ accountTimezone: 'Asia/Tokyo' }), '2026-12-07T19:30:00Z')).started, 1)
    assert.equal((await run(mk({ accountTimezone: 'Asia/Tokyo' }), '2026-12-07T04:30:00Z')).r.action, 'not-time')
    // New York in winter is UTC-5.
    assert.equal((await run(mk({ accountTimezone: 'America/New_York' }), '2026-12-07T09:30:00Z')).started, 1)
    assert.equal((await run(mk({ accountTimezone: 'America/New_York' }), '2026-12-07T04:30:00Z')).r.action, 'not-time')
    // An unknown name falls back to the server clock instead of throwing.
    assert.equal(zc.zoneFromConfig({ accountTimezone: 'Not/AZone' }), null)
  } finally { restore() }
})

test('the update hour survives daylight saving changes', () => {
  // Spring forward in New York (2026-03-08): 02:00 does not exist, 03:30 EDT counts as hour 2.
  assert.equal(zc.isHourNow(new Date('2026-03-08T07:30:00Z'), 2, 'America/New_York'), true)
  assert.equal(zc.isHourNow(new Date('2026-03-08T06:30:00Z'), 2, 'America/New_York'), false) // 01:30
  // An ordinary day: 03:30 is not hour 2.
  assert.equal(zc.isHourNow(new Date('2026-03-10T07:30:00Z'), 2, 'America/New_York'), false)
  // Fall back (2026-11-01): 01:30 happens twice; both match, the 20-hour gap stops the second run.
  assert.equal(zc.isHourNow(new Date('2026-11-01T05:30:00Z'), 1, 'America/New_York'), true)
  assert.equal(zc.isHourNow(new Date('2026-11-01T06:30:00Z'), 1, 'America/New_York'), true)
})

test('with no time zone set the server clock decides, as before', async () => {
  const restore = quiet()
  try {
    const prisma = fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4 })
    let started = 0
    const deps = (now) => ({ now, getVersionStatus: latest('1.115.0'), getCapability: capOk, isWatching: async () => false, performSelfUpdate: async () => { started++ } })
    assert.equal((await su.autoUpdateTick(prisma, deps(new Date(2026, 11, 7, 3, 30)))).action, 'not-time')
    assert.equal((await su.autoUpdateTick(prisma, deps(new Date(2026, 11, 7, 4, 30)))).action, 'started')
    assert.equal(su.autoUpdateView({}).autoUpdateTimezone, null)
    assert.equal(su.autoUpdateView({ accountTimezone: 'Asia/Tokyo' }).autoUpdateTimezone, 'Asia/Tokyo')
  } finally { restore() }
})

test('the backup follows the account midnight and stays the same on the server clock', () => {
  const LA = 'America/Los_Angeles'
  // 10:00 in Los Angeles in December: next midnight is 08:00 UTC the next day.
  assert.equal(nextBackupAt(1, null, Date.parse('2026-12-07T18:00:00Z'), LA), Date.parse('2026-12-08T08:00:00Z'))
  // Across spring forward: the midnight after 2026-03-08 is at 07:00 UTC (PDT).
  assert.equal(nextBackupAt(1, null, Date.parse('2026-03-08T12:00:00Z'), LA), Date.parse('2026-03-09T07:00:00Z'))
  // Weekly counts calendar days in that zone: last run 2026-12-03 17:00 LA (Dec 4 01:00Z) -> due Dec 10 LA midnight.
  assert.equal(nextBackupAt(7, Date.parse('2026-12-04T01:00:00Z'), Date.parse('2026-12-05T18:00:00Z'), LA), Date.parse('2026-12-10T08:00:00Z'))
  // Tokyo (no DST).
  assert.equal(nextBackupAt(1, null, Date.parse('2026-12-07T10:00:00Z'), 'Asia/Tokyo'), Date.parse('2026-12-07T15:00:00Z'))
  // No zone: unchanged local-midnight behaviour.
  const now = new Date(2026, 10, 5, 15, 0).getTime()
  assert.equal(nextBackupAt(1, null, now), new Date(2026, 10, 6, 0, 0).getTime())
  assert.equal(nextBackupAt(1, null, now, null), new Date(2026, 10, 6, 0, 0).getTime())
})

test('switching zone does not skip a night: the last run is an instant, the next midnight is the new zone\'s', () => {
  // Ran at 00:00 UTC on Dec 7. Switched to Los Angeles at 15:00 UTC the same day (07:00 there).
  const last = Date.parse('2026-12-07T00:00:00Z')
  const now = Date.parse('2026-12-07T15:00:00Z')
  const next = nextBackupAt(1, last, now, 'America/Los_Angeles')
  assert.equal(next, Date.parse('2026-12-07T08:00:00Z') + 24 * 3600000) // tonight's LA midnight, not tomorrow's
  assert.ok(next > now && next - now < 24 * 3600000)
})

// ---- status line ------------------------------------------------------------

test('the status line says what happened last', () => {
  const now = new Date('2026-12-07T10:00:00Z')
  const line = (r, zone = 'UTC') => su.describeResult(r, now, zone)
  assert.equal(line({ kind: 'updated', version: '1.114.0', at: '2026-12-07T04:10:00Z' }), 'Updated to v1.114.0 last night')
  assert.equal(line({ kind: 'updated', version: '1.114.0', at: '2026-12-06T22:10:00Z' }), 'Updated to v1.114.0 last night')
  assert.equal(line({ kind: 'updated', version: '1.114.0', at: '2026-12-06T12:00:00Z' }), 'Updated to v1.114.0 yesterday')
  assert.equal(line({ kind: 'updated', version: '1.114.0', at: '2026-12-03T04:00:00Z' }), 'Updated to v1.114.0 on Dec 3')
  assert.equal(line({ kind: 'skipped', version: '1.114.0', at: '2026-12-07T04:00:00Z' }), 'Skipped v1.114.0: it was rolled back')
  assert.equal(line({ kind: 'skipped', at: '2026-12-07T04:00:00Z' }), 'Last update was rolled back')
  assert.equal(line({ kind: 'held', at: '2026-12-07T04:00:00Z' }), 'Held: someone was watching')
  assert.equal(line({ kind: 'upToDate', at: '2026-12-07T04:00:00Z' }), 'Up to date')
  assert.equal(line({ kind: 'failed', reason: 'backup', at: '2026-12-07T04:00:00Z' }), 'Update did not start: the backup did not finish')
  assert.equal(su.describeResult(null), null)
  assert.equal(su.autoUpdateView({}).autoUpdateStatus, null)
})

// ---- which build is running (Dec 2026 live test) ------------------------------
// Two builds can carry the same package version (beta builds, a rebuilt
// release). The running image decides whether an update happened; before, an
// update between two such builds was announced as a failed health check and
// the release was skipped.

const idsNow = (id) => async () => id

test('an update between two builds of the same version is an update, not a rollback', async () => {
  const prisma = fakePrisma({})
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', fromBuild: 'beta-v1.113.0-8', oldImageId: 'sha256:old', toVersion: '1.113.0' }))
  const notes = []
  const v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', nowBuild: 'beta-v1.113.0-9', ownImageId: idsNow('sha256:new'), dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(v.kind, 'updated')
  assert.equal(prisma.cfg().skippedVersion, undefined)
  assert.equal(notes[0].title, 'Updated to beta-v1.113.0-9')
  assert.match(notes[0].body, /from beta-v1\.113\.0-8 completed/)
  const proof = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-proof.json'), 'utf8'))
  assert.equal(proof.fromImageId, 'sha256:old')
  assert.equal(proof.toImageId, 'sha256:new')
})

test('the watchdog bringing the old image back is a rollback even when the versions match', async () => {
  const prisma = fakePrisma({})
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', fromBuild: 'beta-v1.113.0-8', oldImageId: 'sha256:old', toVersion: '1.114.0' }))
  const notes = []
  const v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', nowBuild: 'beta-v1.113.0-8', ownImageId: idsNow('sha256:old'), dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(v.kind, 'rolledBack')
  assert.equal(prisma.cfg().skippedVersion, '1.114.0')
  assert.match(notes[0].body, /\(v1\.114\.0\) did not pass its health check, so SlickSync went back to beta-v1\.113\.0-8/)
  assert.match(notes[0].body, /will skip v1\.114\.0/)
})

test('without Docker the build name decides, then the version', async () => {
  // Builds differ, versions equal, no image ids: updated.
  let prisma = fakePrisma({})
  let dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', fromBuild: 'beta-v1.113.0-8', toVersion: '1.113.0' }))
  let v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', nowBuild: 'beta-v1.113.0-9', ownImageId: idsNow(null), dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v.kind, 'updated')
  // Local "dev" builds say nothing: the version decides, as before.
  prisma = fakePrisma({})
  dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify({ fromVersion: '1.113.0', fromBuild: 'dev', toVersion: '1.114.0' }))
  const notes = []
  v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.114.0', nowBuild: 'dev', ownImageId: idsNow(null), dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(v.kind, 'updated')
  assert.equal(notes[0].title, 'Updated to v1.114.0')
  assert.match(notes[0].body, /from v1\.113\.0 completed/)
})

test('a manual rollback reads the image it went back to', async () => {
  const marker = { fromVersion: '1.113.0', toBuild: 'beta-v1.113.0-8', toImageId: 'sha256:old', rolledBackVersion: '1.113.0', manualRollback: true }
  // Running the image it went back to: rolled back.
  let prisma = fakePrisma({})
  let dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify(marker))
  let v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', nowBuild: 'beta-v1.113.0-8', ownImageId: idsNow('sha256:old'), dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v.manual, true)
  // Still on the newer image (the rollback never ran): no verdict.
  prisma = fakePrisma({})
  dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'pending-update-check.json'), JSON.stringify(marker))
  v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', nowBuild: 'beta-v1.113.0-9', ownImageId: idsNow('sha256:new'), dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v, null)
  assert.equal(prisma.cfg().skippedVersion, undefined)
})

test('a rollback after boot is noticed by image when the versions match', async () => {
  const prisma = fakePrisma({})
  const dataDir = tmp()
  fs.writeFileSync(path.join(dataDir, 'update-proof.json'), JSON.stringify({ fromVersion: '1.113.0', toVersion: '1.113.0', fromImageId: 'sha256:old', toImageId: 'sha256:new', at: new Date().toISOString() }))
  let pruned = 0
  // Still the new image: keep proving, no verdict.
  let v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', ownImageId: idsNow('sha256:new'), dataDir, notify: () => {}, schedulePrune: () => { pruned++ } })
  assert.equal(v, null)
  assert.equal(pruned, 1)
  // Back on the old image: rolled back.
  v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', ownImageId: idsNow('sha256:old'), dataDir, notify: () => {}, schedulePrune: noPrune })
  assert.equal(v.kind, 'rolledBack')
})

test('a scheduled update that finds nothing newer to pull says up to date and restarts nothing', async () => {
  const restore = quiet()
  try {
    const prisma = fakePrisma({ autoUpdateEnabled: true, autoUpdateHour: 4, accountTimezone: 'UTC' })
    const r = await su.autoUpdateTick(prisma, { now: '2026-12-08T04:10:00Z', getVersionStatus: latest('1.114.0'), getCapability: capOk, isWatching: async () => false, performSelfUpdate: async () => ({ started: false, upToDate: true }) })
    assert.equal(r.action, 'up-to-date')
    assert.equal(prisma.cfg().lastAutoUpdateResult.kind, 'upToDate')
  } finally { restore() }
})

test('image names keep a registry port', () => {
  assert.deepEqual(su.splitImageRef('ghcr.io/slicknsliding/slicksync:beta'), { name: 'ghcr.io/slicknsliding/slicksync', tag: 'beta' })
  assert.deepEqual(su.splitImageRef('myserver:5000/slicksync:private'), { name: 'myserver:5000/slicksync', tag: 'private' })
  assert.deepEqual(su.splitImageRef('myserver:5000/slicksync'), { name: 'myserver:5000/slicksync', tag: 'latest' })
  assert.deepEqual(su.splitImageRef('slicksync'), { name: 'slicksync', tag: 'latest' })
})

test('a socket that is mounted but refused says so', () => {
  assert.match(su.socketProblem(new Error('connect EACCES /var/run/docker.sock')), /mounted, but SlickSync isn't allowed to use it.*group_add/)
  assert.equal(su.socketProblem(new Error('connect ENOENT /var/run/docker.sock')), 'The Docker socket is not mounted into this container.')
  assert.match(su.socketProblem(new Error('Docker API GET -> 500')), /^Could not talk to Docker/)
})

test('an update pressed while this process was still starting is left for the next boot', async () => {
  // Seen live: update-apply within ~17 s of boot wrote its marker before this
  // process's own boot check read it, which then announced a false rollback.
  const prisma = fakePrisma({})
  const dataDir = tmp()
  const startedAt = Date.parse('2026-12-08T11:44:05Z')
  const marker = path.join(dataDir, 'pending-update-check.json')
  fs.writeFileSync(marker, JSON.stringify({ fromVersion: '1.112.9', oldImageId: 'sha256:old', toVersion: '1.113.0', at: '2026-12-08T11:44:20Z' }))
  const notes = []
  const v = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.112.9', ownImageId: idsNow('sha256:old'), startedAt, dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(v, null)
  assert.equal(notes.length, 0)
  assert.equal(prisma.cfg().skippedVersion, undefined)
  assert.ok(fs.existsSync(marker), 'the marker stays for the process that boots next')
  // The next process (started after the marker) reads it: updated.
  const v2 = await su.handleUpdateVerdict(prisma, 'default', { nowVersion: '1.113.0', ownImageId: idsNow('sha256:new'), startedAt: Date.parse('2026-12-08T11:45:00Z'), dataDir, notify: (n) => notes.push(n), schedulePrune: noPrune })
  assert.equal(v2.kind, 'updated')
  assert.ok(!fs.existsSync(marker))
})

test('the helper image is fetched when this host does not have it, and left alone when it does', async () => {
  // Creating a container through the API never pulls, so a host without
  // docker:cli failed the update at its very last step.
  const calls = []
  const missing = async (method, p) => { calls.push(`${method} ${p}`); if (method === 'GET') throw new Error('Docker API GET -> 404: No such image'); return null }
  assert.deepEqual(await su.ensureHelperImage(missing), { pulled: true })
  assert.deepEqual(calls, ['GET /images/docker%3Acli/json', 'POST /images/create?fromImage=docker&tag=cli'])
  calls.length = 0
  const present = async (method, p) => { calls.push(`${method} ${p}`); return { Id: 'sha256:cli' } }
  assert.deepEqual(await su.ensureHelperImage(present), { pulled: false })
  assert.deepEqual(calls, ['GET /images/docker%3Acli/json'])
})

test('an update whose restart never happens puts the rollback point back as it was', async () => {
  // Seen live: the helper could not start, and the rollback record already
  // pointed at the running image, so Roll back would have changed nothing.
  const dataDir = tmp()
  const file = (n) => path.join(dataDir, n)
  const earlier = JSON.stringify({ image: 'ghcr.io/x/slicksync:beta', oldImageId: 'sha256:before', fromVersion: '1.113.0', at: '2026-12-01T04:00:00Z' })
  const proof = JSON.stringify({ fromImageId: 'sha256:before', toImageId: 'sha256:now' })
  fs.writeFileSync(file('update-rollback.json'), earlier)
  fs.writeFileSync(file('update-proof.json'), proof)
  const undo = su.writeUpdateNotes(dataDir, { rollback: { oldImageId: 'sha256:now' }, pending: { oldImageId: 'sha256:now', at: '2026-12-08T21:00:00Z' } })
  assert.equal(JSON.parse(fs.readFileSync(file('update-rollback.json'), 'utf8')).oldImageId, 'sha256:now')
  assert.ok(fs.existsSync(file('pending-update-check.json')))
  assert.ok(!fs.existsSync(file('update-proof.json')))
  undo()
  assert.equal(fs.readFileSync(file('update-rollback.json'), 'utf8'), earlier)
  assert.equal(fs.readFileSync(file('update-proof.json'), 'utf8'), proof)
  assert.ok(!fs.existsSync(file('pending-update-check.json')))

  // A first-ever update that never restarts leaves nothing behind.
  const fresh = tmp()
  su.writeUpdateNotes(fresh, { rollback: { oldImageId: 'sha256:now' }, pending: { at: '2026-12-08T21:00:00Z' } })()
  assert.deepEqual(fs.readdirSync(fresh), [])
})
