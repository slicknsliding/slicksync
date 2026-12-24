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
    delete: async ({ where }) => rows.splice(rows.findIndex((x) => hit(x, where)), 1)[0],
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
  settingOf(w, 'S').missed = '[1]'
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio']], T + 7200000)
  assert.equal(settingOf(w, 'S').enabled, false, 'a row of one is nothing to keep in step')
  assert.equal(settingOf(w, 'S').missed, null, 'what was missed goes with it')
  settingOf(w, 'S').missed = '[1]'
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T + 7300000)
  assert.equal(settingOf(w, 'S').missed, null, 'and a new Start begins without any')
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

test('nothing is said of a place on the page while nothing on its row sends', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  const s = settingOf(w, 'S')
  s.missed = JSON.stringify([{ key: 'tt1', ep: '', title: 'Film', what: 'Watched', at: T + 60000, to: [{ label: 'Stremio', why: 'missing' }] }])
  const last = async (members) => { s.members = JSON.stringify(members); return (await inStep.state(w.prisma, w.deps, ACC)).rows[0]?.last || null }
  assert.deepEqual((await last([{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'receive' }]))?.missed, ['Stremio'])
  assert.deepEqual((await last([{ side: 'stremio', mode: 'receive' }, { side: 'N|nuvio:1', mode: 'both' }]))?.missed, ['Stremio'])
  // Their own sign-in, not named: it sends, as on their card.
  assert.deepEqual((await last([{ side: 'N|nuvio:1', mode: 'receive' }]))?.missed, ['Stremio'])
  assert.equal(await last([{ side: 'stremio', mode: 'receive' }, { side: 'N|nuvio:1', mode: 'receive' }]), null)
  // The card agrees.
  assert.deepEqual((await kis.describe(w.prisma, w.deps, ACC, 'S')).moves, [])
})

test('what moved before still shows there, and a place that is gone or goes by its old name sends nothing', async () => {
  fresh()
  const w = house()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  const s = settingOf(w, 'S')
  s.missed = JSON.stringify([{ key: 'tt1', ep: '', title: 'Film', what: 'Watched', at: T + 60000, to: [{ label: 'Stremio', why: 'missing' }] }])
  w.prisma.watchSyncMove.rows.push({ userId: 'S', accountId: ACC, at: new Date(T), title: 'Older', what: 'Watched', fromLabel: 'Nuvio', toLabels: '["Stremio"]' })
  const last = async (members) => { s.members = JSON.stringify(members); inStep.forgetForTests(); return (await inStep.state(w.prisma, w.deps, ACC)).rows[0]?.last || null }
  const quiet = [{ side: 'stremio', mode: 'receive' }, { side: 'N|nuvio:1', mode: 'receive' }]
  assert.equal((await last([{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'receive' }]))?.title, 'Film')
  assert.equal((await last(quiet))?.title, 'Older')
  // A sender that is no longer here sends nothing.
  assert.equal((await last([...quiet, { side: 'GONE|nuvio:1', mode: 'both' }]))?.title, 'Older')
  // Mia is a person of her own now; the place still goes by the profile's name, and only receives.
  Object.assign(w.prisma.jellyfinProfile.rows.find((r) => r.id === 'h1'), { ownUserId: 'M' })
  w.prisma.user.rows.push({ id: 'M', accountId: ACC, username: 'Mia', email: 'm', providerType: 'jellyfin', jellyfinToken: 't2', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju2' })
  assert.equal((await last([...quiet, { side: 'J|jellyfin:Mia', mode: 'receive' }]))?.title, 'Older')
})

test('nothing is said on the page either while one place is left: a household profile of their own that is no longer signed in', async () => {
  const line = async (kidsPin) => {
    fresh()
    const w = house({ kidsPin })
    w.prisma.watchSyncSetting.rows.push({
      userId: 'J', accountId: ACC, enabled: true, enabledAt: new Date(T), lastPassAt: null,
      members: JSON.stringify([{ side: 'jellyfin', mode: 'off' }, { side: 'jellyfin:Kids', mode: 'receive' }, { side: 'S|stremio', mode: 'both' }]),
      missed: JSON.stringify([{ key: 'tt1', ep: '', title: 'Film', what: 'Watched', at: T + 60000, to: [{ label: 'AIOStreams · Kids', why: 'missing' }] }]),
    })
    const row = (await inStep.state(w.prisma, w.deps, ACC)).rows.find((r) => r.id === 'J')
    const card = await kis.describe(w.prisma, w.deps, ACC, 'J')
    return { places: row?.places, page: row?.last?.missed || null, card: card.moves.map((m) => m.missed) }
  }
  // Kids is signed in: Stremio and Kids are in step, and the line shows on both.
  assert.deepEqual(await line(false), { places: ['S|stremio', 'J|jellyfin:Kids'], page: ['AIOStreams · Kids'], card: [['AIOStreams · Kids']] })
  // Kids waits for a PIN: one place is left, nothing moves, nothing is said.
  assert.deepEqual(await line(true), { places: ['S|stremio', 'J|jellyfin:Kids'], page: null, card: [] })
})

const placed = (userId, members) => ({ userId, accountId: ACC, enabled: true, members: JSON.stringify(members), enabledAt: new Date(T), lastPassAt: null })
const placesOf = (t) => t.rows.map((s) => JSON.parse(s.members).map((m) => `${m.side} ${m.mode}`))

test('a place that is left out follows its profile too, and two renames at once land on one place each', async () => {
  const off = { watchSyncSetting: table([placed('S', [{ side: 'J|jellyfin:Mia', mode: 'off', label: 'Mia' }])]) }
  await kis.renameProfiles(off, ACC, 'J', new Map([['Mia', 'Mimi']]))
  assert.deepEqual(placesOf(off.watchSyncSetting), [['J|jellyfin:Mimi off']])
  await kis.profileBecamePerson(off, ACC, [{ ownerId: 'J', name: 'Mimi' }], 'M')
  assert.deepEqual(placesOf(off.watchSyncSetting), [['M|jellyfin off']])
  // B is renamed onto a name that already has a place: one place, B's.
  const two = { watchSyncSetting: table([placed('S', [{ side: 'J|jellyfin:A', mode: 'both' }, { side: 'J|jellyfin:B', mode: 'both' }, { side: 'J|jellyfin:B2', mode: 'receive' }])]) }
  await kis.renameProfiles(two, ACC, 'J', new Map([['A', 'A2'], ['B', 'B2']]))
  assert.deepEqual(placesOf(two.watchSyncSetting), [['J|jellyfin:A2 both', 'J|jellyfin:B2 both']])
})

test('signing in as a household user claims each unclaimed profile of theirs on those accounts, and its places', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  const row = (id, ownerUserId, ownUserId = null, name = 'Mia') => ({ id, ownerUserId, jellyfinUserId: 'ju2', name, ownUserId })
  const db = {
    // Listed by J and by K (under another name); L's is somebody's already; the last is not one of these accounts.
    jellyfinProfile: table([row('a', 'J'), row('b', 'K', null, 'Mi & Co'), row('c', 'L', 'Z'), row('d', 'ELSEWHERE')]),
    watchSyncSetting: table([
      placed('S', [{ side: 'J|jellyfin:Mia', mode: 'both' }]),
      placed('Q', [{ side: 'K|jellyfin:Mi%20%26%20Co', mode: 'both' }, { side: 'L|jellyfin:Mia', mode: 'both' }]),
      // Both of them, one left out: one place, and it is on.
      placed('R', [{ side: 'J|jellyfin:Mia', mode: 'off' }, { side: 'stremio', mode: 'both' }, { side: 'K|jellyfin:Mi%20%26%20Co', mode: 'receive' }]),
      // The other way round, the one that is on first: it stays on.
      placed('T', [{ side: 'J|jellyfin:Mia', mode: 'both' }, { side: 'stremio', mode: 'both' }, { side: 'K|jellyfin:Mi%20%26%20Co', mode: 'off' }]),
    ]),
  }
  await profiles.claimForPerson(db, { id: 'M', accountId: ACC }, ['J', 'K', 'L'], 'ju2')
  assert.deepEqual(db.jellyfinProfile.rows.map((r) => r.ownUserId), ['M', 'M', 'Z', null])
  assert.deepEqual(placesOf(db.watchSyncSetting), [['M|jellyfin both'], ['M|jellyfin both', 'L|jellyfin:Mia both'], ['M|jellyfin receive', 'stremio both'], ['M|jellyfin both', 'stremio both']])
})

test('settings that cannot be read never fail a sign-in or a household save', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  const away = { findMany: async () => { throw new Error('database is away') } }
  const claim = { jellyfinProfile: table([{ id: 'a', ownerUserId: 'J', jellyfinUserId: 'ju2', name: 'Mia', ownUserId: null }]), watchSyncSetting: away }
  await profiles.claimForPerson(claim, { id: 'M', accountId: ACC }, ['J'], 'ju2')
  assert.equal(claim.jellyfinProfile.rows[0].ownUserId, 'M')
  // A rename whose places cannot follow is not made; the sign-in details are still saved.
  const rows = [{ id: 'a', ownerUserId: 'J', jellyfinUserId: 'x', name: 'Old', loginName: 'Old', ownUserId: null }]
  const save = {
    watchSyncSetting: away,
    jellyfinProfile: { findMany: async () => rows.map((r) => ({ ...r })), findUnique: async () => ({ ...rows[0] }), update: async ({ data }) => Object.assign(rows[0], data) },
  }
  save.$transaction = async (fn) => { const kept = { ...rows[0] }; try { return await fn(save) } catch (e) { rows[0] = kept; throw e } }
  await profiles.saveHousehold(save, (t) => t, { id: 'J', accountId: ACC }, [{ jellyfinUserId: 'x', name: 'New', loginName: 'New', token: null }])
  assert.deepEqual([rows[0].name, rows[0].loginName], ['Old', 'New'])
})

test('a profile given a person of its own takes its places within the same step, whatever the person is called', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  // Somebody here is already called Mia, so the new person gets another username.
  const users = table([{ id: 'J', accountId: ACC, username: 'Alex', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerUrl: 'https://aio.example.com/jellyfin', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju1' }, { id: 'O', accountId: ACC, username: 'Mia' }])
  users.create = async ({ data }) => { const row = { id: 'M', ...data }; users.rows.push(row); return row }
  const real = { user: users, jellyfinProfile: table([{ id: 'h1', accountId: ACC, ownerUserId: 'J', jellyfinUserId: 'ju2', name: 'Mia', token: 't2', skip: false, ownUserId: null }]), watchSyncSetting: table([placed('S', [{ side: 'J|jellyfin:Mia', mode: 'receive' }])]), watchSyncMove: table() }
  const inside = new Proxy(real, { get: (t, n) => t[n] || (t[n] = table()) })
  // Outside the transaction the settings cannot be read at all.
  const outside = new Proxy(real, { get: (t, n) => (n === '$transaction' ? (fn) => fn(inside) : n === 'watchSyncSetting' ? { findMany: async () => { throw new Error('outside the transaction') } } : t[n] || (t[n] = table())) })
  const made = await profiles.separateProfile(outside, { profile: real.jellyfinProfile.rows[0], owner: users.rows[0] })
  assert.equal(made.person.username, 'Mia1')
  assert.deepEqual(placesOf(real.watchSyncSetting), [['M|jellyfin receive']])
})

test('the page lists its profiles again once one is renamed or becomes a person, so its row stays on', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  const start = async () => {
    fresh()
    const w = house()
    const db = new Proxy(w.prisma, { get: (t, n) => (n === '$transaction' ? (fn) => fn(db) : t[n] || (t[n] = table())) })
    await inStep.saveRows(db, w.deps, ACC, [['S|stremio', 'J|jellyfin:Mia'], ['N|nuvio:1', 'N|nuvio:2']], T)
    assert.deepEqual((await inStep.state(db, w.deps, ACC)).rows.map((r) => r.places), [['S|stremio', 'J|jellyfin:Mia'], ['N|nuvio:1', 'N|nuvio:2']])
    return { w, db }
  }
  // Whatever happened, the page shows the row with its place as it is now, and saving the other row leaves it on.
  const stays = async ({ w, db }, place) => {
    const rows = (await inStep.state(db, w.deps, ACC)).rows.map((r) => r.places)
    assert.deepEqual(rows, [['S|stremio', place], ['N|nuvio:1', 'N|nuvio:2']])
    await inStep.saveRows(db, w.deps, ACC, rows, T + 1000)
    assert.equal(settingOf(w, 'S').enabled, true)
  }
  // Renamed on the server.
  const renamed = await start()
  renamed.db.jellyfinProfile.findUnique = async ({ where }) => renamed.db.jellyfinProfile.findFirst({ where: where.ownerUserId_jellyfinUserId })
  await profiles.saveHousehold(renamed.db, (t) => t, renamed.w.prisma.user.rows.find((u) => u.id === 'J'), [{ jellyfinUserId: 'ju2', name: 'Mimi', loginName: 'Mimi', token: null, needsPin: false }])
  await stays(renamed, 'J|jellyfin:Mimi')
  // Signed in on her own.
  const claimed = await start()
  claimed.w.prisma.user.rows.push({ id: 'M', accountId: ACC, username: 'Mia', email: 'mia@example.com', providerType: 'jellyfin', jellyfinToken: 't2', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju2', jellyfinUserName: 'Mia' })
  await profiles.claimForPerson(claimed.db, { id: 'M', accountId: ACC }, ['J'], 'ju2')
  await stays(claimed, 'M|jellyfin')
  // Given her own person on the household card.
  const split = await start()
  split.w.prisma.user.create = async ({ data }) => { const row = { id: 'M', ...data }; split.w.prisma.user.rows.push(row); return row }
  await profiles.separateProfile(split.db, { profile: split.w.prisma.jellyfinProfile.rows.find((r) => r.id === 'h1'), owner: { ...split.w.prisma.user.rows.find((u) => u.id === 'J'), jellyfinServerUrl: 'https://aio.example.com/jellyfin' } })
  await stays(split, 'M|jellyfin')
})

test('a profile that becomes a person of its own is kept in step as that person, and as the profile again once merged back', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  const set = (userId, members, accountId = ACC) => ({ userId, accountId, enabled: true, members: JSON.stringify(members), enabledAt: new Date(T), lastPassAt: null })
  // S is kept in step with J's profile Mia; J with their own Mia; K with somebody else's Mia; and another household.
  const start = () => table([
    set('S', [{ side: 'stremio', mode: 'both' }, { side: 'J|jellyfin:Mia', mode: 'receive', label: 'Mia' }]),
    set('J', [{ side: 'jellyfin', mode: 'both' }, { side: 'jellyfin:Mia', mode: 'both' }]),
    set('K', [{ side: 'L|jellyfin:Mia', mode: 'both', label: 'Mia' }]),
    set('X', [{ side: 'J|jellyfin:Mia', mode: 'both' }], 'another-account'),
  ])
  const sides = (t) => t.rows.map((s) => JSON.parse(s.members).map((m) => `${m.side} ${m.mode}`))
  const AS_PERSON = [['stremio both', 'M|jellyfin receive'], ['jellyfin both', 'M|jellyfin both'], ['L|jellyfin:Mia both'], ['J|jellyfin:Mia both']]
  const AS_PROFILE = [['stremio both', 'J|jellyfin:Mia receive'], ['jellyfin both', 'jellyfin:Mia both'], ['L|jellyfin:Mia both'], ['J|jellyfin:Mia both']]

  const db = { watchSyncSetting: start(), watchSyncMove: table() }
  await kis.profileBecamePerson(db, ACC, [{ ownerId: 'J', name: 'Mia' }], 'M')
  assert.deepEqual(sides(db.watchSyncSetting), AS_PERSON)
  await kis.rehome(db, ACC, 'M', 'J', (side) => (side === 'jellyfin' ? 'jellyfin:Mia' : side))
  assert.deepEqual(sides(db.watchSyncSetting), AS_PROFILE)

  // Separate, on the household card.
  const users = table([{ id: 'J', accountId: ACC, username: 'Alex', providerType: 'jellyfin', jellyfinToken: 't', jellyfinServerUrl: 'https://aio.example.com/jellyfin', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju1' }])
  users.create = async ({ data }) => { const row = { id: 'M', ...data }; users.rows.push(row); return row }
  const real = { user: users, jellyfinProfile: table([{ id: 'h1', accountId: ACC, ownerUserId: 'J', jellyfinUserId: 'ju2', name: 'Mia', token: 't2', skip: false, ownUserId: null }]), watchSyncSetting: start(), watchSyncMove: table() }
  const sep = new Proxy(real, { get: (t, name) => (name === '$transaction' ? (fn) => fn(sep) : t[name] || (t[name] = table())) })
  const made = await profiles.separateProfile(sep, { profile: real.jellyfinProfile.rows[0], owner: users.rows[0] })
  assert.equal(made.person.id, 'M')
  assert.equal(real.jellyfinProfile.rows[0].ownUserId, 'M')
  assert.deepEqual(sides(real.watchSyncSetting), AS_PERSON)

  // Signing in on their own with that household user's account.
  const claim = { jellyfinProfile: table([{ id: 'h1', ownerUserId: 'J', jellyfinUserId: 'ju2', name: 'Mia', ownUserId: null }, { id: 'h2', ownerUserId: 'J', jellyfinUserId: 'ju3', name: 'Kids', ownUserId: null }]), watchSyncSetting: start() }
  await profiles.claimForPerson(claim, { id: 'M', accountId: ACC }, ['J'], 'ju2')
  assert.deepEqual(claim.jellyfinProfile.rows.map((r) => r.ownUserId), ['M', null])
  assert.deepEqual(sides(claim.watchSyncSetting), AS_PERSON)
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
  // Only the one who leaves was on: their setting carries on, with what was missed.
  const missed = '[{"key":"tt1","ep":"","to":[]}]'
  const off = { watchSyncSetting: table([set('A', false, []), { ...set('B', true, [{ side: 'nuvio:1', mode: 'both' }]), missed }]), watchSyncMove: table() }
  await kis.rehome(off, ACC, 'B', 'A')
  assert.deepEqual(off.watchSyncSetting.rows.map((s) => [s.userId, s.enabled, s.missed]), [['A', true, missed]])
})

// Mia, a household profile on Alex's AIOMetadata, is a person of her own (M)
// and kept in step with her Nuvio profile. `asked` is every call the server gets.
async function miaOnHerOwn() {
  fresh()
  const w = house()
  const J = w.prisma.user.rows.find((u) => u.id === 'J')
  Object.assign(J, { jellyfinServerUrl: 'https://aiom.example.com/jellyfin', jellyfinServerKind: 'aiometadata' })
  w.prisma.user.rows.push({ ...J, id: 'M', username: 'Mia', email: 'mia@server', jellyfinToken: 't2', jellyfinUserId: 'ju2', jellyfinUserName: 'Mia' })
  const profile = w.prisma.jellyfinProfile.rows[0]
  profile.ownUserId = 'M'
  const db = new Proxy(w.prisma, { get: (t, n) => (n === '$transaction' ? (fn) => fn(db) : t[n] || (t[n] = table())) })
  const profiles = require('../server/utils/jellyfinProfiles')
  const { createJellyfinProvider } = require('../server/providers/jellyfin')
  const other = w.deps.createProvider
  w.deps.createProvider = (row) => (row.providerType !== 'jellyfin' ? other(row) : createJellyfinProvider({
    serverUrl: row.jellyfinServerUrl, token: row.jellyfinToken, userId: row.jellyfinUserId, serverKind: 'aiometadata', serverId: 'srv-back', slicksyncUserId: row.id,
    resolveProfiles: () => profiles.trackedProfiles(db, (t) => t, row.id),
  }))
  // Alex's own profile has just finished a film, and so has Mia on Nuvio.
  w.nuvioData[2].watched.push({ content_id: 'tt9', content_type: 'movie', title: 'Mia Film', watched_at: T + 60000 })
  const asked = []
  const server = async (url, opts) => {
    const { pathname, searchParams } = new URL(url)
    const token = /Token="([^"]+)"/.exec(String(opts?.headers?.Authorization || ''))?.[1]
    asked.push(`${token} ${opts?.method || 'GET'} ${pathname.replace('/jellyfin', '')}`)
    const alexPlayed = token === 't' && pathname.endsWith('/Items') && searchParams.get('Filters') === 'IsPlayed'
    const body = alexPlayed
      ? { Items: [{ Type: 'Movie', Id: 'j1', Name: 'Alex Film', RunTimeTicks: 60000000000, ProviderIds: { Imdb: 'tt1' }, UserData: { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: new Date(T + 30000).toISOString() } }] }
      : /\/Items\/[^/]+$/.test(pathname) ? { Id: pathname.split('/').pop() } : { Items: [] }
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) }
  }
  const mergeBack = () => profiles.mergeProfileBack(db, { profile: { ...profile }, owner: { ...J } })
  const modes = (id) => JSON.parse(settingOf(w, id).members).map((m) => `${m.side} ${m.mode}`)
  return { w, db, asked, server, mergeBack, modes }
}

test('a profile’s person merged back: the main profile stays out of what they were kept in step with', async (t) => {
  const { w, db, asked, server, mergeBack, modes } = await miaOnHerOwn()
  await inStep.saveRows(db, w.deps, ACC, [['M|jellyfin', 'N|nuvio:2']], T)
  assert.deepEqual(modes('M'), ['jellyfin both', 'N|nuvio:2 both'])
  assert.equal(settingOf(w, 'J'), undefined, 'Alex has nothing kept in step')

  await mergeBack()
  assert.equal(settingOf(w, 'M'), undefined)
  assert.deepEqual(modes('J'), ['jellyfin:Mia both', 'N|nuvio:2 both', 'jellyfin off'])
  // The card on Alex's page, and the page: Alex's own profile is left out.
  fresh()
  const card = await kis.describe(db, w.deps, ACC, 'J')
  assert.deepEqual(card.places.map((p) => `${p.side} ${p.mode}`), ['jellyfin off', 'jellyfin:Mia both', 'N|nuvio:2 both'])
  const page = await inStep.state(db, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['J', ['N|nuvio:2', 'J|jellyfin:Mia']]])
  assert.equal(page.proposal.find((r) => r.includes('J|jellyfin:Mia')).includes('J|jellyfin'), false, 'and it is not offered back onto that row')

  // The next pass: Mia's film goes to Mia's profile. Nothing is written to
  // Alex's own profile, nothing is read from it, and Alex's film goes nowhere.
  t.mock.method(global, 'fetch', server)
  await kis.runAll(db, () => w.deps, T + 120000)
  assert.equal(settingOf(w, 'J').lastError, null)
  assert.ok(asked.some((a) => /^t2 POST \/UserPlayedItems\//.test(a)), 'marked watched as Mia')
  assert.deepEqual(asked.filter((a) => /^t (POST|DELETE) /.test(a)), [], 'nothing written as Alex')
  assert.deepEqual(asked.filter((a) => /^t GET .*\/(Items|Resume)$/.test(a)), [], 'Alex’s viewing was not read')
  assert.deepEqual(w.nuvioData[2].watched.map((i) => i.content_id), ['tt9'], 'Alex’s film was not sent to Mia’s Nuvio')
  assert.deepEqual(w.prisma.watchSyncMove.rows.map((m) => [m.userId, m.title, m.toLabels]), [['J', 'Mia Film', '["AIOMetadata · Mia"]']])

  // Saved again from the page as it stands: the row is still Alex's and runs on from where it was, nobody
  // becomes a person for it, and Alex's own profile is still left out.
  const was = { ...settingOf(w, 'J') }
  const saved = await inStep.saveRows(db, w.deps, ACC, page.rows.map((r) => r.places), T + 180000)
  assert.deepEqual(w.made, [], 'Mia stays merged: no profile is made a person')
  assert.deepEqual(saved.rows.map((r) => [r.id, r.places]), [['J', ['N|nuvio:2', 'J|jellyfin:Mia']]])
  assert.equal(settingOf(w, 'J').enabled, true)
  assert.deepEqual([+settingOf(w, 'J').enabledAt, +settingOf(w, 'J').lastPassAt], [+was.enabledAt, +was.lastPassAt])
  assert.deepEqual(modes('J').filter((m) => !m.endsWith(' off')), ['jellyfin:Mia both', 'N|nuvio:2 both'])
  assert.equal(JSON.parse(settingOf(w, 'J').members).find((m) => m.side === 'jellyfin').mode, 'off')
})

test('a row stays with the one who holds it while a profile of theirs is on it', async () => {
  const merged = async () => {
    const x = await miaOnHerOwn()
    await inStep.saveRows(x.db, x.w.deps, ACC, [['M|jellyfin', 'N|nuvio:2']], T)
    await x.mergeBack()
    fresh()
    return x
  }
  const held = (w) => w.prisma.watchSyncSetting.rows.filter((s) => s.enabled).map((s) => s.userId).sort()

  // Another profile is put on the row: still Alex's, nobody is made a person.
  let { w, db, modes } = await merged()
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'J|jellyfin:Mia', 'S|stremio:2']], T + 180000)
  assert.deepEqual([w.made, held(w)], [[], ['J']])
  assert.deepEqual(modes('J').filter((m) => !m.endsWith(' off')), ['jellyfin:Mia both', 'N|nuvio:2 both', 'S|stremio:2 both'])

  // Somebody's own sign-in is put on it: the row is still Alex's, as it was, not theirs from now on.
  ;({ w, db, modes } = await merged())
  const since = +settingOf(w, 'J').enabledAt
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'J|jellyfin:Mia', 'S|stremio']], T + 180000)
  assert.deepEqual([w.made, held(w)], [[], ['J']])
  assert.equal(+settingOf(w, 'J').enabledAt, since)
  assert.deepEqual(modes('J').filter((m) => !m.endsWith(' off')), ['jellyfin:Mia both', 'N|nuvio:2 both', 'S|stremio both'])

  // Alex's own profile gets a row too: that one is Alex's, and the row of profiles gets a person, as any does.
  ;({ w, db } = await merged())
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'J|jellyfin:Mia'], ['J|jellyfin', 'S|stremio']], T + 180000)
  assert.deepEqual([w.made.map((m) => m.side), held(w)], [['nuvio:2'], ['J', 'N2']])
  assert.deepEqual(JSON.parse(settingOf(w, 'J').members).filter((m) => m.mode !== 'off').map((m) => m.side), ['jellyfin', 'S|stremio'])

  // Mia's profile is taken off the row: nothing of Alex's is on it, so it gets a person, as any row of profiles does.
  ;({ w, db } = await merged())
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'S|stremio:2']], T + 180000)
  assert.deepEqual([w.made.map((m) => m.side), held(w)], [['nuvio:2'], ['N2']])

  // Their row is split in two, a profile of theirs on each: one setting each, so the first stays theirs and the
  // second gets a person.
  ;({ w, db } = await merged())
  Object.assign(w.prisma.jellyfinProfile.rows.find((r) => r.name === 'Kids'), { token: 't3', needsPin: false })
  fresh()
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'J|jellyfin:Mia', 'N|nuvio:3', 'J|jellyfin:Kids']], T + 180000)
  assert.deepEqual([w.made, held(w)], [[], ['J']])
  await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:2', 'J|jellyfin:Mia'], ['N|nuvio:3', 'J|jellyfin:Kids']], T + 240000)
  assert.deepEqual([w.made.map((m) => m.side), held(w)], [['nuvio:3'], ['J', 'N3']])
  assert.deepEqual(JSON.parse(settingOf(w, 'J').members).filter((m) => m.mode !== 'off').map((m) => m.side), ['jellyfin:Mia', 'N|nuvio:2'])
  assert.deepEqual(JSON.parse(settingOf(w, 'N3').members).filter((m) => m.mode !== 'off').map((m) => m.side), ['nuvio:3', 'J|jellyfin:Kids'])

  // Someone takes their own sign-in off their row by hand: the same. The row stays theirs, their sign-in left out.
  fresh()
  w = house({ kidsPin: false })
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'S|stremio:2', 'N|nuvio:3']], T)
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio:2', 'N|nuvio:3']], T + 180000)
  assert.deepEqual([w.made, held(w)], [[], ['S']])
  assert.equal(+settingOf(w, 'S').enabledAt, T)
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members).map((m) => `${m.side} ${m.mode}`).filter((m) => !m.includes('|jellyfin')), ['stremio off', 'S|stremio:2 both', 'N|nuvio:3 both'])

  // Someone's own row is taken away and a row of profiles made instead: a new row, so it gets a person, as before.
  fresh()
  w = house({ kidsPin: false })
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'N|nuvio:1']], T)
  assert.deepEqual([w.made, held(w)], [[], ['S']])
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio:2', 'N|nuvio:3']], T + 180000)
  assert.deepEqual([w.made.map((m) => m.side), held(w)], [['stremio:2'], ['S2']])
})

// Who holds which row, since when, and what is on it.
const rowsOn = (w) => w.prisma.watchSyncSetting.rows.filter((s) => s.enabled)
  .map((s) => [s.userId, +s.enabledAt, +s.lastPassAt, JSON.parse(s.members).filter((m) => m.mode !== 'off').map((m) => `${m.side} ${m.mode}`).sort()])
  .sort((a, b) => (a[0] < b[0] ? -1 : 1))

test('a profile’s person merged back while the main person is on somebody else’s row: saving the page as it stands changes nothing', async () => {
  const { w, db, mergeBack } = await miaOnHerOwn()
  // Alex's row is held by Alex's Stremio person, with Alex's server sign-in on it; Mia holds her own.
  await inStep.saveRows(db, w.deps, ACC, [['S|stremio', 'J|jellyfin'], ['M|jellyfin', 'N|nuvio:2']], T)
  for (const s of w.prisma.watchSyncSetting.rows) s.lastPassAt = new Date(T + 100000)
  await mergeBack()
  fresh()
  const page = await inStep.state(db, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['S', ['S|stremio', 'J|jellyfin']], ['J', ['N|nuvio:2', 'J|jellyfin:Mia']]])
  const was = rowsOn(w)
  const rows = page.rows.map((r) => r.places)
  for (const order of [rows, [...rows].reverse()]) {
    await inStep.saveRows(db, w.deps, ACC, order, T + 180000)
    assert.deepEqual(w.made, [], 'Mia stays merged: no profile is made a person')
    assert.deepEqual(rowsOn(w), was, 'both rows run on, with who held them')
  }
  // Mia's row is taken off: Alex's is still the Stremio person's.
  await inStep.saveRows(db, w.deps, ACC, [rows[0]], T + 240000)
  assert.deepEqual([w.made, rowsOn(w)], [[], was.filter(([id]) => id === 'S')])
})

test('a Stremio profile’s person merged back while the main one is on somebody else’s row: saving the page as it stands changes nothing', async () => {
  // Alex's row is the server person's, who only sends to Alex's Stremio; Kids is a person of their own (S2), as in the test below.
  const merged = async () => {
    fresh()
    const w = house()
    w.prisma.user.rows.push({ ...w.prisma.user.rows[0], id: 'S2', username: 'Kids', nuvioProfileId: 2, stremioProfileId: 'sb', stremioAuthKey: 'k-kids' })
    w.prisma.watchSyncSetting.rows.push(
      { ...placed('J', [{ side: 'jellyfin', mode: 'both' }, { side: 'S|stremio', mode: 'receive', label: 'Alex' }]), lastPassAt: new Date(T + 100000) },
      { ...placed('S2', [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:3', mode: 'both', label: 'Kids' }]), lastPassAt: new Date(T + 100000) })
    await kis.rehome(w.prisma, ACC, 'S2', 'S', (side) => (side === 'stremio' ? 'stremio:2' : side))
    w.prisma.user.rows.splice(w.prisma.user.rows.findIndex((u) => u.id === 'S2'), 1)
    return w
  }
  let w = await merged()
  const was = rowsOn(w)
  const page = await inStep.state(w.prisma, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['J', ['S|stremio', 'J|jellyfin']], ['S', ['S|stremio:2', 'N|nuvio:3']]])
  await inStep.saveRows(w.prisma, w.deps, ACC, page.rows.map((r) => r.places), T + 180000)
  assert.deepEqual(w.made, [], 'Kids stays merged')
  assert.deepEqual(rowsOn(w), was, 'both rows run on, with who held them')

  // The Kids row is taken off: Alex's row is not handed to the Stremio person for it.
  w = await merged()
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio', 'J|jellyfin']], T + 180000)
  assert.deepEqual([w.made, rowsOn(w)], [[], was.filter(([id]) => id === 'J')])
})

test('what was watched just before the page is saved still arrives after a profile’s person was merged back', async () => {
  fresh()
  const w = house()
  // Everyone on the rows is a person: Kids on Stremio (S2, merged back into Alex) and Kids on Nuvio (N3).
  w.prisma.user.rows.push({ ...w.prisma.user.rows[0], id: 'S2', username: 'Kids', nuvioProfileId: 2, stremioProfileId: 'sb', stremioAuthKey: 'k-kids' }, { ...w.prisma.user.rows[1], id: 'N3', username: 'Kids', nuvioProfileId: 3 })
  w.prisma.watchSyncSetting.rows.push(
    { ...placed('N', [{ side: 'nuvio:1', mode: 'both' }, { side: 'S|stremio', mode: 'both', label: 'Alex' }]), lastPassAt: new Date(T + 100000) },
    { ...placed('S2', [{ side: 'stremio', mode: 'both' }, { side: 'N3|nuvio:3', mode: 'both', label: 'Kids' }]), lastPassAt: new Date(T + 100000) })
  await kis.rehome(w.prisma, ACC, 'S2', 'S', (side) => (side === 'stremio' ? 'stremio:2' : side))
  w.prisma.user.rows.splice(w.prisma.user.rows.findIndex((u) => u.id === 'S2'), 1)
  const was = rowsOn(w)
  w.nuvioData[3].watched.push({ content_id: 'tt7', content_type: 'movie', title: 'Film', watched_at: T + 150000 })
  const page = await inStep.state(w.prisma, w.deps, ACC)
  await inStep.saveRows(w.prisma, w.deps, ACC, page.rows.map((r) => r.places), T + 180000)
  assert.deepEqual(rowsOn(w), was, 'both rows run on, with who held them')
  await kis.runAll(w.prisma, () => w.deps, T + 340000)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt7'), 'the film is on the Kids profile')
  assert.deepEqual(w.libraries.stremio, [], 'and not on Alex’s own')
})

test('two people merged, each on a row of their own before: saving the page as it stands changes nothing', async () => {
  fresh()
  const w = house()
  // Alex's Stremio is a sign-in of the server person now. It is on the Nuvio person's row; the server's household is on their own.
  const S = w.prisma.user.rows.shift()
  w.prisma.userProviderCredential.rows.push({ id: 'c1', userId: 'J', providerType: 'stremio', stremioAuthKey: S.stremioAuthKey })
  w.prisma.watchSyncSetting.rows.push(placed('N', [{ side: 'nuvio:1', mode: 'both' }, { side: 'J|stremio', mode: 'both', label: 'Alex' }]),
    placed('J', [{ side: 'stremio', mode: 'off' }, { side: 'jellyfin', mode: 'both' }, { side: 'N|nuvio:2', mode: 'both', label: 'Mia' }]))
  const was = rowsOn(w)
  const page = await inStep.state(w.prisma, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => r.id).sort(), ['J', 'N'])
  await inStep.saveRows(w.prisma, w.deps, ACC, page.rows.map((r) => r.places), T + 180000)
  assert.deepEqual([w.made, rowsOn(w)], [[], was])

  // Nothing is left of the server person's row but one place, so the page doesn't show it: they still don't take the other one.
  settingOf(w, 'J').members = JSON.stringify([{ side: 'stremio', mode: 'off' }, { side: 'jellyfin', mode: 'off' }, { side: 'N|nuvio:2', mode: 'both', label: 'Mia' }])
  await inStep.saveRows(w.prisma, w.deps, ACC, [['J|stremio', 'N|nuvio:1']], T + 240000)
  assert.deepEqual([w.made, rowsOn(w)], [[], was.filter(([id]) => id === 'N')])
})

test('someone’s own sign-in put on their row after a merge: the row stays theirs, and what only receives there still does', async () => {
  // Alex's row is one person's and the Kids row another's, with one place on it that only receives. Kids was a person
  // (S2 or N3) until merged back into the main one, whose own sign-in is on Alex's row.
  const merged = async (from, to, rows) => {
    fresh()
    const w = house()
    const main = w.prisma.user.rows.find((u) => u.id === to)
    w.prisma.user.rows.push({ ...main, id: from, username: 'Kids', ...(from === 'S2' ? { stremioProfileId: 'sb', stremioAuthKey: 'k-kids' } : { nuvioProfileId: 3 }) })
    w.prisma.watchSyncSetting.rows.push(...rows.map((s) => ({ ...s, lastPassAt: new Date(T + 100000) })))
    await kis.rehome(w.prisma, ACC, from, to, (side) => (side === 'stremio' ? 'stremio:2' : side))
    w.prisma.user.rows.splice(w.prisma.user.rows.findIndex((u) => u.id === from), 1)
    return w
  }
  // Alex's Stremio joins the Kids row, and Alex's row is dropped.
  let w = await merged('S2', 'S', [placed('N', [{ side: 'nuvio:1', mode: 'both' }, { side: 'S|stremio', mode: 'both', label: 'Alex' }]),
    placed('S2', [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:3', mode: 'receive', label: 'Kids' }])])
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio:2', 'N|nuvio:3', 'S|stremio']], T + 180000)
  assert.deepEqual([w.made, rowsOn(w)], [[], [['S', T, T + 100000, ['N|nuvio:3 receive', 'S|stremio:2 both', 'stremio both']]]])
  w.nuvioData[3].watched.push({ content_id: 'tt7', content_type: 'movie', title: 'Film', watched_at: T + 200000 })
  await kis.runAll(w.prisma, () => w.deps, T + 340000)
  assert.deepEqual(w.libraries, { stremio: [], 'stremio:Kids': [] }, 'a film on the one that only receives goes nowhere')

  // The same with Alex's Nuvio.
  w = await merged('N3', 'N', [placed('S', [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'both', label: 'Alex' }]),
    placed('N3', [{ side: 'nuvio:3', mode: 'both' }, { side: 'S|stremio:2', mode: 'receive', label: 'Kids' }])])
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S|stremio:2', 'N|nuvio:3', 'N|nuvio:1']], T + 180000)
  assert.deepEqual([w.made, rowsOn(w)], [[], [['N', T, T + 100000, ['S|stremio:2 receive', 'nuvio:1 both', 'nuvio:3 both']]]])
})

test('whoever holds a row keeps it when the rows are changed, also with a sign-in of theirs on another one', async () => {
  // The rows as they are, by who holds them, then the rows as saved. Answers who holds each saved row.
  const save = async (now, rows, { people = [], oneSignIn = false } = {}) => {
    fresh()
    const w = house({ kidsPin: false })
    const users = w.prisma.user.rows
    if (people.includes('S2')) users.push({ ...users[0], id: 'S2', stremioProfileId: 'sb', stremioAuthKey: 'k-kids' })
    if (people.includes('N2')) users.push({ ...users[1], id: 'N2', nuvioProfileId: 2 })
    // Alex's Stremio merged into the server person.
    if (oneSignIn) w.prisma.userProviderCredential.rows.push({ id: 'c1', userId: 'J', providerType: 'stremio', stremioAuthKey: users.shift().stremioAuthKey })
    for (const [id, keys] of Object.entries(now)) {
      const own = { S: ['stremio'], S2: ['stremio'], N: ['nuvio:1'], N2: ['nuvio:2'], J: oneSignIn ? ['stremio', 'jellyfin'] : ['jellyfin'] }[id]
      w.prisma.watchSyncSetting.rows.push(placed(id, [...own.filter((side) => !keys.includes(`${id}|${side}`)).map((side) => ({ side, mode: 'off' })),
        ...keys.map((k) => ({ side: k.startsWith(`${id}|`) && k !== 'S|stremio:2' ? k.slice(id.length + 1) : k, mode: 'both' }))]))
    }
    const after = await inStep.saveRows(w.prisma, w.deps, ACC, rows, T + 180000)
    // A profile that became a person is listed under a new name: found by the rest of the row.
    return rows.filter((r) => r.length > 1).map((r) => after.rows.find((x) => r.some((k) => x.places.includes(k))).id)
  }
  const alex = ['S|stremio', 'N|nuvio:1', 'J|jellyfin']

  assert.deepEqual(await save({ S: ['S|stremio:2', 'J|jellyfin:Kids'], N2: ['N2|nuvio:2', 'J|jellyfin:Mia'], N: ['N|nuvio:1', 'N|nuvio:3'] },
    [['N2|nuvio:2', 'S|stremio'], ['S|stremio:2', 'J|jellyfin:Kids'], ['N|nuvio:1', 'N|nuvio:3', 'J|jellyfin:Mia']], { people: ['N2'] }),
  ['N2', 'S', 'N'], 'a sign-in that was on no row is put on somebody else’s')

  assert.deepEqual(await save({ S: alex, N: ['S|stremio:2', 'N|nuvio:3', 'J|jellyfin:Kids'] },
    [[...alex, 'J|jellyfin:Kids'], ['S|stremio:2', 'N|nuvio:3']]),
  ['S', 'N'], 'a profile is moved from one row to the other')

  assert.deepEqual(await save({ S: alex, N: ['S|stremio:2', 'N|nuvio:2', 'N|nuvio:3', 'J|jellyfin:Mia'] },
    [['S|stremio', 'N|nuvio:1'], ['S|stremio:2', 'N|nuvio:2', 'N|nuvio:3', 'J|jellyfin:Mia', 'J|jellyfin']]),
  ['S', 'N'], 'a sign-in is moved from one row to the other')

  assert.deepEqual(await save({ S: ['S|stremio', 'N|nuvio:1', 'J|jellyfin:Mia'], N: ['S|stremio:2', 'N|nuvio:3', 'J|jellyfin:Kids'], J: ['N|nuvio:2', 'J|jellyfin'] },
    [['S|stremio', 'N|nuvio:1', 'J|jellyfin:Mia'], ['S|stremio:2', 'N|nuvio:3', 'J|jellyfin:Kids'], ['J|jellyfin']]),
  ['S', 'N'], 'a third row is taken off')

  assert.deepEqual(await save({ S: [...alex, 'S|stremio:2', 'N|nuvio:3', 'J|jellyfin:Kids'], N: ['N|nuvio:2', 'J|jellyfin:Mia'] },
    [['N|nuvio:2', 'J|jellyfin:Mia'], ['S|stremio:2', 'N|nuvio:1', 'N|nuvio:3', 'J|jellyfin', 'J|jellyfin:Kids']]),
  ['N', 'S'], 'someone’s own sign-in is taken off their row')

  // Alex's row loses the Stremio person's place, so it goes to somebody on it; the server person's stays theirs.
  assert.deepEqual(await save({ S: alex, N: ['S|stremio:2', 'N|nuvio:2'], J: ['J|jellyfin:Mia', 'J|jellyfin:Kids'] },
    [['S|stremio:2', 'N|nuvio:2'], ['N|nuvio:1', 'J|jellyfin'], ['J|jellyfin:Mia', 'J|jellyfin:Kids']]),
  ['S2', 'N', 'J'])

  assert.deepEqual(await save({ N: ['J|jellyfin', 'N|nuvio:2', 'N|nuvio:3'], S: ['J|jellyfin:Mia', 'S|stremio:2'] },
    [['N|nuvio:3', 'J|jellyfin:Mia', 'S|stremio:2'], ['N|nuvio:1'], ['S|stremio', 'N|nuvio:2', 'J|jellyfin']]),
  ['S', 'N'], 'a profile of each is put on the other’s row')

  // Somebody can be found for every row, so no profile is made a person for one.
  assert.deepEqual(await save({ J: ['J|jellyfin:Mia', 'N|nuvio:3', 'S|stremio', 'N|nuvio:1', 'J|jellyfin:Kids'] },
    [['J|jellyfin:Mia', 'N|nuvio:3'], ['S|stremio', 'N|nuvio:1', 'J|jellyfin:Kids']]),
  ['J', 'S'], 'a row is split in two')
  assert.deepEqual(await save({ N: ['J|jellyfin:Mia', 'N|nuvio:2'], S: ['J|jellyfin:Kids', 'S|stremio:2'] },
    [['N|nuvio:2', 'S|stremio'], ['J|jellyfin:Kids', 'J|jellyfin:Mia', 'N|nuvio:3']]),
  ['S', 'N'], 'both rows are changed')

  assert.deepEqual(await save({ S2: ['S2|stremio', 'N|nuvio:3'], N2: ['N2|nuvio:2', 'J|jellyfin:Mia'] },
    [['N2|nuvio:2', 'N|nuvio:1', 'S2|stremio']], { people: ['S2', 'N2'] }),
  ['N2'], 'two people with a row each on one row, nobody merged: the first on it holds it')

  assert.deepEqual(await save({ S2: ['S2|stremio', 'N|nuvio:3'], N: ['N|nuvio:2', 'J|jellyfin:Mia'] }, [['N|nuvio:2', 'S2|stremio']], { people: ['S2'] }),
    ['S2'], 'the one whose own sign-in is on a row comes before the one with only a profile on it')

  // Switched on from two people's own pages, one sign-in is on both rows. The page shows it on the first only.
  assert.deepEqual(await save({ J: ['S|stremio', 'J|jellyfin'], S: ['S|stremio', 'N|nuvio:1'] }, [['J|jellyfin:Mia', 'S|stremio']]), ['J'])
  assert.deepEqual(await save({ J: ['J|jellyfin', 'N|nuvio:1'], N: ['N|nuvio:1', 'S2|stremio'] }, [['N|nuvio:1', 'J|jellyfin:Kids', 'S2|stremio']], { people: ['S2'] }), ['J'])

  // One person with two sign-ins.
  assert.deepEqual(await save({ J: ['J|stremio', 'N|nuvio:1'], N2: ['N2|nuvio:2', 'J|jellyfin:Mia'] }, [['N2|nuvio:2', 'J|jellyfin:Mia', 'J|stremio', 'N|nuvio:1']], { people: ['N2'], oneSignIn: true }),
    ['N2'], 'two rows made into one, as much from each: the one whose sign-in comes first on it')
  assert.deepEqual(await save({ N: ['J|stremio', 'N|nuvio:3', 'J|jellyfin:Kids'], J: ['J|jellyfin', 'N|nuvio:2'] },
    [['J|jellyfin', 'N|nuvio:2', 'J|stremio'], ['N|nuvio:3', 'J|jellyfin:Kids']], { oneSignIn: true }),
  ['J', 'N'], 'the other sign-in is moved from somebody else’s row to theirs')
  assert.deepEqual(await save({ J: ['J|jellyfin', 'J|jellyfin:Mia'], N: ['N2|nuvio:2', 'N|nuvio:1'] },
    [['N|nuvio:1', 'N|nuvio:3', 'J|jellyfin'], ['N2|nuvio:2', 'J|stremio']], { people: ['N2'], oneSignIn: true }),
  ['N', 'J'], 'both rows run on, nobody new takes one over')
  assert.deepEqual(await save({ J: ['J|jellyfin', 'N|nuvio:2'] }, [['J|stremio', 'N|nuvio:3'], ['J|jellyfin', 'N|nuvio:2']], { oneSignIn: true }),
    ['N3', 'J'], 'a new row with the other sign-in doesn’t take them off theirs')
  assert.deepEqual(await save({ J: ['J|stremio', 'J|jellyfin', 'N|nuvio:1'], N: ['N|nuvio:2', 'J|jellyfin:Mia'] },
    [['J|stremio', 'N|nuvio:3'], ['N|nuvio:2', 'J|jellyfin:Mia'], ['N|nuvio:1', 'J|jellyfin']], { oneSignIn: true }),
  ['N3', 'N', 'J'], 'a row nobody changed stays theirs, and the new row gets the new person')
  assert.deepEqual(await save({ J: ['J|stremio', 'J|jellyfin', 'J|jellyfin:Mia', 'N|nuvio:1', 'N|nuvio:3'], N: ['N|nuvio:2', 'J|jellyfin:Kids'] },
    [['J|stremio', 'N|nuvio:1'], ['J|jellyfin', 'N|nuvio:3', 'J|jellyfin:Mia'], ['N|nuvio:2', 'J|jellyfin:Kids']], { oneSignIn: true }),
  ['J', 'N3', 'N2'], 'a row of sign-ins only needs one of them, so the rows of profiles get the new persons')
  assert.deepEqual(await save({ J: ['J|stremio', 'N|nuvio:3'], N2: ['N2|nuvio:2', 'N|nuvio:1', 'J|jellyfin', 'J|jellyfin:Kids'] },
    [['J|jellyfin', 'J|jellyfin:Kids', 'N|nuvio:1'], ['J|stremio', 'N|nuvio:3', 'N2|nuvio:2']], { people: ['N2'], oneSignIn: true }),
  ['J', 'N2'], 'both rows run on when the two who hold them can have one each')

  // Both have a sign-in of their own off their row. It is the same whichever setting is read first.
  const either = async (now, rows, holders, why, oneSignIn = true, people = []) => {
    for (const x of [now, Object.fromEntries(Object.entries(now).reverse())]) {
      assert.deepEqual(await save(x, rows, { oneSignIn, people }), holders, `${why}, ${Object.keys(x)[0]} read first`)
    }
  }
  const j = ['J|stremio', 'N|nuvio:1']
  const n = ['N|nuvio:2', 'J|jellyfin:Mia']
  await either({ N: n, J: [...j, 'J|jellyfin:Kids'] }, [['N|nuvio:1', 'J|stremio', 'J|jellyfin:Kids', 'J|jellyfin:Mia']], ['J'], 'a place is moved to the row with more on it')
  await either({ N: n, J: j }, [[...j, ...n]], ['J'], 'as much from each, the Stremio sign-in first')
  await either({ N: n, J: j }, [[...j].reverse().concat(n)], ['N'], 'as much from each, the Nuvio sign-in first')
  await either({ N: n, J: j }, [['N|nuvio:2', 'J|stremio']], ['J'], 'as much from each, a sign-in comes before a profile')
  await either({ N: n, J: ['J|jellyfin:Kids', 'N|nuvio:3'] }, [['J|jellyfin:Kids', 'N|nuvio:2']], ['J'], 'as much from each, only profiles')
  await either({ N: n, J: ['J|stremio', 'N|nuvio:3'] }, [['N|nuvio:1', 'J|jellyfin']], ['N'], 'nothing from either')
  await either({ N: ['N|nuvio:2', 'N|nuvio:3'], S: ['S|stremio:2', 'N|nuvio:1', 'J|jellyfin'] }, [['S|stremio:2', 'N|nuvio:3'], ['S|stremio', 'N|nuvio:1', 'J|jellyfin']],
    ['N', 'S'], 'somebody who keeps another row leaves this one to the other', false)
  await either({ N: ['N|nuvio:2', 'N|nuvio:3'], S: ['S|stremio:2', 'J|jellyfin:Mia', 'J|jellyfin:Kids'] }, [['N|nuvio:1', 'S|stremio:2', 'J|jellyfin:Mia', 'N|nuvio:2'], ['N|nuvio:3', 'J|jellyfin:Kids']],
    ['S', 'N'], 'whoever has less on a row keeps the other one', false)
  await either({ N: ['N|nuvio:1', 'J|jellyfin:Mia'], S: ['S|stremio', 'S|stremio:2'] }, [['S|stremio', 'S|stremio:2', 'N|nuvio:1', 'J|jellyfin:Mia']],
    ['S'], 'nobody merged: a profile of theirs that is on no row doesn’t put them first', false)
  // One pick on the page: the Stremio sign-in and Mia trade places. Mia's Nuvio person has nothing of theirs elsewhere.
  await either({ N: ['N|nuvio:1', 'J|jellyfin'], N2: ['N2|nuvio:2', 'J|jellyfin:Mia'], J: ['J|stremio', 'N|nuvio:3'] },
    [['N|nuvio:1', 'J|jellyfin'], ['N2|nuvio:2', 'J|stremio'], ['N|nuvio:3', 'J|jellyfin:Mia']], ['N', 'N2', 'J'], 'two profiles trade places: every row stays with its holder', true, ['N2'])
  await either({ N2: ['N2|nuvio:2', 'N|nuvio:3'], N: ['N|nuvio:1', 'J|stremio', 'J|jellyfin:Kids'], J: ['J|jellyfin', 'J|jellyfin:Mia'] },
    [['J|jellyfin', 'J|jellyfin:Mia', 'N2|nuvio:2', 'N|nuvio:1', 'J|stremio', 'J|jellyfin:Kids']], ['N'], 'three rows made into one: not to the one with the least on it', true, ['N2'])
  await either({ J: ['J|stremio', 'J|jellyfin', 'J|jellyfin:Mia', 'N|nuvio:1'], N: ['N|nuvio:2', 'N|nuvio:3'] },
    [['J|jellyfin', 'N|nuvio:3'], ['J|stremio', 'J|jellyfin:Mia', 'N|nuvio:1']], ['N', 'J'], 'someone with a sign-in on two rows keeps the one with more of theirs')
  await either({ S: ['S|stremio', 'N|nuvio:3'], N: ['S|stremio:2', 'N|nuvio:2'], J: ['J|jellyfin', 'J|jellyfin:Mia', 'J|jellyfin:Kids'] },
    [['S|stremio:2', 'N|nuvio:2', 'J|jellyfin'], ['J|jellyfin:Mia', 'J|jellyfin:Kids', 'N|nuvio:1', 'S|stremio']], ['N', 'J'], 'someone whose sign-in went to another one’s row keeps the row with the most of theirs', false)
  // Everybody's sign-in was on their own row and is taken off: nobody is settled first, and it goes to the first one read.
  assert.deepEqual(await save({ N: ['N|nuvio:1', 'N|nuvio:2'], S: ['S|stremio', 'S|stremio:2', 'J|jellyfin:Kids'] }, [['N|nuvio:2', 'S|stremio:2', 'J|jellyfin:Kids']]), ['N'])
  // The server person has a sign-in on the Nuvio person's row, and neither of the others has one on the new row.
  const kids = ['J|jellyfin:Mia', 'J|jellyfin:Kids']
  await either({ S: ['S|stremio', 'S|stremio:2'], N: ['N|nuvio:1', 'N|nuvio:2', 'N|nuvio:3', 'J|jellyfin'], J: kids },
    [['S|stremio:2', 'N|nuvio:2', 'N|nuvio:3', 'J|jellyfin', 'J|jellyfin:Mia']], ['N'], 'a row made from three goes to the one with the most on it', false)
  await either({ S: ['S|stremio', 'S|stremio:2', 'J|jellyfin'], N: ['N|nuvio:1', 'N|nuvio:2', 'N|nuvio:3'], J: kids },
    [['N|nuvio:2', 'N|nuvio:3', 'S|stremio:2', 'J|jellyfin', 'J|jellyfin:Mia']], ['N'], 'a row made from three, as much from two of them: the first on it', false)
  // The Stremio person's setting, switched on from their own page, has no row on the page: everything on it is on the server person's.
  assert.deepEqual(await save({ J: ['S|stremio:2', 'N|nuvio:1', 'J|jellyfin', 'J|jellyfin:Mia'], S: ['S|stremio', 'S|stremio:2', 'J|jellyfin:Mia'], N: ['N|nuvio:2', 'N|nuvio:3'] },
    [['S|stremio:2', 'J|jellyfin:Mia'], ['N|nuvio:2', 'N|nuvio:3']]), ['J', 'N'], 'a row stays with the one the page shows it with')
  assert.deepEqual(await save({ N: ['N|nuvio:1', 'N|nuvio:2', 'N|nuvio:3', 'S|stremio:2', 'J|jellyfin'], S: ['S|stremio', 'N|nuvio:3'], J: ['J|jellyfin:Mia', 'J|jellyfin:Kids'] },
    [['S|stremio', 'N|nuvio:2', 'N|nuvio:3', 'J|jellyfin:Mia']]), ['N'], 'nor does it go to someone the page shows no row for, whose sign-in is put on it')
  assert.deepEqual(await save({ N: ['N|nuvio:2', 'J|jellyfin:Mia', 'J|jellyfin:Kids'] }, [['N|nuvio:3', 'J|jellyfin:Kids'], ['N|nuvio:2', 'J|jellyfin:Mia']]),
    ['N3', 'N'], 'a row split in two stays theirs where more of it is')

  // The page lists the rows in the order the settings are read in, a new one last, so both turn round together.
  const listed = async (now, rows, holders, why, oneSignIn = false) => {
    const turned = (l) => [...l.slice(0, Object.keys(now).length).reverse(), ...l.slice(Object.keys(now).length)]
    assert.deepEqual(await save(now, rows, { oneSignIn }), holders, why)
    assert.deepEqual(await save(Object.fromEntries(turned(Object.entries(now))), turned(rows), { oneSignIn }), turned(holders), `${why}, listed the other way round`)
  }
  const mia = ['N|nuvio:2', 'J|jellyfin:Mia']
  const kid = ['N|nuvio:3', 'J|jellyfin:Kids']
  const traded = [['N|nuvio:3', 'J|jellyfin:Mia'], ['N|nuvio:2', 'J|jellyfin:Kids']]
  await listed({ J: kid, N: mia }, traded, ['J', 'N'], 'one pick, two profiles trade places: nobody changes rows')
  await listed({ J: kid, N: mia, S: alex }, [...traded, alex], ['J', 'N', 'S'], 'two profiles trade places, and neither row would be theirs anyway: the one with the first of their places')
  await listed({ J: [...mia, ...kid], N: ['S|stremio', 'N|nuvio:1'] }, [[...mia, 'N|nuvio:1'], ['S|stremio', ...kid]],
    ['N', 'J'], 'a row split in two, as much on each: the one that would be theirs anyway')
  await listed({ N: ['N|nuvio:1', 'J|jellyfin', 'J|jellyfin:Mia'], J: ['J|stremio', ...kid] }, [['N|nuvio:3', 'J|jellyfin', 'J|jellyfin:Mia'], ['N|nuvio:1', 'J|jellyfin:Kids'], ['J|stremio', 'N|nuvio:2']],
    ['J', 'N', 'N2'], 'whoever has more on a row keeps another one: it goes to the other one with some on it, not to somebody new', true)
  await listed({ J: ['N|nuvio:1', 'J|jellyfin', 'J|jellyfin:Kids'], N: mia }, [['N|nuvio:1', 'J|jellyfin:Kids'], [...mia, 'J|jellyfin'], ['J|stremio', 'N|nuvio:3']],
    ['J', 'N', 'N3'], 'nobody leaves the row with most of theirs for a new one that only has another sign-in of theirs', true)
})

test('two rows made into one after two merges: it stays with the one who has more on it, and what only receives there still does', async () => {
  for (const readFirst of ['N', 'S']) {
    fresh()
    const w = house({ kidsPin: false })
    const users = w.prisma.user.rows
    users.push({ ...users[1], id: 'N2', username: 'Mia', nuvioProfileId: 2 })
    w.prisma.watchSyncSetting.rows.push(
      placed('N2', [{ side: 'nuvio:2', mode: 'both' }, { side: 'S|jellyfin:Mia', mode: 'both', label: 'Mia' }]),
      placed('S', [{ side: 'stremio', mode: 'both' }, { side: 'jellyfin', mode: 'off' }, { side: 'S|stremio:2', mode: 'both', label: 'Kids' }, { side: 'N|nuvio:1', mode: 'receive', label: 'Alex' }]))
    for (const s of w.prisma.watchSyncSetting.rows) s.lastPassAt = new Date(T + 100000)
    if (readFirst === 'S') w.prisma.watchSyncSetting.rows.reverse()
    // The server person merged into Alex's Stremio, and Mia's Nuvio person back into the main one.
    const server = users.splice(users.findIndex((u) => u.id === 'J'), 1)[0]
    w.prisma.userProviderCredential.rows.push({ ...server, id: 'c1', userId: 'S' })
    for (const p of w.prisma.jellyfinProfile.rows) p.ownerUserId = 'S'
    await kis.rehome(w.prisma, ACC, 'N2', 'N')
    users.splice(users.findIndex((u) => u.id === 'N2'), 1)
    const page = await inStep.state(w.prisma, w.deps, ACC)
    assert.deepEqual(page.rows.map((r) => r.id), readFirst === 'N' ? ['N', 'S'] : ['S', 'N'])
    await inStep.saveRows(w.prisma, w.deps, ACC, [page.rows.flatMap((r) => r.places)], T + 180000)
    assert.deepEqual([w.made, rowsOn(w)], [[], [['S', T, T + 100000, ['N|nuvio:1 receive', 'N|nuvio:2 both', 'S|stremio:2 both', 'jellyfin:Mia both', 'stremio both']]]], `${readFirst} read first`)
    w.nuvioData[1].watched.push({ content_id: 'tt7', content_type: 'movie', title: 'Film', watched_at: T + 200000 })
    await kis.runAll(w.prisma, () => w.deps, T + 340000)
    assert.deepEqual(w.libraries.stremio, [], 'a film on the one that only receives goes nowhere')
  }
})

test('switched on from two people’s own pages: the one still on a changed row keeps it, and what was just watched arrives', async () => {
  fresh()
  const w = house()
  w.prisma.user.rows.push({ ...w.prisma.user.rows[1], id: 'N3', username: 'Kids', nuvioProfileId: 3 })
  const both = (sides) => sides.map((side) => ({ side, mode: 'both' }))
  await kis.save(w.prisma, w.deps, ACC, 'N', { enabled: true, now: T, members: both(['nuvio:1', 'N3|nuvio:3', 'S|stremio:2', 'J|jellyfin']) })
  await kis.save(w.prisma, w.deps, ACC, 'J', { enabled: true, now: T, members: both(['jellyfin', 'S|stremio:2']) })
  for (const s of w.prisma.watchSyncSetting.rows) s.lastPassAt = new Date(T + 100000)
  w.nuvioData[3].watched.push({ content_id: 'tt7', content_type: 'movie', title: 'Film', watched_at: T + 150000 })
  // The page shows one row, the Nuvio person's. Their own place is taken off it; the server person has it on too.
  const page = await inStep.state(w.prisma, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['N', ['S|stremio:2', 'N|nuvio:1', 'N3|nuvio:3', 'J|jellyfin']]])
  await inStep.saveRows(w.prisma, w.deps, ACC, [page.rows[0].places.filter((k) => k !== 'N|nuvio:1')], T + 180000)
  assert.deepEqual([w.made, rowsOn(w)], [[], [['J', T, T + 100000, ['N3|nuvio:3 both', 'S|stremio:2 both', 'jellyfin both']]]])
  await kis.runAll(w.prisma, () => w.deps, T + 340000)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt7'), 'the film is on the Kids profile')
})

test('a profile’s person merged back: a setting the main person already had is kept as it was', async () => {
  const { w, db, mergeBack, modes } = await miaOnHerOwn()
  await inStep.saveRows(db, w.deps, ACC, [['M|jellyfin', 'N|nuvio:2'], ['S|stremio', 'J|jellyfin']], T)
  // Alex's own row is held by Alex's Stremio person; Alex's server sign-in gets a setting of its own.
  w.prisma.watchSyncSetting.rows.push({ userId: 'J', accountId: ACC, enabled: true, members: JSON.stringify([{ side: 'jellyfin', mode: 'receive' }, { side: 'N|nuvio:1', mode: 'both', label: 'Alex' }]), enabledAt: new Date(T), lastPassAt: null })
  const before = { J: modes('J'), S: modes('S') }
  await mergeBack()
  assert.deepEqual(modes('J'), ['jellyfin receive', 'N|nuvio:1 both', 'jellyfin:Mia both', 'N|nuvio:2 both'], 'Alex’s own places as Alex set them, with Mia’s row added')
  assert.deepEqual(modes('J').slice(0, 2), before.J)
  assert.deepEqual(modes('S'), before.S, 'and somebody else’s row is as it was')
})

test('a setting that moves to someone with nothing on leaves their own sign-ins out', async () => {
  const set = (userId, enabled, members) => ({ userId, accountId: ACC, enabled, members: JSON.stringify(members), enabledAt: new Date(T), lastPassAt: null })
  const jf = (id, more = {}) => ({ id, accountId: ACC, providerType: 'jellyfin', jellyfinServerKind: 'aiostreams', ...more })
  const asMia = (side) => (side === 'jellyfin' ? 'jellyfin:Mia' : side)
  const run = async ({ users, creds = [], settings, from, to, mapSide }) => {
    const tx = { user: table(users), userProviderCredential: table(creds), watchSyncSetting: table(settings), watchSyncMove: table() }
    await kis.rehome(tx, ACC, from, to, mapSide)
    return Object.fromEntries(tx.watchSyncSetting.rows.map((s) => [s.userId, JSON.parse(s.members).map((m) => `${m.side} ${m.mode}`)]))
  }
  const mine = [{ side: 'jellyfin', mode: 'both' }, { side: 'A|nuvio:1', mode: 'both', label: 'Ana' }]
  const people = [jf('J'), jf('M')]

  // A household profile's person merged back into the account's person, who also holds a Stremio sign-in.
  assert.deepEqual(await run({ users: people, creds: [{ id: 'c1', userId: 'J', providerType: 'stremio' }], settings: [set('M', true, mine)], from: 'M', to: 'J', mapSide: asMia }),
    { J: ['jellyfin:Mia both', 'A|nuvio:1 both', 'jellyfin off', 'stremio off'] })
  // The one who stays had a setting, switched off: the same.
  assert.deepEqual(await run({ users: people, settings: [set('J', false, [{ side: 'jellyfin', mode: 'both' }, { side: 'B|stremio', mode: 'both' }]), set('M', true, mine)], from: 'M', to: 'J', mapSide: asMia }),
    { J: ['jellyfin:Mia both', 'A|nuvio:1 both', 'jellyfin off'] })
  // The setting that moves names their place itself: as it says.
  assert.deepEqual(await run({ users: people, settings: [set('M', true, [...mine, { side: 'J|jellyfin', mode: 'receive' }])], from: 'M', to: 'J', mapSide: asMia }),
    { J: ['jellyfin:Mia both', 'A|nuvio:1 both', 'jellyfin receive'] })
  // The one who stays has theirs on: nothing of theirs changes, whatever it says or leaves unsaid.
  assert.deepEqual(await run({ users: people, settings: [set('J', true, [{ side: 'B|stremio', mode: 'both' }]), set('M', true, mine)], from: 'M', to: 'J', mapSide: asMia }),
    { J: ['B|stremio both', 'jellyfin:Mia both', 'A|nuvio:1 both'] })
  // The one who leaves had theirs off: nothing moves, and nothing is added.
  assert.deepEqual(await run({ users: people, settings: [set('M', false, mine)], from: 'M', to: 'J', mapSide: asMia }), {})
  // Two people merged (userMerge), the one who leaves bringing a Stremio sign-in in place of one SlickSync made for the
  // one who stays: Stremio came with the setting, and stays on it as before.
  assert.deepEqual(await run({ users: [jf('J'), { id: 'D', accountId: ACC, providerType: 'stremio' }], creds: [{ id: 'c1', userId: 'J', providerType: 'stremio', origin: 'household' }, { id: 'c2', userId: 'D', providerType: 'nuvio' }], settings: [set('D', true, [{ side: 'A|nuvio:1', mode: 'both' }])], from: 'D', to: 'J' }),
    { J: ['A|nuvio:1 both', 'jellyfin off'] })
  // Somebody else's row that named the one who leaves only follows them.
  assert.deepEqual(await run({ users: people, settings: [set('K', true, [{ side: 'stremio', mode: 'both' }, { side: 'M|jellyfin', mode: 'both' }])], from: 'M', to: 'J', mapSide: asMia }),
    { K: ['stremio both', 'J|jellyfin:Mia both'] })

  // A Nuvio profile's person merged into the main profile's person (nuvioProfiles.mergeProfilePerson).
  const nuvio = (id, index) => ({ id, accountId: ACC, providerType: 'nuvio', nuvioUserId: 'na', nuvioProfileId: index })
  assert.deepEqual(await run({ users: [nuvio('N', 1), nuvio('N2', 2)], settings: [set('N2', true, [{ side: 'nuvio:2', mode: 'both' }, { side: 'M|jellyfin', mode: 'both' }])], from: 'N2', to: 'N', mapSide: (side) => (side === 'stremio' ? 'stremio:2' : side) }),
    { N: ['nuvio:2 both', 'M|jellyfin both', 'nuvio:1 off'] })
  // The one who stays is on a profile of their own too: that one is theirs.
  assert.deepEqual(await run({ users: [nuvio('N2', 2), nuvio('N3', 3)], settings: [set('N3', true, [{ side: 'nuvio:3', mode: 'both' }, { side: 'M|jellyfin', mode: 'both' }])], from: 'N3', to: 'N2' }),
    { N2: ['nuvio:3 both', 'M|jellyfin both', 'nuvio:2 off'] })
  // And a Stremio profile's.
  const stremio = (id, more = {}) => ({ id, accountId: ACC, providerType: 'stremio', stremioAccountId: 'sa', ...more })
  assert.deepEqual(await run({ users: [stremio('S'), stremio('S2', { stremioProfileId: 'sb', nuvioProfileId: 2 })], settings: [set('S2', true, [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:3', mode: 'both' }])], from: 'S2', to: 'S', mapSide: (side) => (side === 'stremio' ? 'stremio:2' : side) }),
    { S: ['S|stremio:2 both', 'N|nuvio:3 both', 'stremio off'] })
})

test('another Stremio profile of someone’s own stays on their row, named in full, whoever is merged', async () => {
  const set = (userId, enabled, members) => ({ userId, accountId: ACC, enabled, members: JSON.stringify(members), enabledAt: new Date(T), lastPassAt: null })
  const stremio = (id, more = {}) => ({ id, accountId: ACC, providerType: 'stremio', stremioAccountId: 'sa', ...more })
  const jf = (id) => ({ id, accountId: ACC, providerType: 'jellyfin', jellyfinServerKind: 'aiostreams' })
  const asKids = (side) => (side === 'stremio' ? 'stremio:2' : side)
  const run = async ({ users, settings, from, to, mapSide }) => {
    const tx = { user: table(users), userProviderCredential: table(), watchSyncSetting: table(settings), watchSyncMove: table() }
    await kis.rehome(tx, ACC, from, to, mapSide)
    return Object.fromEntries(tx.watchSyncSetting.rows.map((s) => [s.userId, JSON.parse(s.members).map((m) => `${m.side} ${m.mode}${m.label ? ` (${m.label})` : ''}`)]))
  }
  // Alex's row: Alex's own profile, the Kids profile on the same Stremio account, and Kids on Nuvio.
  const own = [{ side: 'stremio', mode: 'both' }, { side: 'S|stremio:2', mode: 'both', label: 'Kids' }, { side: 'N|nuvio:3', mode: 'both', label: 'Kids' }]
  const same = ['stremio both', 'S|stremio:2 both (Kids)', 'N|nuvio:3 both (Kids)']
  // Two other people are merged: the row is as it was.
  assert.deepEqual(await run({ users: [stremio('S'), jf('J'), jf('M')], settings: [set('S', true, own)], from: 'M', to: 'J' }), { S: same })
  // Somebody is merged into Alex: the same.
  assert.deepEqual(await run({ users: [stremio('S'), jf('M')], settings: [set('S', true, own)], from: 'M', to: 'S' }), { S: same })
  // Alex is merged into somebody: the profile is that person's now, still in full.
  assert.deepEqual(await run({ users: [stremio('S'), jf('J')], settings: [set('S', true, own)], from: 'S', to: 'J' }),
    { J: ['stremio both', 'J|stremio:2 both (Kids)', 'N|nuvio:3 both (Kids)', 'jellyfin off'] })

  // The Kids profile had a person of its own and is merged back into Alex (nuvioProfiles.mergeProfilePerson).
  const kids = stremio('S2', { stremioProfileId: 'sb', nuvioProfileId: 2 })
  // Alex's own row named that person's sign-in: it names the profile now.
  assert.deepEqual(await run({ users: [stremio('S'), kids], settings: [set('S', true, [{ side: 'stremio', mode: 'both' }, { side: 'S2|stremio', mode: 'both', label: 'Kids' }])], from: 'S2', to: 'S', mapSide: asKids }),
    { S: ['stremio both', 'S|stremio:2 both (Kids)'] })
  // And so does somebody else's row.
  assert.deepEqual(await run({ users: [stremio('S'), kids, jf('K')], settings: [set('K', true, [{ side: 'jellyfin', mode: 'both' }, { side: 'S2|stremio', mode: 'both', label: 'Kids' }])], from: 'S2', to: 'S', mapSide: asKids }),
    { K: ['jellyfin both', 'S|stremio:2 both (Kids)'] })
})

test('a Stremio profile’s person merged back: the profile is still kept in step, and the main one stays out', async () => {
  fresh()
  const w = house()
  // Kids on Stremio is a person of their own (S2), kept in step with Kids on Nuvio.
  w.prisma.user.rows.push({ ...w.prisma.user.rows[0], id: 'S2', username: 'Kids', nuvioProfileId: 2, stremioProfileId: 'sb', stremioAuthKey: 'k-kids' })
  await inStep.saveRows(w.prisma, w.deps, ACC, [['S2|stremio', 'N|nuvio:3']], T)
  assert.deepEqual(JSON.parse(settingOf(w, 'S2').members).map((m) => `${m.side} ${m.mode}`).slice(0, 2), ['stremio both', 'N|nuvio:3 both'])

  // Merged back into Alex, as nuvioProfiles.mergeProfilePerson does it.
  await kis.rehome(w.prisma, ACC, 'S2', 'S', (side) => (side === 'stremio' ? 'stremio:2' : side))
  w.prisma.user.rows.splice(w.prisma.user.rows.findIndex((u) => u.id === 'S2'), 1)
  assert.equal(settingOf(w, 'S2'), undefined)
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members).map((m) => `${m.side} ${m.mode}`).filter((m) => !m.endsWith(' off')), ['S|stremio:2 both', 'N|nuvio:3 both'])

  // The card on Alex's page lists the profile by its name, and the page shows the same row.
  fresh()
  const card = await kis.describe(w.prisma, w.deps, ACC, 'S')
  assert.deepEqual(card.places.map((p) => [p.side, p.mode, p.profile]), [['stremio', 'off', null], ['S|stremio:2', 'both', 'Kids'], ['N|nuvio:3', 'both', 'Kids']])
  const page = await inStep.state(w.prisma, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['S', ['S|stremio:2', 'N|nuvio:3']]])

  // The next pass: a film finished on Nuvio's Kids profile lands on Stremio's, never on Alex's own.
  w.nuvioData[3].watched.push({ content_id: 'tt5', content_type: 'movie', title: 'Cartoon', watched_at: T + 60000 })
  await kis.runAll(w.prisma, () => w.deps, T + 120000)
  assert.equal(settingOf(w, 'S').lastError, null)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt5'), 'on the Kids profile')
  assert.deepEqual(w.libraries.stremio, [], 'never on the main one')
  assert.deepEqual(w.prisma.watchSyncMove.rows.map((m) => [m.userId, m.title, m.toLabels]), [['S', 'Cartoon', '["Stremio · Kids"]']])

  // Saved from the page as it stands: the row is still Alex's, and the Kids profile is not made a person again.
  fresh()
  const saved = await inStep.saveRows(w.prisma, w.deps, ACC, page.rows.map((r) => r.places), T + 180000)
  assert.deepEqual(w.made, [])
  assert.deepEqual(saved.rows.map((r) => [r.id, r.places]), [['S', ['S|stremio:2', 'N|nuvio:3']]])
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members).map((m) => `${m.side} ${m.mode}`).filter((m) => !m.includes('|jellyfin')), ['stremio off', 'S|stremio:2 both', 'N|nuvio:3 both'])
})

test('a merge elsewhere in the household: a second Stremio profile is still kept in step', async () => {
  const { w, db, mergeBack, modes } = await miaOnHerOwn()
  // Alex's row holds Alex's own Stremio profile, the Kids profile beside it and Kids on Nuvio.
  await inStep.saveRows(db, w.deps, ACC, [['S|stremio', 'S|stremio:2', 'N|nuvio:3']], T)
  const stored = settingOf(w, 'S').members
  assert.deepEqual(modes('S').slice(0, 3), ['stremio both', 'S|stremio:2 both', 'N|nuvio:3 both'])

  // Mia, on another app altogether, is merged back into her household.
  await mergeBack()
  assert.equal(settingOf(w, 'S').members, stored, 'Alex’s row is stored as it was')
  fresh()
  const card = await kis.describe(db, w.deps, ACC, 'S')
  assert.deepEqual(card.places.map((p) => `${p.side} ${p.mode}`), ['stremio both', 'S|stremio:2 both', 'N|nuvio:3 both'], 'the card still lists the Kids profile')
  const page = await inStep.state(db, w.deps, ACC)
  assert.deepEqual(page.rows.map((r) => [r.id, r.places]), [['S', ['S|stremio', 'S|stremio:2', 'N|nuvio:3']]], 'and so does the page')

  // The next pass still reaches it: a film finished on Nuvio's Kids profile lands on Stremio's.
  w.nuvioData[3].watched.push({ content_id: 'tt5', content_type: 'movie', title: 'Cartoon', watched_at: T + 60000 })
  await kis.runPerson(db, w.deps, settingOf(w, 'S'), T + 120000)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt5'), 'on the Kids profile')
})

test('a second Stremio profile an earlier merge dropped from a row is kept in step again', async () => {
  fresh()
  const w = house()
  // As a merge used to leave it: the Kids profile named short, which nothing listed.
  const short = [{ side: 'stremio:2', mode: 'both' }, { side: 'N|nuvio:3', mode: 'both', label: 'Kids' }, { side: 'stremio', mode: 'off' }]
  w.prisma.watchSyncSetting.rows.push({ userId: 'S', accountId: ACC, enabled: true, members: JSON.stringify(short), enabledAt: new Date(T), lastPassAt: null, lastError: null, missed: null })
  const card = await kis.describe(w.prisma, w.deps, ACC, 'S')
  assert.deepEqual(card.places.map((p) => [p.side, p.mode, p.profile]), [['stremio', 'off', null], ['S|stremio:2', 'both', 'Kids'], ['N|nuvio:3', 'both', 'Kids']])

  // A pass reaches it again. An episode Stremio's list does not have is said for that profile, and kept.
  w.deps.fetch = async () => ({ ok: true, json: async () => ({ meta: { videos: [{ id: 'tt7:1:1', season: 1, episode: 1 }] } }) })
  w.nuvioData[3].watched.push({ content_id: 'tt5', content_type: 'movie', title: 'Cartoon', watched_at: T + 60000 })
  w.nuvioData[3].watched.push({ content_id: 'tt7', content_type: 'series', title: 'T-Rex', season: 1, episode: 2, watched_at: T + 60000 })
  await kis.runAll(w.prisma, () => w.deps, T + 120000)
  assert.equal(settingOf(w, 'S').lastError, null)
  assert.ok(w.libraries['stremio:Kids'].some((i) => i._id === 'tt5'), 'on the Kids profile')
  assert.deepEqual(w.libraries.stremio, [], 'never on the main one')
  assert.deepEqual(kis.readMissed(settingOf(w, 'S').missed).map((e) => [e.title, e.to.map((t) => t.label)]), [['T-Rex', ['Stremio · Kids']]])

  // Saved from their card: the profile stays, stored in full.
  await kis.save(w.prisma, w.deps, ACC, 'S', { members: card.places.map((p) => ({ side: p.side, mode: p.mode })) })
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members).map((m) => `${m.side} ${m.mode}`), ['stremio off', 'S|stremio:2 both', 'N|nuvio:3 both'])
  // And the page shows that one row, as it did all along.
  fresh()
  assert.deepEqual((await inStep.state(w.prisma, w.deps, ACC)).rows.map((r) => [r.id, r.places]), [['S', ['S|stremio:2', 'N|nuvio:3']]])

  // One that was left out on the page, and named short since: saving the card keeps it left out.
  settingOf(w, 'S').members = JSON.stringify([{ side: 'stremio', mode: 'both' }, { side: 'stremio:2', mode: 'off', label: 'Kids' }, { side: 'N|nuvio:1', mode: 'both', label: 'Alex' }])
  await kis.save(w.prisma, w.deps, ACC, 'S', { members: [{ side: 'stremio', mode: 'both' }, { side: 'N|nuvio:1', mode: 'receive' }] })
  assert.deepEqual(JSON.parse(settingOf(w, 'S').members).map((m) => `${m.side} ${m.mode}`), ['stremio both', 'N|nuvio:1 receive', 'S|stremio:2 off'])

  // A profile that has no name goes by its number, as on the page.
  settingOf(w, 'S').members = JSON.stringify(short)
  w.prisma.stremioProfile.rows[1].name = null
  assert.equal((await kis.describe(w.prisma, w.deps, ACC, 'S')).places.find((p) => p.side === 'S|stremio:2').profile, 'Profile 2')
})

test('a new name that has to wait makes the one behind it wait too', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  // An earlier row still holds Tot: Baby cannot become Tot yet, so Kid cannot become Baby either.
  const row = (id, name) => ({ id, accountId: ACC, ownerUserId: 'J', jellyfinUserId: id, name, loginName: name, token: 't', ownUserId: null })
  const db = {
    jellyfinProfile: table([row('stale', 'Tot'), row('kid', 'Kid'), row('baby', 'Baby')]),
    watchSyncSetting: table([placed('ana', [{ side: 'J|jellyfin:Kid', mode: 'both' }]), placed('bob', [{ side: 'J|jellyfin:Baby', mode: 'both' }])]),
  }
  db.jellyfinProfile.findUnique = ({ where }) => db.jellyfinProfile.findFirst({ where: where.ownerUserId_jellyfinUserId })
  db.$transaction = (fn) => fn(db)
  await profiles.saveHousehold(db, (t) => t, { id: 'J', accountId: ACC }, [{ jellyfinUserId: 'kid', name: 'Baby' }, { jellyfinUserId: 'baby', name: 'Tot' }])
  assert.deepEqual([db.jellyfinProfile.rows.map((r) => r.name), placesOf(db.watchSyncSetting)], [['Tot', 'Kid', 'Baby'], [['J|jellyfin:Kid both'], ['J|jellyfin:Baby both']]])
})

test('the page and the card say the same of a profile that isn’t signed in', async () => {
  const both = async (userId, members, label, prep = () => {}) => {
    fresh()
    const w = house()
    prep(w)
    w.prisma.watchSyncSetting.rows.push({ ...placed(userId, members), missed: JSON.stringify([{ key: 'tt1', ep: '', title: 'Film', what: 'Watched', at: T + 60000, to: [{ label, why: 'missing' }] }]) })
    const row = (await inStep.state(w.prisma, w.deps, ACC)).rows.find((r) => r.id === userId)
    const card = await kis.describe(w.prisma, w.deps, ACC, userId)
    return [row?.last?.missed || null, card.moves[0]?.missed || null]
  }
  // Somebody else's profile waiting for its PIN is still a place of the row: the line shows.
  assert.deepEqual(await both('S', [{ side: 'stremio', mode: 'both' }, { side: 'J|jellyfin:Kids', mode: 'both' }], 'Stremio'), [['Stremio'], ['Stremio']])
  // Their own second Stremio profile waiting for its sign-in is still a place of the row too.
  assert.deepEqual(await both('S', [{ side: 'stremio', mode: 'both' }, { side: 'S|stremio:2', mode: 'both' }], 'Stremio', (w) => { w.prisma.stremioProfile.rows[1].authKey = null }), [['Stremio'], ['Stremio']])
  // Their own such profile is no place meanwhile: with it as the only sender, nothing moves and nothing is said.
  assert.deepEqual(await both('J', [{ side: 'jellyfin', mode: 'receive' }, { side: 'jellyfin:Kids', mode: 'both' }, { side: 'S|stremio', mode: 'receive' }], 'Stremio · alex'), [null, null])
})

test('a list of profiles still being read when one became a person is not kept', async () => {
  const profiles = require('../server/utils/jellyfinProfiles')
  fresh()
  const w = house()
  const db = new Proxy(w.prisma, { get: (t, n) => (n === '$transaction' ? (fn) => fn(db) : t[n] || (t[n] = table())) })
  await inStep.saveRows(db, w.deps, ACC, [['S|stremio', 'J|jellyfin:Mia'], ['N|nuvio:1', 'N|nuvio:2']], T)
  // The page starts loading and Nuvio is slow to answer; meanwhile Mia signs in on her own.
  fresh()
  const nuvio = w.deps.createProvider({ providerType: 'nuvio' })
  const answer = nuvio.getProfiles
  let asked, open
  const waiting = new Promise((r) => { asked = r })
  const slow = new Promise((r) => { open = r })
  nuvio.getProfiles = async () => { asked(); await slow; return answer() }
  const loading = inStep.state(db, w.deps, ACC)
  await Promise.race([waiting, loading])
  w.prisma.user.rows.push({ id: 'M', accountId: ACC, username: 'Mia', email: 'mia@example.com', providerType: 'jellyfin', jellyfinToken: 't2', jellyfinServerKind: 'aiostreams', jellyfinUserId: 'ju2', jellyfinUserName: 'Mia' })
  await profiles.claimForPerson(db, { id: 'M', accountId: ACC }, ['J'], 'ju2')
  nuvio.getProfiles = answer
  open()
  await loading
  // Opened again, the page shows the row with its place as it is now, and saving the other row leaves it on.
  const rows = (await inStep.state(db, w.deps, ACC)).rows.map((r) => r.places)
  assert.deepEqual(rows, [['S|stremio', 'M|jellyfin'], ['N|nuvio:1', 'N|nuvio:2']])
  await inStep.saveRows(db, w.deps, ACC, rows, T + 1000)
  assert.equal(settingOf(w, 'S').enabled, true)
})

test('a list asked for afresh while something changed elsewhere does not leave the older one in use', async () => {
  fresh()
  const w = house()
  // The page was open, so its list is kept. A profile is then added on Nuvio and the page asks afresh;
  // while Nuvio answers, a place changes on another account.
  assert.equal((await inStep.placesFor(w.prisma, w.deps, ACC)).places.some((p) => p.key === 'N|nuvio:9'), false)
  const nuvio = w.deps.createProvider({ providerType: 'nuvio' })
  const answer = nuvio.getProfiles
  const now = async () => [...(await answer()), { profile_index: 9, name: 'New' }]
  let asked, open
  const waiting = new Promise((r) => { asked = r })
  const slow = new Promise((r) => { open = r })
  nuvio.getProfiles = async () => { asked(); await slow; return now() }
  const loading = inStep.placesFor(w.prisma, w.deps, ACC, { fresh: true })
  await Promise.race([waiting, loading])
  inStep.forget('another-account')
  nuvio.getProfiles = now
  open()
  assert.equal((await loading).places.some((p) => p.key === 'N|nuvio:9'), true)
  // The next look is the new list as well, not the one from before.
  assert.equal((await inStep.placesFor(w.prisma, w.deps, ACC)).places.some((p) => p.key === 'N|nuvio:9'), true)
})

test('two lists being read at once: the one asked for last is kept, whichever answer comes first', async () => {
  fresh()
  const w = house()
  const db = new Proxy(w.prisma, { get: (t, n) => (n === '$transaction' ? (fn) => fn(db) : t[n] || (t[n] = table())) })
  const has = (list) => list.places.some((p) => p.key === 'N|nuvio:9')
  const nuvio = w.deps.createProvider({ providerType: 'nuvio' })
  const answer = nuvio.getProfiles
  // The page asks afresh, and Nuvio takes its time over the list as it is now.
  let asked, open
  const waiting = new Promise((r) => { asked = r })
  const slow = new Promise((r) => { open = r })
  nuvio.getProfiles = async () => { const before = await answer(); asked(); await slow; return before }
  const first = inStep.placesFor(w.prisma, w.deps, ACC, { fresh: true })
  await Promise.race([waiting, first])
  // A profile is added on Nuvio and the page asks afresh again: this time the answer comes at once.
  nuvio.getProfiles = async () => [...(await answer()), { profile_index: 9, name: 'New' }]
  assert.equal(has(await inStep.placesFor(w.prisma, w.deps, ACC, { fresh: true })), true)
  // Only now does the first answer arrive. Whoever asked gets it, and it is not kept over the newer one.
  open()
  assert.equal(has(await first), false)
  assert.equal(has(await inStep.placesFor(w.prisma, w.deps, ACC)), true)
  // So a row with the new profile can be saved.
  assert.deepEqual((await inStep.saveRows(db, w.deps, ACC, [['N|nuvio:1', 'N|nuvio:9']], T)).rows.map((r) => r.places), [['N|nuvio:1', 'N|nuvio:9']])
  // Asked for in the usual order, the later list replaces the earlier one as before.
  nuvio.getProfiles = answer
  assert.equal(has(await inStep.placesFor(w.prisma, w.deps, ACC, { fresh: true })), false)
  assert.equal(has(await inStep.placesFor(w.prisma, w.deps, ACC)), false)
})
