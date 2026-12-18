// "Keep my apps in step" (server/utils/watchCopy/inStep.js): everyone's
// profiles on every app, one row per person, kept in step without merging
// anybody. And the linked places it adds to Keep in step itself.
const test = require('node:test')
const assert = require('node:assert/strict')
const inStep = require('../server/utils/watchCopy/inStep')
const kis = require('../server/utils/watchCopy/keepInStep')
const { forgetForTests } = require('../server/utils/watchCopy/adapters')
const locks = require('../server/utils/watchCopy/locks')

const ACC = 'acc'
const T = Date.parse('2026-12-18T12:00:00Z')
const hit = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object') {
    if ('in' in v) return v.in.includes(row[k])
    if ('not' in v) return row[k] !== v.not && row[k] != null
    if ('gt' in v) return row[k] > v.gt
  }
  return v === undefined || (row[k] ?? null) === v
})

function table(rows = []) {
  return {
    rows,
    findMany: async ({ where, skip = 0 } = {}) => rows.filter((r) => hit(r, where)).slice(skip).map((r) => ({ ...r })),
    findFirst: async ({ where } = {}) => { const r = rows.find((x) => hit(x, where)); return r ? { ...r } : null },
    findUnique: async ({ where } = {}) => { const r = rows.find((x) => hit(x, where)); return r ? { ...r } : null },
    update: async ({ where, data }) => Object.assign(rows.find((x) => hit(x, where)), data),
    updateMany: async ({ where, data }) => { const m = rows.filter((x) => hit(x, where)); m.forEach((r) => Object.assign(r, data)); return { count: m.length } },
    deleteMany: async ({ where }) => { const m = rows.filter((x) => hit(x, where)); m.forEach((r) => rows.splice(rows.indexOf(r), 1)); return { count: m.length } },
    upsert: async ({ where, create, update }) => { const r = rows.find((x) => hit(x, where)); if (r) return Object.assign(r, update); rows.push({ ...create }); return create },
    createMany: async ({ data }) => { rows.push(...data) },
  }
}

const NUVIO_PROFILES = [{ profile_index: 1, name: 'Alex' }, { profile_index: 2, name: 'Mia' }, { profile_index: 3, name: 'Kids' }]

/**
 * Alex on Stremio (with a second profile, Kids), the same family's Nuvio
 * (Alex, Mia, Kids, all on one login) and an AIOStreams household of Alex,
 * with Mia signed in and Kids waiting for a PIN.
 */
function house({ kidsPin = true } = {}) {
  const libraries = { stremio: [], 'stremio:Kids': [] }
  const nuvioData = { 1: { watched: [], progress: [], library: [] }, 2: { watched: [], progress: [], library: [] }, 3: { watched: [], progress: [], library: [] } }
  const prisma = {
    user: table([
      { id: 'S', accountId: ACC, username: 'alex', email: 'alex@example.com', providerType: 'stremio', stremioAuthKey: 'k-main', stremioAccountId: 'sa', nuvioProfileId: 1 },
      { id: 'N', accountId: ACC, username: 'alexn', email: 'alex@example.com', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'na', nuvioProfileId: 1 },
      { id: 'J', accountId: ACC, username: 'Alex', email: 'id@server', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju1', jellyfinUserName: 'Alex' },
    ]),
    userProviderCredential: table(),
    stremioProfile: table([
      { id: 'p1', accountId: ACC, stremioAccountId: 'sa', profileId: 'sa', slot: 1, name: 'Alex', authKey: null },
      { id: 'p2', accountId: ACC, stremioAccountId: 'sa', profileId: 'sb', slot: 2, name: 'Kids', authKey: 'k-kids' },
    ]),
    jellyfinProfile: table([
      { id: 'h1', accountId: ACC, ownerUserId: 'J', jellyfinUserId: 'ju2', name: 'Mia', token: 't2', skip: false, needsPin: false, ownUserId: null },
      { id: 'h2', accountId: ACC, ownerUserId: 'J', jellyfinUserId: 'ju3', name: 'Kids', token: kidsPin ? null : 't3', skip: false, needsPin: kidsPin, ownUserId: null },
    ]),
    watchSyncSetting: table(),
    watchSyncMove: table(),
  }
  const stremioOf = (lib) => ({ getLibrary: async () => lib, addLibraryItem: async (items) => { for (const i of items) { const k = lib.findIndex((x) => x._id === i._id); if (k >= 0) lib[k] = i; else lib.push(i) } } })
  const nuvio = {
    getProfiles: async () => NUVIO_PROFILES,
    getProfileAvatars: async () => new Map(),
    getWatchState: async (p) => nuvioData[p],
    pushWatchedItems: async (p, items) => { nuvioData[p].watched.push(...items) },
    pushWatchProgress: async () => {}, pushLibraryItems: async () => {},
  }
  const made = []
  const deps = {
    decrypt: (t) => t,
    createProvider: (row) => {
      if (row.providerType === 'nuvio') return nuvio
      if (row.providerType === 'stremio') return stremioOf(row.stremioAuthKey === 'k-kids' ? libraries['stremio:Kids'] : libraries.stremio)
      return null
    },
    // What the route does with "Give them their own person".
    ownPerson: async ({ personId, side, profileId }) => {
      made.push({ personId, side, profileId })
      const index = Number(side.split(':')[1])
      const base = prisma.user.rows.find((u) => u.id === personId)
      const id = `${personId}${index}`
      const stremio = side.startsWith('stremio')
      prisma.user.rows.push({ ...base, id, username: stremio ? 'Kids' : NUVIO_PROFILES[index - 1].name, nuvioProfileId: index, ...(stremio ? { stremioProfileId: 'sb', stremioAuthKey: 'k-kids' } : {}) })
      return id
    },
  }
  return { prisma, deps, libraries, nuvioData, made }
}

// Stremio and the household listing are read through these; neither may reach the network here.
const sp = require('../server/utils/stremioProfiles')
sp.syncProfiles = async () => null

const fresh = () => { inStep.forgetForTests(); forgetForTests(); locks.forgetForTests() }
const settingOf = (w, id) => w.prisma.watchSyncSetting.rows.find((s) => s.userId === id)

test('every profile on every app is listed once, with the locked ones marked', async () => {
  fresh()
  const w = house()
  const s = await inStep.state(w.prisma, w.deps, ACC)
  assert.deepEqual(s.places.map((p) => [p.key, p.app, p.name, p.locked]), [
    ['S|stremio', 'stremio', 'Alex', null], ['S|stremio:2', 'stremio', 'Kids', null],
    ['N|nuvio:1', 'nuvio', 'Alex', null], ['N|nuvio:2', 'nuvio', 'Mia', null], ['N|nuvio:3', 'nuvio', 'Kids', null],
    ['J|jellyfin', 'aiostreams', 'Alex', null], ['J|jellyfin:Mia', 'aiostreams', 'Mia', null], ['J|jellyfin:Kids', 'aiostreams', 'Kids', 'pin'],
  ])
  assert.deepEqual(s.rows, [], 'nothing is on until Start')
  assert.deepEqual(s.proposal, [
    ['S|stremio', 'N|nuvio:1', 'J|jellyfin'], ['S|stremio:2', 'N|nuvio:3', 'J|jellyfin:Kids'], ['N|nuvio:2', 'J|jellyfin:Mia'],
  ], 'matched by name')
})

test('one profile on each app goes together whatever they are called', () => {
  const p = (key, app, name) => ({ key, app, names: [name], main: true, personId: key })
  assert.deepEqual(inStep.matchRows([p('a', 'stremio', 'thomas'), p('b', 'nuvio', 'Living room')]), [['a', 'b']])
  assert.deepEqual(inStep.matchRows([p('a', 'stremio', 'thomas'), p('b', 'nuvio', 'Living room'), p('c', 'nuvio', 'Kids')]), [['a'], ['b'], ['c']], 'two on one app: nobody is guessed')
})

test('the same email, or being one person here already, puts two sign-ins together', () => {
  const at = (key, app, name, personId, email) => ({ key, app, names: [name], main: true, personId, person: { email } })
  assert.deepEqual(inStep.matchRows([at('a', 'stremio', 'tom', '1', 'T@x.com'), at('b', 'stremio', 'ann', '2', 'a@x.com'), at('c', 'nuvio', 'Living room', '3', 't@x.com'), at('d', 'jellyfin', 'Annie', '2', 'id')]), [['a', 'c'], ['b', 'd']])
})

test('Start keeps the rows in step; nobody is merged and a row of profiles gets a person', async () => {
  fresh()
  const w = house({ kidsPin: false })
  const s = await inStep.state(w.prisma, w.deps, ACC)
  const after = await inStep.saveRows(w.prisma, w.deps, ACC, s.proposal, T)
  // Alex: their own setting, with the other two as linked places.
  const alex = settingOf(w, 'S')
  assert.equal(alex.enabled, true)
  assert.deepEqual(JSON.parse(alex.members), [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'both', label: 'Alex' }, { side: 'J|jellyfin', mode: 'both', label: 'Alex' }])
  // Kids and Mia are only profiles: one of each becomes a person to hold the row...
  assert.deepEqual(w.made.map((m) => m.side).sort(), ['nuvio:2', 'stremio:2'])
  // ...and everyone who was here still is.
  assert.deepEqual(w.prisma.user.rows.slice(0, 3).map((u) => u.id), ['S', 'N', 'J'])
  assert.equal(after.rows.length, 3)
  assert.deepEqual(after.rows.map((r) => r.places), [
    ['S|stremio', 'N|nuvio:1', 'J|jellyfin'], ['S2|stremio', 'N|nuvio:3', 'J|jellyfin:Kids'], ['N2|nuvio:2', 'J|jellyfin:Mia'],
  ])
})

test('a locked profile cannot be started, and a profile is on one row only', async () => {
  fresh()
  const w = house()
  await assert.rejects(inStep.saveRows(w.prisma, w.deps, ACC, [['N|nuvio:3', 'J|jellyfin:Kids']], T), /Kids on AIOStreams needs its PIN first/)
  await assert.rejects(inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1'], ['N|nuvio:1', 'J|jellyfin']], T), /on two rows/)
  await assert.rejects(inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'someone|nuvio:1']], T), /no longer there/)
  assert.equal(w.prisma.watchSyncSetting.rows.length, 0)
})

test('a profile that was locked since stays on its row when another row changes', async () => {
  fresh()
  const w = house({ kidsPin: false })
  const on = await inStep.saveRows(w.prisma, w.deps, ACC, [['N|nuvio:3', 'J|jellyfin:Kids'], ['S|stremio', 'N|nuvio:1', 'J|jellyfin']], T)
  Object.assign(w.prisma.jellyfinProfile.rows.find((r) => r.name === 'Kids'), { token: null, needsPin: true })
  inStep.forget(ACC)
  const kids = on.rows.find((r) => r.places.includes('J|jellyfin:Kids')).places
  const after = await inStep.saveRows(w.prisma, w.deps, ACC, [kids, ['S|stremio', 'N|nuvio:1']], T)
  assert.deepEqual(after.rows.map((r) => r.places).sort(), [kids, ['S|stremio', 'N|nuvio:1']].sort())
})

test('what is watched on one app reaches the others, across people', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  w.nuvioData[1].watched.push({ content_id: 'tt1', content_type: 'movie', title: 'New Film', watched_at: T + 60000 })
  w.nuvioData[2].watched.push({ content_id: 'tt9', content_type: 'movie', title: 'Mia’s film', watched_at: T + 60000 })
  const moved = await kis.runPerson(w.prisma, w.deps, settingOf(w, 'S'), T + 120000)
  assert.deepEqual(moved.map((m) => [m.title, m.from, [...m.to]]), [['New Film', 'Nuvio · alexn', ['Stremio']]])
  assert.equal(w.libraries.stremio.find((i) => i._id === 'tt1')?.state.flaggedWatched, 1)
  const s = await inStep.state(w.prisma, w.deps, ACC)
  assert.equal(s.rows[0].last.title, 'New Film')
})

test('a Stremio profile with no person of its own is read and written with its own key', async () => {
  fresh()
  const w = house()
  // N3 is the Kids profile's own person on Nuvio; Stremio's Kids stays a profile.
  w.prisma.user.rows.push({ ...w.prisma.user.rows[1], id: 'N3', username: 'Kids', nuvioProfileId: 3 })
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio:2', 'N3|nuvio:3']], T)
  assert.equal(w.made.length, 0, 'the row already has a person')
  w.nuvioData[3].watched.push({ content_id: 'tt5', content_type: 'movie', title: 'Cartoon', watched_at: T + 60000 })
  await kis.runPerson(w.prisma, w.deps, settingOf(w, 'N3'), T + 120000)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt5'), 'on the Kids profile')
  assert.ok(!w.libraries.stremio.length, 'never on the main one')
})

test('a busy copy into a linked sign-in is the linked person’s lock', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  w.libraries.stremio.push({ _id: 'tt2', type: 'movie', name: 'Film', state: { flaggedWatched: 1, lastWatched: new Date(T + 60000).toISOString(), timesWatched: 1 }, _mtime: new Date(T + 60000).toISOString() })
  locks.take(locks.keyOf(ACC, 'N', 'nuvio'), 'copy')
  const report = {}
  await kis.runPerson(w.prisma, w.deps, settingOf(w, 'S'), T + 120000, report)
  assert.match(report.problems.join(), /busy with a copy/)
  assert.equal(w.nuvioData[1].watched.length, 0)
})

test('changing a row keeps its clock, and a row that is gone is switched off', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1', 'J|jellyfin']], T + 3600000)
  assert.equal(+settingOf(w, 'S').enabledAt, T, 'still from the first Start')
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio']], T + 7200000)
  assert.equal(settingOf(w, 'S').enabled, false, 'a row of one is nothing to keep in step')
})

test('a profile left out of a row is not offered back on it, and can still go on another', async () => {
  fresh()
  const w = house({ kidsPin: false })
  const s = await inStep.state(w.prisma, w.deps, ACC)
  const [alex, kids] = s.proposal
  // Alex without AIOStreams, the Kids without Nuvio; Mia isn't kept in step at all.
  const on = await inStep.saveRows(w.prisma, w.deps, ACC, [alex.filter((k) => k !== 'J|jellyfin'), kids.filter((k) => k !== 'N|nuvio:3')], T)
  assert.deepEqual(on.proposal.slice(0, 2), on.rows.map((r) => r.places), 'nothing is put back on either row')
  for (const left of ['J|jellyfin', 'N|nuvio:3']) assert.ok(on.proposal.some((r) => r.length === 1 && r[0] === left), left)
  assert.ok(on.proposal.some((r) => r.includes('N|nuvio:2') && r.includes('J|jellyfin:Mia')), 'the others are still matched with each other')
  // Put back by hand, it counts again.
  const back = await inStep.saveRows(w.prisma, w.deps, ACC, [on.rows[0].places.concat('J|jellyfin'), on.rows[1].places], T)
  assert.ok(back.rows[0].places.includes('J|jellyfin'))
})

test('someone who is the second profile of a Nuvio account is that one by default', async () => {
  fresh()
  const w = house()
  w.prisma.user.rows.push({ ...w.prisma.user.rows[1], id: 'N2', username: 'Mia', nuvioProfileId: 2 })
  const d = await kis.describe(w.prisma, w.deps, ACC, 'N2')
  assert.deepEqual(d.places.map((p) => [p.side, p.mode]), [['nuvio:1', 'off'], ['nuvio:2', 'both'], ['nuvio:3', 'off']])
})

test('a linked place shows on the person’s own card, keeps its name when saved there, and goes when its person does', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  let d = await kis.describe(w.prisma, w.deps, ACC, 'S')
  assert.deepEqual(d.places.map((p) => [p.side, p.name, p.profile, p.mode]), [['stremio', 'Stremio', null, 'both'], ['N|nuvio:1', 'Nuvio', 'alexn', 'both']])
  await kis.save(w.prisma, w.deps, ACC, 'S', { members: d.places.map((p) => ({ side: p.side, mode: p.linked ? 'receive' : p.mode })) })
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members)[1], { side: 'N|nuvio:1', mode: 'receive', label: 'Alex' })
  // "Only receives" set there survives a change on the page.
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1', 'J|jellyfin']], T)
  assert.equal(JSON.parse(settingOf(w, 'S').members)[1].mode, 'receive')
  w.prisma.user.rows.splice(1, 1)
  d = await kis.describe(w.prisma, w.deps, ACC, 'S')
  assert.deepEqual(d.places.map((p) => p.side), ['stremio', 'J|jellyfin'])
})

test('another account’s sign-in can never be linked', async () => {
  fresh()
  const w = house()
  w.prisma.user.rows.push({ id: 'X', accountId: 'other', username: 'x', providerType: 'nuvio', nuvioRefreshToken: 'r', nuvioUserId: 'z' })
  await kis.save(w.prisma, w.deps, ACC, 'S', { enabled: true, members: [{ side: 'X|nuvio:1', mode: 'both' }] })
  const d = await kis.describe(w.prisma, w.deps, ACC, 'S')
  assert.deepEqual(d.places.map((p) => p.side), ['stremio'])
  await assert.rejects(inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'X|nuvio:1']], T), /no longer there/)
})

test('merging people carries what they were kept in step with', async () => {
  const set = (userId, enabled, members) => ({ userId, accountId: ACC, enabled, members: JSON.stringify(members), enabledAt: new Date(T), lastPassAt: null })
  const tx = { watchSyncSetting: table([set('S', true, [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'both' }, { side: 'J|jellyfin', mode: 'both' }])]), watchSyncMove: table([{ userId: 'N', title: 'x' }]) }
  // Nuvio's person merged into the holder: the place becomes their own.
  await kis.rehome(tx, ACC, 'N', 'S')
  assert.deepEqual(JSON.parse(tx.watchSyncSetting.rows[0].members).map((m) => m.side), ['stremio', 'nuvio:1', 'J|jellyfin'])
  assert.equal(tx.watchSyncMove.rows[0].userId, 'S')
  // The holder merged into somebody else: the setting goes with them.
  await kis.rehome(tx, ACC, 'S', 'J')
  assert.equal(tx.watchSyncSetting.rows.length, 1)
  assert.equal(tx.watchSyncSetting.rows[0].userId, 'J')
  assert.deepEqual(JSON.parse(tx.watchSyncSetting.rows[0].members).map((m) => m.side), ['stremio', 'nuvio:1', 'jellyfin'])
  // A household profile merged back is a profile of the account again.
  const back = { watchSyncSetting: table([set('S', true, [{ side: 'stremio', mode: 'both' }, { side: 'M|jellyfin', mode: 'both' }])]), watchSyncMove: table() }
  await kis.rehome(back, ACC, 'M', 'J', (side) => (side === 'jellyfin' ? 'jellyfin:Mia' : side))
  assert.deepEqual(JSON.parse(back.watchSyncSetting.rows[0].members).map((m) => m.side), ['stremio', 'J|jellyfin:Mia'])
  // Both were on: one setting with everything either had.
  const both = { watchSyncSetting: table([set('A', true, [{ side: 'stremio', mode: 'both' }]), set('B', true, [{ side: 'nuvio:1', mode: 'both' }, { side: 'C|jellyfin', mode: 'receive' }])]), watchSyncMove: table() }
  await kis.rehome(both, ACC, 'B', 'A')
  assert.equal(both.watchSyncSetting.rows.length, 1)
  assert.deepEqual(JSON.parse(both.watchSyncSetting.rows[0].members).map((m) => [m.side, m.mode]), [['stremio', 'both'], ['nuvio:1', 'both'], ['C|jellyfin', 'receive']])
})
