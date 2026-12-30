// A household profile made its own person, whose person then moved to another
// app and was merged with someone: the profile goes along with the merge and
// comes back with Undo merge. Left on the one who stayed, Merge back deleted
// that person, with their sign-in and everything they had watched.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const userMerge = require('../server/utils/userMerge')
const jellyfinProfiles = require('../server/utils/jellyfinProfiles')

// Merge records are read from the running app's own data folder.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'slick-undoprofiles-')))
const dataDir = path.join(process.cwd(), 'data')
let lastMerge = 0

let seq = 0
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return v.some((w) => matches(row, w))
  if (k === 'AND') return v.every((w) => matches(row, w))
  if (k === 'NOT') return !matches(row, v)
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('in' in v) return v.in.includes(row[k])
    if ('not' in v) return (row[k] ?? null) !== v.not
    if ('contains' in v) return String(row[k] || '').includes(v.contains)
  }
  return (row[k] ?? null) === (v ?? null)
})
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row })
function table(rows = []) {
  const uniq = (where) => { const v = Object.values(where)[0]; return where.id ? { id: where.id } : v && typeof v === 'object' ? v : where }
  const one = (where) => { const r = rows.find((x) => matches(x, uniq(where))); if (!r) throw new Error('not found'); return r }
  return {
    rows,
    findMany: async ({ where, select, orderBy } = {}) => {
      const out = rows.filter((r) => matches(r, where))
      if (orderBy?.createdAt) out.sort((a, b) => (orderBy.createdAt === 'desc' ? -1 : 1) * (a.createdAt - b.createdAt))
      return out.map((r) => pick(r, select))
    },
    findFirst: async (q = {}) => (await table(rows).findMany(q))[0] || null,
    findUnique: async ({ where, select }) => { const r = rows.find((x) => matches(x, uniq(where))); return r ? pick(r, select) : null },
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }) => { const r = { id: `r${++seq}`, createdAt: new Date(Date.now() + seq), ...data }; rows.push(r); return r },
    update: async ({ where, data }) => Object.assign(one(where), data),
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length } },
    delete: async ({ where }) => rows.splice(rows.indexOf(one(where)), 1)[0],
    deleteMany: async ({ where }) => { const keep = rows.filter((r) => !matches(r, where)); const n = rows.length - keep.length; rows.splice(0, rows.length, ...keep); return { count: n } },
  }
}

const day = (d) => new Date(Date.UTC(2026, 10, d))
const APP = {
  stremio: { providerType: 'stremio', stremioAuthKey: 'enc:s' },
  nuvio: { providerType: 'nuvio', nuvioRefreshToken: 'enc:n', nuvioUserId: 'nuv' },
  jellyfin: { providerType: 'jellyfin', jellyfinServerKind: 'jellyfin', jellyfinServerUrl: 'http://other.test', jellyfinUserId: 'jf-sam', jellyfinUserName: 'Sam', jellyfinToken: 'enc:j' },
}
// What a server sign-in leaves on a person who then connects another app.
const onceServerUser = (id) => ({ jellyfinServerKind: 'aiostreams', jellyfinServerUrl: 'http://home.test/jellyfin', jellyfinUserId: id, jellyfinUserName: id, jellyfinToken: 'enc:old' })
// Someone on an app of their own none of the others has, never signed in to a server.
const neverServerUser = (row) => Object.assign(row, { providerType: 'other' }, Object.fromEntries(Object.keys(onceServerUser('')).map((k) => [k, null])))

/** Main's household with the profiles Kid and Teen, each separated into someone who now uses `kid` / `teen`. */
function household({ kind = 'aiostreams', kid = 'nuvio', teen = 'stremio', sam = 'stremio', third = 'jellyfin' } = {}) {
  const prisma = {}
  for (const t of ['user', 'userProviderCredential', 'jellyfinProfile', 'watchActivity', 'movieWatchHistory', 'episodeWatchHistory', 'watchSnapshot', 'watchSession', 'watchedMark', 'dismissedContinueWatching', 'group', 'watchSyncSetting', 'watchSyncMove', 'trashItem']) prisma[t] = table()
  prisma.$transaction = async (fn) => fn(prisma)
  const person = (id, data) => {
    prisma.user.rows.push({ id, username: id, accountId: 'default', createdAt: day(1), ...data })
    for (const title of ['shared', id]) prisma.movieWatchHistory.rows.push({ id: `m-${title}-${id}`, accountId: 'default', userId: id, itemId: `tt-${title}`, profileLabel: null, profileKey: null, watchedAt: day(2 + prisma.user.rows.length) })
  }
  const profile = (id, name, jellyfinUserId, ownUserId, made = 1) => prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId: 'main', jellyfinUserId, name, token: `enc:${id}`, needsPin: false, skip: false, ownUserId, createdAt: day(made) })
  person('main', { ...onceServerUser('AA-0'), providerType: 'jellyfin', jellyfinServerKind: kind })
  person('sam', APP[sam])
  person('third', APP[third])
  person('kid', { ...onceServerUser('BB-1'), ...APP[kid] })
  person('teen', { ...onceServerUser('CC-2'), ...APP[teen] })
  profile('p-kid', 'Kid', 'BB-1', 'kid')
  profile('p-teen', 'Teen', 'CC-2', 'teen')
  prisma.group.rows.push({ id: 'g1', accountId: 'default', name: 'Family', userIds: JSON.stringify(prisma.user.rows.map((u) => u.id)) })
  const get = (id) => prisma.user.rows.find((u) => u.id === id)
  const records = path.join(dataDir, 'backup', 'merges')
  // An install of its own: no record of an earlier one is in its folder.
  fs.rmSync(records, { recursive: true, force: true })
  const recordOf = (donorId) => path.join(records, prisma.userProviderCredential.rows.find((c) => c.donorId === donorId).mergeArchivePath)
  const restart = () => userMerge.rehomeLeftSignIns(prisma)
  const merge = (survivorId, donorId) => {
    // A record is named after the donor and the time.
    while (Date.now() === lastMerge);
    lastMerge = Date.now()
    return userMerge.mergeUsers(prisma, survivorId, donorId, 'default')
  }
  return {
    prisma, person, profile, get, merge, restart, recordOf,
    undo: (survivorId) => userMerge.undoMerge(prisma, survivorId, 'default'),
    mergeBack: (id = 'p-kid') => jellyfinProfiles.mergeProfileBack(prisma, { profile: { ...prisma.jellyfinProfile.rows.find((p) => p.id === id) }, owner: { ...get('main') } }),
    own: () => Object.fromEntries(prisma.jellyfinProfile.rows.map((p) => [p.id, p.ownUserId])),
    record: (donorId) => JSON.parse(fs.readFileSync(recordOf(donorId), 'utf8')),
    // A merge as it was made before records listed these profiles: they stayed
    // on the person merged away, and only the next start moved them.
    async oldMerge(survivorId, donorId) {
      const theirs = prisma.jellyfinProfile.rows.filter((p) => p.ownUserId === donorId)
      const held = get(donorId).providerType === 'jellyfin' || prisma.userProviderCredential.rows.some((c) => c.userId === donorId && c.providerType === 'jellyfin')
      await merge(survivorId, donorId)
      const { separatedProfilesListed, survivorServerUser, leftProfileIds, ...record } = JSON.parse(fs.readFileSync(recordOf(donorId), 'utf8'))
      delete record.leftTrackedIds
      delete record.leftSeparated
      if (!held) {
        for (const p of theirs) p.ownUserId = donorId
        record.separatedProfileIds = []
      }
      fs.writeFileSync(recordOf(donorId), JSON.stringify(record))
      await restart()
    },
  }
}
const people = (h) => h.prisma.user.rows.map((u) => u.id).sort()
// What one person has: their row, their sign-ins and their viewing. A row the
// undo made again has its values, if not when it was made.
const belongings = (h, id) => JSON.parse(JSON.stringify({
  row: h.get(id),
  signIns: h.prisma.userProviderCredential.rows.filter((c) => c.userId === id),
  viewing: h.prisma.movieWatchHistory.rows.filter((r) => r.userId === id).sort((a, b) => (a.id < b.id ? -1 : 1)),
}, (k, v) => (k === 'createdAt' || v === null ? undefined : v)))
const SEPARATE = { 'p-kid': 'kid', 'p-teen': 'teen' }

// ---- The whole way round, with a restart between any two steps or none

for (const kind of ['aiostreams', 'aiometadata', 'jellyfin']) {
  for (const [kid, sam] of [['nuvio', 'stremio'], ['nuvio', 'jellyfin'], ['stremio', 'nuvio'], ['stremio', 'jellyfin']]) {
    test(`Undo merge gives the profile its person back, and Merge back takes only them (${kind} household, Kid on ${kid}, Sam on ${sam})`, async () => {
      for (let restarts = 0; restarts < 8; restarts++) {
        const h = household({ kind, kid, sam })
        const before = belongings(h, 'sam')
        const between = async (step) => { if (restarts & step) await h.restart() }
        await h.merge('sam', 'kid')
        assert.deepEqual(h.own(), { 'p-kid': 'sam', 'p-teen': 'teen' })
        await between(1)
        await assert.rejects(h.mergeBack(), { message: 'Kid is merged with sam. Undo that merge first.' })
        await between(2)
        await h.undo('sam')
        assert.deepEqual(h.own(), SEPARATE)
        await between(4)
        assert.equal((await h.mergeBack()).removed.id, 'kid')
        assert.deepEqual(people(h), ['main', 'sam', 'teen', 'third'])
        assert.deepEqual(belongings(h, 'sam'), before)
      }
    })
  }
}

test('a merge lists the separated profiles it moved, and only a server sign-in brings its own household', async () => {
  const h = household()
  h.prisma.jellyfinProfile.rows.push({ id: 'p-left', accountId: 'default', ownerUserId: 'kid', jellyfinUserId: 'DD-3', name: 'Left', ownUserId: null, createdAt: day(1) })
  await h.merge('sam', 'kid')
  const { separatedProfileIds, movedProfileIds } = h.record('kid')
  assert.deepEqual([separatedProfileIds, movedProfileIds], [['p-kid'], []])
  assert.equal(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-left').ownerUserId, 'kid')
})

test('a profile that became someone else’s while merged is not taken from them by Undo merge', async () => {
  const h = household()
  await h.merge('sam', 'kid')
  h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').ownUserId = 'teen'
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'teen')
})

test('the one who stayed was deleted and restored while merged: Undo merge still gives the profile back', async () => {
  const h = household()
  const row = h.get('sam')
  h.profile('p-off', 'Off', 'EE-4', null)
  h.prisma.jellyfinProfile.rows.at(-1).skip = true
  await h.merge('sam', 'kid')
  h.prisma.user.rows.splice(h.prisma.user.rows.indexOf(row), 1)
  await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
  assert.equal(h.own()['p-kid'], null)
  h.prisma.user.rows.push(row)
  await h.undo('sam')
  assert.deepEqual(h.own(), { ...SEPARATE, 'p-off': null })
  assert.deepEqual(h.prisma.jellyfinProfile.rows.map((p) => p.skip), [false, false, true])
  // Tracked again as the main person's own meanwhile: that choice stays.
  const chosen = household()
  await chosen.merge('sam', 'kid')
  Object.assign(chosen.prisma.jellyfinProfile.rows[0], { ownUserId: null, skip: false })
  await chosen.undo('sam')
  assert.equal(chosen.own()['p-kid'], null)
})

// ---- The other direction, and merges of merges

test('someone merged into the profile’s person: the profile stays theirs through merge and undo', async () => {
  const h = household()
  await h.merge('kid', 'sam')
  await h.restart()
  assert.deepEqual(h.own(), SEPARATE)
  await h.undo('kid')
  assert.deepEqual(h.own(), SEPARATE)
})

test('a merge of a merge: each undo hands back what that merge moved', async () => {
  for (const restarts of [false, true]) {
    const h = household()
    const step = async (fn) => { await fn(); if (restarts) await h.restart() }
    await step(() => h.merge('sam', 'kid'))
    await step(() => h.merge('third', 'sam'))
    assert.deepEqual(h.own(), { 'p-kid': 'third', 'p-teen': 'teen' })
    await step(() => h.undo('third'))
    assert.deepEqual(h.own(), { 'p-kid': 'sam', 'p-teen': 'teen' })
    await step(() => h.undo('sam'))
    assert.deepEqual(h.own(), SEPARATE)
  }
})

test('the people of two profiles merged into one person: each undo hands back its own', async () => {
  const h = household({ sam: 'jellyfin' })
  await h.merge('sam', 'kid')
  await h.merge('sam', 'teen')
  await h.restart()
  assert.deepEqual(h.own(), { 'p-kid': 'sam', 'p-teen': 'sam' })
  await h.undo('sam')
  assert.deepEqual(h.own(), { 'p-kid': 'sam', 'p-teen': 'teen' })
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
})

test('the person of one profile merged into the person of another: only the one that came goes back', async () => {
  const h = household()
  await h.merge('teen', 'kid')
  assert.deepEqual(h.own(), { 'p-kid': 'teen', 'p-teen': 'teen' })
  await h.undo('teen')
  assert.deepEqual(h.own(), SEPARATE)
})

// ---- Merged into the person whose household it is

test('a profile’s person merged into the household’s main person leaves the rest of the household alone', async () => {
  const h = household()
  h.profile('p-new', 'New', 'EE-4', null, 20)
  await h.merge('main', 'kid')
  await h.restart()
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.deepEqual((await jellyfinProfiles.describeHousehold(h.prisma, 'main')).map((p) => p.name), ['Kid', 'Teen', 'New'])
  await h.undo('main')
  assert.deepEqual(h.own(), { ...SEPARATE, 'p-new': null })
})

// ---- Merges made before their record listed separated profiles

test('an older merge: Undo merge hands the profile back to the person it was made into', async () => {
  const h = household()
  await h.oldMerge('sam', 'kid')
  assert.equal(h.own()['p-kid'], 'sam')
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
  assert.equal((await h.mergeBack()).removed.id, 'kid')
  assert.ok(h.get('sam'))
})

test('an older merge: the server’s id for the profile counts however it is written', async () => {
  const h = household()
  h.get('kid').jellyfinUserId = 'bb1'
  await h.oldMerge('sam', 'kid')
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
})

test('an older merge: a sign-in made for a household server, or a stranger’s, changes nothing', async () => {
  const h = household()
  h.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'sam', providerType: 'jellyfin', origin: 'jellyfin-server:1', mergeArchivePath: null, donorId: null, createdAt: day(1) })
  // Another household on the same instance, with the same server user.
  h.person('stranger', { ...onceServerUser('BB-1'), ...APP.stremio, accountId: 'elsewhere' })
  await h.oldMerge('sam', 'kid')
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
})

test('an older merge of an older merge: the profile goes back one step at a time', async () => {
  const h = household()
  neverServerUser(h.get('third'))
  await h.oldMerge('sam', 'kid')
  await h.oldMerge('third', 'sam')
  assert.equal(h.own()['p-kid'], 'third')
  await h.undo('third')
  assert.equal(h.own()['p-kid'], 'sam')
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
})

// Whose it was can't be told: everything stays as it is.
for (const [why, setUp] of [
  // Sam was that server user once, took the profile over, and has another one now.
  ['the one who stays has been a server user too', async (h) => {
    Object.assign(h.get('sam'), onceServerUser('ZZ-9'))
    h.prisma.jellyfinProfile.rows[0].ownUserId = 'sam'
  }],
  // An import that could not check a sign-in clears its id and address, not the name.
  ['only the name of a server user is left on the one who stays', async (h) => {
    h.get('sam').jellyfinUserName = 'Sam'
    h.prisma.jellyfinProfile.rows[0].ownUserId = 'sam'
  }],
  ['the one merged in was another server user', async (h) => {
    h.get('kid').jellyfinUserId = 'ZZ-9'
  }],
  ['someone else here was that server user too', async (h) => {
    h.person('again', { ...onceServerUser('BB-1'), ...APP.stremio })
  }],
]) {
  test(`an older merge is left as it is when ${why}`, async () => {
    const h = household()
    await setUp(h)
    await h.oldMerge('sam', 'kid')
    assert.equal(h.own()['p-kid'], 'sam')
    await h.undo('sam')
    assert.equal(h.own()['p-kid'], 'sam')
  })
}

test('an older merge is left as it is when someone else merged in has been a server user', async () => {
  const h = household({ sam: 'stremio' })
  Object.assign(h.get('sam'), { providerType: 'other' })
  await h.oldMerge('sam', 'teen')
  await h.oldMerge('sam', 'kid')
  await h.undo('sam')
  assert.deepEqual(h.own(), { 'p-kid': 'sam', 'p-teen': 'sam' })
})

test('an older merge is left as it is when the record of another merge can’t be read', async () => {
  const h = household()
  neverServerUser(h.get('sam'))
  h.person('fourth', APP.stremio)
  await h.oldMerge('sam', 'fourth')
  await h.oldMerge('sam', 'kid')
  fs.rmSync(h.recordOf('fourth'))
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'sam')
})

test('an older merge of someone with a server sign-in, from before any lists: their household and profile go back', async () => {
  const h = household()
  h.get('kid').providerType = 'jellyfin'
  await h.merge('sam', 'kid')
  const { movedProfileIds, separatedProfileIds, separatedProfilesListed, ...record } = h.record('kid')
  fs.writeFileSync(h.recordOf('kid'), JSON.stringify(record))
  await h.undo('sam')
  assert.deepEqual(h.own(), SEPARATE)
})

test('people are merged and separated without a table of household profiles', async () => {
  const h = household()
  delete h.prisma.jellyfinProfile
  await h.merge('sam', 'kid')
  await h.undo('sam')
  assert.ok(h.get('kid') && h.get('sam'))
  const older = household()
  await older.oldMerge('sam', 'kid')
  delete older.prisma.jellyfinProfile
  await older.undo('sam')
  assert.ok(older.get('kid') && older.get('sam'))
})

test('an older merge of an older merge can still be undone when the first one’s record is gone', async () => {
  const h = household()
  neverServerUser(h.get('third'))
  await h.oldMerge('sam', 'kid')
  await h.oldMerge('third', 'sam')
  fs.rmSync(h.recordOf('kid'))
  await h.undo('third')
  assert.ok(h.get('sam'))
  assert.equal(h.own()['p-kid'], 'third')
})

test('someone merged into the profile’s person before records listed profiles: the profile is not handed to them', async () => {
  const h = household()
  Object.assign(h.get('sam'), onceServerUser('BB-1'))
  await h.oldMerge('kid', 'sam')
  await h.undo('kid')
  assert.deepEqual(h.own(), SEPARATE)
})

test('a merge whose record lists the profiles goes by the list alone', async () => {
  // Sam already had the profile when Kid, who was that server user once, was merged in.
  const h = household()
  h.prisma.jellyfinProfile.rows[0].ownUserId = 'sam'
  await h.merge('sam', 'kid')
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'sam')
})

test('an older merge of someone with a server sign-in goes by its list alone', async () => {
  const h = household()
  h.get('kid').providerType = 'jellyfin'
  h.prisma.jellyfinProfile.rows[0].ownUserId = 'sam'
  await h.oldMerge('sam', 'kid')
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'sam')
})

// ---- Someone who holds the profile but is another server user keeps what is theirs

const FORMS = [['BB-1', 'BB-1'], ['BB-1', 'bb1'], ['bb1', 'BB-1'], ['bb1', 'Bb-1']]
const signedIn = (h, id, jellyfinUserId, kind = 'aiostreams', at = 'http://own.test/jellyfin') => Object.assign(h.get(id), { ...onceServerUser(jellyfinUserId), providerType: 'jellyfin', jellyfinServerKind: kind, jellyfinServerUrl: at, jellyfinToken: `enc:${id}-own` })
const mainSignsInAgain = (h) => jellyfinProfiles.saveHousehold(h.prisma, (t) => `enc:${t}`, h.get('main'), [{ jellyfinUserId: h.prisma.jellyfinProfile.rows[0].jellyfinUserId, name: 'Kid', loginName: 'Kid', token: 'fresh', needsPin: false }])
// A household of one's own: every row was there after Kid's profile was. One
// is a server user Main's household lists too, one is Main.
const ownHousehold = (h, ownerId) => {
  for (const [id, jellyfinUserId, ownUserId] of [['o-new', 'OW-1', null], ['o-teen', 'CC-2', null], ['o-main', 'AA-0', 'main']]) {
    h.profile(id, id, jellyfinUserId, ownUserId, 20)
    h.prisma.jellyfinProfile.rows.at(-1).ownerUserId = ownerId
  }
}
const OWN = ['o-new', 'o-teen', 'o-main']
/** Read, shown, managed and left whole by the tidy: the household is theirs. */
async function theirOwn(h, ownerId, expected = OWN) {
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.deepEqual((await jellyfinProfiles.describeHousehold(h.prisma, ownerId)).map((p) => p.id), expected)
  assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (t) => t, ownerId)).map((p) => p.id), expected.filter((id) => h.own()[id] === null))
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, ownerId), false)
}
/** The household check, on a server that lists `users`: how many it brought in. */
async function lookAgain(h, ownerId, users) {
  const jfAuth = require('../server/providers/jellyfinAuth')
  const real = jfAuth.listServerUsers
  jfAuth.listServerUsers = async () => users
  try {
    return await jellyfinProfiles.refreshHousehold(h.prisma, (t) => t, (t) => `enc:${t}`, h.get(ownerId))
  } finally { jfAuth.listServerUsers = real }
}

for (const kind of ['aiostreams', 'aiometadata', 'jellyfin']) {
  test(`the main person signing in again leaves the sign-in of whoever Kid is merged into alone (${kind} household)`, async () => {
    for (const samKind of ['jellyfin', 'aiostreams', 'aiometadata']) {
      for (const restart of [false, true]) {
        const h = household({ kind })
        signedIn(h, 'sam', 'SAM-1', samKind)
        const before = belongings(h, 'sam')
        const row = { ...h.get('sam') }
        await h.merge('sam', 'kid')
        if (restart) await h.restart()
        await mainSignsInAgain(h)
        assert.deepEqual(h.get('sam'), row)
        assert.equal(h.prisma.jellyfinProfile.rows[0].token, 'enc:fresh')
        await h.undo('sam')
        assert.deepEqual(belongings(h, 'sam'), before)
      }
    }
  })

  test(`a separated person who signed in elsewhere keeps that sign-in; one who is the profile’s server user gets the fresh one (${kind} household)`, async () => {
    const h = household({ kind })
    signedIn(h, 'kid', 'KID-9')
    const row = { ...h.get('kid') }
    await mainSignsInAgain(h)
    assert.deepEqual(h.get('kid'), row)
    for (const [onProfile, onPerson] of [...FORMS, ['BB-1', null]]) {
      const own = household({ kind })
      signedIn(own, 'kid', onPerson, kind)
      Object.assign(own.get('kid'), { providerConnectionError: 'signed out', providerConnectionErrorAt: day(5) })
      own.prisma.jellyfinProfile.rows[0].jellyfinUserId = onProfile
      await mainSignsInAgain(own)
      const { jellyfinToken, providerConnectionError, providerConnectionErrorAt } = own.get('kid')
      assert.deepEqual([jellyfinToken, providerConnectionError, providerConnectionErrorAt], ['enc:fresh', null, null], `${onProfile} / ${onPerson}`)
    }
  })
}

test('someone with a household of their own keeps all of it while a profile’s person is merged into them', async () => {
  for (const kind of ['aiostreams', 'aiometadata']) {
    for (const restart of [false, true]) {
      const h = household()
      signedIn(h, 'sam', 'SAM-1', kind)
      ownHousehold(h, 'sam')
      const before = JSON.stringify([h.prisma.jellyfinProfile.rows, h.get('sam')])
      await theirOwn(h, 'sam')
      await h.merge('sam', 'kid')
      if (restart) await h.restart()
      await theirOwn(h, 'sam')
      await h.undo('sam')
      assert.equal(JSON.stringify([h.prisma.jellyfinProfile.rows, h.get('sam')]), before)
      // Someone added on their server while merged is picked up as well.
      await h.merge('sam', 'kid')
      assert.equal(await lookAgain(h, 'sam', [{ id: 'OW-1', name: 'o-new' }, { id: 'OW-5', name: 'Added' }]), 1)
      assert.equal(h.prisma.jellyfinProfile.rows.at(-1).ownerUserId, 'sam')
    }
  }
})

test('a household that came with an earlier merge, or from before another app was connected, stays whole too', async () => {
  for (const restart of [false, true]) {
    // Sam uses Nuvio now; the household is from the server sign-in he had.
    const left = household({ kid: 'stremio', sam: 'nuvio' })
    Object.assign(left.get('sam'), { ...onceServerUser('SAM-1'), providerType: 'nuvio' })
    // Sam was never on a server; the household is Third's, who is merged into him.
    const merged = household({ kid: 'stremio', sam: 'nuvio' })
    ownHousehold(merged, 'third')
    signedIn(merged, 'third', 'THIRD-1')
    await merged.merge('sam', 'third')
    ownHousehold(left, 'sam')
    for (const h of [left, merged]) {
      const before = JSON.stringify(h.prisma.jellyfinProfile.rows)
      await h.merge('sam', 'kid')
      if (restart) await h.restart()
      await theirOwn(h, 'sam')
      await h.undo('sam')
      assert.equal(JSON.stringify(h.prisma.jellyfinProfile.rows), before)
    }
  }
})

test('a profile’s person merged into the main person: the main person still manages the household', async () => {
  for (const restart of [false, true]) {
    const h = household()
    await h.merge('main', 'kid')
    if (restart) await h.restart()
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
    assert.equal(await lookAgain(h, 'main', [{ id: 'BB-1', name: 'Kid' }, { id: 'CC-2', name: 'Teen' }, { id: 'EE-4', name: 'Added' }]), 1)
    assert.deepEqual((await jellyfinProfiles.describeHousehold(h.prisma, 'main')).map((p) => [p.name, p.status]), [['Kid', 'own'], ['Teen', 'own'], ['Added', 'needs-sign-in']])
    await h.undo('main')
    assert.deepEqual(Object.values(h.own()), ['kid', 'teen', null])
  }
})

test('a main person whose sign-in could not be checked keeps the household when a profile’s person is merged in', async () => {
  // An import leaves such a person without a server user id.
  const h = household()
  Object.assign(h.get('main'), { jellyfinUserId: null, jellyfinServerUrl: null, jellyfinToken: null })
  h.profile('p-new', 'New', 'EE-4', null, 20)
  await h.merge('main', 'kid')
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.equal(h.prisma.jellyfinProfile.rows.length, 3)
})

test('the main person still manages the household when a separated person who listed it again signs in elsewhere', async () => {
  const h = household()
  ownHousehold(h, 'kid')
  signedIn(h, 'kid', 'KID-9')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
  // Someone separated from a household another profile's person is merged into still belongs to it.
  h.profile('p-late', 'Third', 'TH-1', 'third', 20)
  signedIn(h, 'third', 'TH-1')
  h.prisma.jellyfinProfile.rows.at(-1).ownerUserId = 'sam'
  signedIn(h, 'sam', 'SAM-1')
  await h.merge('sam', 'teen')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'third'), true)
  // Listed only in the repeat of someone who is still that server user: no household of theirs to belong to.
  h.prisma.jellyfinProfile.rows.at(-1).ownerUserId = 'kid'
  signedIn(h, 'kid', 'BB-1')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'third'), false)
})

test('a separated person at the household’s own sign-in still builds no second household', async () => {
  for (const [onProfile, onPerson] of [...FORMS, ['BB-1', null]]) {
    const h = household()
    signedIn(h, 'kid', onPerson, 'aiostreams', 'http://home.test/jellyfin')
    h.prisma.jellyfinProfile.rows[0].jellyfinUserId = onProfile
    // Another server's sign-in merged into them before they came back to this one.
    h.prisma.userProviderCredential.rows.push({ id: 'c-other', userId: 'kid', providerType: 'jellyfin', jellyfinUserId: 'OTHER-1', origin: null, donorId: 'gone', createdAt: day(1) })
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
    assert.equal(await lookAgain(h, 'kid', [{ id: 'AA-0', name: 'Main' }, { id: 'CC-2', name: 'Teen' }]), 0)
    ownHousehold(h, 'kid')
    assert.deepEqual(await jellyfinProfiles.describeHousehold(h.prisma, 'kid'), [])
    assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (t) => t, 'kid'), [])
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2, `${onProfile} / ${onPerson}`)
    assert.deepEqual(h.prisma.jellyfinProfile.rows.map((p) => p.id), ['p-kid', 'p-teen', 'o-new'])
  }
})

test('repeated rows are still tidied when their person uses another app now', async () => {
  // An account made for them on a household server, or someone else's merged-in sign-in, says nothing about it.
  const h = household()
  h.prisma.userProviderCredential.rows.push(
    { id: 'c-made', userId: 'kid', providerType: 'jellyfin', jellyfinUserId: 'MADE-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) },
    { id: 'c-stremio', userId: 'kid', providerType: 'stremio', jellyfinUserId: 'LEFT-1', origin: null, donorId: 'gone', createdAt: day(1) },
    { id: 'c-teen', userId: 'teen', providerType: 'jellyfin', jellyfinUserId: 'TT-1', origin: null, donorId: 'gone', createdAt: day(1) },
  )
  ownHousehold(h, 'kid')
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
})

// ---- What is changed on the server for them is changed for that server user

test('pausing someone never reaches a profile that came with a merge', async () => {
  const aio = require('../server/utils/aioPause')
  const aiom = require('../server/utils/aiomPause')
  const setUp = (kind, samUser) => {
    const h = household({ kind })
    const uuid = '11111111-2222-3333-4444-555555555555'
    Object.assign(h.get('main'), { jellyfinServerUrl: `http://home.test/jellyfin/${uuid}`, aioConfigId: uuid, aioConfigPassword: 'enc:pw' })
    signedIn(h, 'sam', samUser, kind)
    return h
  }
  for (const [kind, { pauseAccess }] of [['aiostreams', aio], ['aiometadata', aiom]]) {
    const reached = async (h, id) => { const a = await pauseAccess(h.prisma, 'default', { id }); return a && [a.owner.id, ...a.users] }
    // Signed in without the configuration's password, so there is nothing of Sam's to write to.
    const h = setUp(kind, 'SAM-1')
    assert.equal(await reached(h, 'sam'), null)
    await h.merge('sam', 'kid')
    assert.equal(await reached(h, 'sam'), null)
    // Sam is a separated profile himself, and Kid's was there before his.
    const both = setUp(kind, 'SA-7')
    both.profile('p-sam', 'Sam', 'sa7', 'sam', 2)
    await both.merge('sam', 'kid')
    assert.deepEqual(await reached(both, 'sam'), ['main', 'sa7'])
    // Someone without an id of their own on file is reached as before.
    const unknown = setUp(kind, null)
    unknown.profile('p-sam', 'Sam', 'sa7', 'sam', 2)
    assert.deepEqual(await reached(unknown, 'sam'), ['main', 'sa7'])
  }
})

test('taking a viewing back from AIOMetadata never reaches a profile that came with a merge', async () => {
  const aiom = require('../server/utils/aiometadataHousehold')
  const provider = require('../server/providers/jellyfin')
  const real = [aiom.request, provider.aiomAtLeast]
  const uuid = '11111111-2222-3333-4444-555555555555'
  aiom.request = async (url) => (url.endsWith('/status') ? { enabled: true } : { token: 't', profiles: [{ key: 'kid', open: true }] })
  provider.aiomAtLeast = async () => true
  try {
    const { appsFor } = require('../server/utils/removeViewingApps')
    const h = household({ kind: 'aiometadata' })
    Object.assign(h.get('main'), { jellyfinServerUrl: `http://home.test/jellyfin/${uuid}`, aioConfigId: uuid, aioConfigPassword: 'enc:pw' })
    h.prisma.jellyfinProfile.rows[0].jellyfinUserId = aiom.userIdFor(uuid, 'kid')
    const apps = async (id) => (await appsFor(h.prisma, 'default', id, { decrypt: (t) => t })).map((a) => a.key)
    signedIn(h, 'sam', 'SAM-1', 'aiometadata')
    await h.merge('sam', 'kid')
    assert.deepEqual(await apps('sam'), [])
    await h.undo('sam')
    signedIn(h, 'kid', aiom.userIdFor(uuid, 'kid'), 'aiometadata')
    assert.deepEqual(await apps('kid'), ['aiometadata'])
  } finally { [aiom.request, provider.aiomAtLeast] = real }
})

test('a picture goes to the configuration of their own profile, not of one that came with a merge', async () => {
  const config = require('../server/utils/aiostreamsConfig')
  const { personaUserId } = require('../server/utils/aioHousehold')
  const real = [config.readConfig, config.writeConfig]
  const sent = []
  config.readConfig = async () => ({ uuid: 'u-third', jellyfin: { personas: [{ id: 'sam', name: 'Sam', avatar: 'http://old.test/a.png' }] } })
  config.writeConfig = async (access, next) => { sent.push([access.serverUrl, next.jellyfin.personas[0].avatar]) }
  try {
    const h = household()
    h.prisma.appAccount = table([{ id: 'default', sync: '{}' }])
    Object.assign(signedIn(h, 'third', 'TH-1'), { aioConfigId: 'u-third', aioConfigPassword: 'enc:pw', jellyfinServerUrl: 'http://third.test/jellyfin' })
    signedIn(h, 'sam', personaUserId('u-third', 'sam'))
    h.profile('p-sam', 'Sam', h.get('sam').jellyfinUserId, 'sam', 2)
    h.prisma.jellyfinProfile.rows.at(-1).ownerUserId = 'third'
    await h.merge('sam', 'kid')
    await require('../server/utils/serverAvatars').pushPicture(h.prisma, (t) => t, 'default', 'sam')
    assert.deepEqual(sent, [['http://third.test/jellyfin', undefined]])
  } finally { [config.readConfig, config.writeConfig] = real }
})

// ---- Whoever is in the same household, or signs in to it, loses nothing either

const theirs = (h, id, name, jellyfinUserId, ownerUserId, ownUserId, made) => {
  h.profile(id, name, jellyfinUserId, ownUserId, made)
  h.prisma.jellyfinProfile.rows.at(-1).ownerUserId = ownerUserId
}
const shown = async (h, id) => (await jellyfinProfiles.describeHousehold(h.prisma, id)).map((p) => p.id)
const read = async (h, id) => (await jellyfinProfiles.trackedProfiles(h.prisma, (t) => t, id)).map((p) => p.id)

async function stillMains(h) {
  assert.deepEqual(await shown(h, 'main'), ['p-kid', 'p-teen', 'p-baby'])
  assert.deepEqual(await read(h, 'main'), ['p-baby'])
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
  await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default')
  assert.ok('p-baby' in h.own())
}
test('the main person keeps household users added while someone who lists the household too holds a profile of it', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  ownHousehold(h, 'sam')
  await h.merge('sam', 'kid')
  h.profile('p-baby', 'Baby', 'FF-6', null, 25)
  theirs(h, 'o-baby', 'Baby', 'FF-6', 'sam', null, 26)
  await stillMains(h)
  assert.deepEqual(await shown(h, 'sam'), [...OWN, 'o-baby'])
  // Sam listed Main before Main's household listed Kid: as it always was.
  h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').createdAt = day(21)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
})

test('the main person keeps household users added after a separated person listed the household again', async () => {
  for (const id of ['BB-1', 'KID-9']) {
    const h = household()
    ownHousehold(h, 'kid')
    signedIn(h, 'kid', id)
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
    // Added on the server since.
    h.profile('p-baby', 'Baby', 'FF-6', null, 25)
    await stillMains(h)
  }
})

/** Nothing of a household of their own: not read, not shown, not built any further, and repeated rows go. */
async function partOfMains(h, id, why) {
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, id), true, why)
  assert.deepEqual([await shown(h, id), await read(h, id)], [[], []], why)
  assert.equal(await lookAgain(h, id, [{ id: 'AA-0', name: 'Main' }, { id: 'EE-4', name: 'Added' }]), 0, why)
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2, why)
}
// Signed in under another id: the household's configuration was replaced, which
// gives everyone a new one, before or after Main reconnected; or they came back
// as someone else there.
for (const [why, mergeInto] of [
  ['nobody merged into them', async () => {}],
  ['a Stremio person merged into them', (h) => h.merge('kid', 'sam')],
  ['someone who had been on another server merged into them', async (h) => { h.get('sam').jellyfinUserId = 'LEFT-1'; await h.merge('kid', 'sam') }],
  ['another server’s sign-in merged into them', (h) => h.merge('kid', 'third')],
  ['a merge without a record', async (h) => { await h.merge('kid', 'third'); fs.unlinkSync(h.recordOf('third')) }],
  ['a Stremio person merged without a record', async (h) => { await h.merge('kid', 'sam'); fs.unlinkSync(h.recordOf('sam')) }],
  ['someone who had been on another server merged without a record', async (h) => { h.get('sam').jellyfinUserId = 'LEFT-1'; await h.merge('kid', 'sam'); fs.unlinkSync(h.recordOf('sam')) }],
  ['an account made for them on a household server', async (h) => { h.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'kid', providerType: 'jellyfin', jellyfinUserId: 'BB-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) }) }],
  ['someone else holds the sign-in that profile was', async (h) => { h.prisma.userProviderCredential.rows.push({ id: 'c-else', userId: 'main', providerType: 'nuvio', jellyfinUserId: 'BB-1', origin: null, donorId: 'gone', createdAt: day(1) }) }],
]) {
  test(`a separated person signed in as another server user builds no second household: ${why}`, async () => {
    for (const reconnected of [true, false]) {
      for (const restart of [true, false]) {
        const h = household()
        await mergeInto(h)
        signedIn(h, 'kid', 'NN-1')
        if (reconnected) h.profile('p-again', 'Kid', 'nn1', null, 10)
        ownHousehold(h, 'kid')
        if (restart) await h.restart()
        await partOfMains(h, 'kid', `${why}, Main reconnected ${reconnected}, restart ${restart}`)
      }
    }
  })
}

test('another user of the household who got the profile with a merge keeps a household of their own', async () => {
  for (const kidNow of ['BB-1', 'NN-1']) {
    const h = household()
    h.profile('p-sam', 'Sam', 'SAM-1', null, 10)
    signedIn(h, 'sam', 'SAM-1')
    ownHousehold(h, 'sam')
    // Kid's last server sign-in was the profile's, or one the household has given him since.
    h.get('kid').jellyfinUserId = kidNow
    const before = JSON.stringify(h.prisma.jellyfinProfile.rows)
    await h.merge('sam', 'kid')
    // The id he had then, however it is written now.
    for (const id of ['sam1', 'SAM-1']) {
      h.get('sam').jellyfinUserId = id
      await theirOwn(h, 'sam')
    }
    await h.undo('sam')
    assert.equal(JSON.stringify(h.prisma.jellyfinProfile.rows), before)
  }
})

test('someone who got the profile with a merge and signs in as another server user afterwards', async () => {
  // Sam had a server sign-in of his own: whatever he has now is his, until
  // it turns out to be one of the users Main's household lists.
  for (const listed of ['NN-1', 'AA-0']) {
    const h = household()
    signedIn(h, 'sam', 'SAM-1')
    await h.merge('sam', 'kid')
    signedIn(h, 'sam', listed.replace('-', '').toLowerCase())
    ownHousehold(h, 'sam')
    if (listed === 'NN-1') {
      // Listed by some other household only.
      theirs(h, 't-other', 'Sue', 'NN-1', 'third', null, 10)
      await theirOwn(h, 'sam')
      h.profile('p-again', 'Kid', 'NN-1', null, 10)
    }
    await partOfMains(h, 'sam', listed)
  }
  // Sam was on no server yet, and the sign-in doesn't say whose configuration
  // it is: he is part of the household either way.
  for (const reconnected of [true, false]) {
    const h = household()
    await h.merge('sam', 'kid')
    signedIn(h, 'sam', 'NN-1')
    if (reconnected) h.profile('p-again', 'Kid', 'NN-1', null, 10)
    ownHousehold(h, 'sam')
    await partOfMains(h, 'sam', `Main reconnected ${reconnected}`)
  }
})

test('a merge that brings a server sign-in along brings no second household with it', async () => {
  const readsNone = async (h, id) => {
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, id), true)
    assert.deepEqual([await shown(h, id), await read(h, id)], [[], []])
  }
  // Kid listed the household again; Sam was on a server before.
  for (const id of ['BB-1', 'NN-1']) {
    for (const readable of [true, false]) {
      const h = household({ kid: 'jellyfin', sam: 'nuvio', third: 'stremio' })
      signedIn(h, 'kid', id)
      ownHousehold(h, 'kid')
      if (id === 'BB-1' || readable) h.get('sam').jellyfinUserId = 'SAM-1'
      await h.merge('sam', 'kid')
      if (!readable) fs.unlinkSync(h.recordOf('kid'))
      await readsNone(h, 'sam')
    }
  }
  // The sign-in came to Kid with a merge of his own.
  const h = household()
  h.get('sam').jellyfinUserId = 'SAM-1'
  await h.merge('kid', 'third')
  ownHousehold(h, 'kid')
  await h.merge('sam', 'kid')
  await readsNone(h, 'sam')
})

test('someone signed in as that very server user is part of the household, whoever else is merged into them', async () => {
  const h = household({ third: 'stremio' })
  signedIn(h, 'sam', 'BB-1')
  ownHousehold(h, 'sam')
  // A Stremio person's server sign-in from before says nothing about it, nor does an account made for them.
  h.get('third').jellyfinUserId = 'LEFT-1'
  await h.merge('sam', 'third')
  await h.merge('sam', 'kid')
  h.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'sam', providerType: 'jellyfin', jellyfinUserId: 'MADE-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) })
  await partOfMains(h, 'sam')
})

test('being listed by someone who holds a profile of theirs changes nothing about other households', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  ownHousehold(h, 'sam')
  await h.merge('sam', 'kid')
  // Main is a separated profile of Third's household as well.
  theirs(h, 't-main', 'Main', 'AA-0', 'third', 'main', 20)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  // Teen is a separated profile of Sam's, and listed his household again.
  h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen').ownUserId = null
  h.prisma.jellyfinProfile.rows.find((p) => p.id === 'o-teen').ownUserId = 'teen'
  theirs(h, 'again', 'New', 'OW-1', 'teen', null, 25)
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1)
  assert.ok(!('again' in h.own()))
})

test('a merge of a merge: it is the last one that brought the profile', async () => {
  const h = household({ third: 'stremio' })
  signedIn(h, 'sam', 'SAM-1')
  ownHousehold(h, 'sam')
  await h.merge('third', 'kid')
  await h.merge('sam', 'third')
  await theirOwn(h, 'sam')
})

test('a merge without a list keeps the household whole too, unless Main’s household lists the person', async () => {
  for (const readable of [true, false]) {
    const h = household()
    signedIn(h, 'sam', 'SAM-1')
    ownHousehold(h, 'sam')
    await h.oldMerge('sam', 'kid')
    if (!readable) fs.unlinkSync(h.recordOf('kid'))
    await theirOwn(h, 'sam')
    h.profile('p-sam', 'Sam', 'SAM-1', null, 10)
    await partOfMains(h, 'sam')
  }
  // The household is Third's, merged into Sam before.
  const h = household({ kid: 'stremio', sam: 'nuvio' })
  signedIn(h, 'third', 'THIRD-1')
  ownHousehold(h, 'third')
  await h.merge('sam', 'third')
  await h.oldMerge('sam', 'kid')
  await theirOwn(h, 'sam')
})

test('Merge back leaves the profile its own sign-in when its person signed in elsewhere', async () => {
  for (const [id, token] of [['KID-9', 'enc:fresh'], ['bb1', 'enc:theirs'], [null, 'enc:theirs']]) {
    const h = household()
    signedIn(h, 'kid', id)
    await mainSignsInAgain(h)
    h.get('kid').jellyfinToken = 'enc:theirs'
    assert.equal((await h.mergeBack()).removed.id, 'kid')
    assert.equal(h.prisma.jellyfinProfile.rows[0].token, token)
  }
})

test('pausing reaches a separated person’s own profile, and nobody a merge brings into reach', async () => {
  const { pauseAccess } = require('../server/utils/aioPause')
  const reached = async (h, id) => { const a = await pauseAccess(h.prisma, 'default', { id }); return a && [a.owner.id, ...a.users] }
  const setUp = () => {
    const h = household()
    Object.assign(h.get('main'), { jellyfinServerUrl: 'http://home.test/jellyfin', aioConfigId: '11111111-2222-3333-4444-555555555555', aioConfigPassword: 'enc:pw' })
    return h
  }
  const h = setUp()
  signedIn(h, 'kid', 'KID-9')
  assert.deepEqual(await reached(h, 'kid'), ['main', 'bb1'])
  // Main's household lists Sam: the undo would close the way to him again, with the pause still on.
  const merged = setUp()
  merged.profile('p-sam', 'Sam', 'SAM-1', null, 10)
  signedIn(merged, 'sam', 'SAM-1')
  await merged.merge('sam', 'kid')
  assert.equal(await reached(merged, 'sam'), null)
})

test('a profile whose person is gone from the database holds nobody up', async () => {
  const h = household()
  h.prisma.jellyfinProfile.rows[0].ownUserId = 'gone'
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'gone'), true)
  await mainSignsInAgain(h)
  assert.equal(h.prisma.jellyfinProfile.rows[0].token, 'enc:fresh')
})

test('a separated person listed again in someone else’s repeat still belongs to the household', async () => {
  const h = household()
  signedIn(h, 'kid', 'BB-1')
  signedIn(h, 'teen', 'CC-2')
  theirs(h, 'o-kid', 'Kid', 'BB-1', 'teen', 'kid', 20)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
})

test('a let-go profile that is someone else’s by the time of the undo stays theirs', async () => {
  const h = household()
  const sam = { ...h.get('sam') }
  await h.merge('sam', 'kid')
  await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
  await h.prisma.user.delete({ where: { id: 'sam' } })
  await jellyfinProfiles.claimForPerson(h.prisma, h.get('third'), ['main'], 'BB-1')
  h.prisma.user.rows.push(sam)
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'third')
})

// ---- A configuration's main user has the configuration's own id there

const CONFIG = '55555555-8888-7777-6666-555555555555'
const PLAIN = 'http://own.test/jellyfin'
// Every way a sign-in says which configuration it is: what was typed, or the address.
const AT = [
  ['aiostreams', { aioConfigId: CONFIG }],
  ['aiostreams', { jellyfinServerUrl: `${PLAIN}/${CONFIG}/eyJhIjoxfQ` }],
  ['aiometadata', { jellyfinServerUrl: `http://own.test/stremio/${CONFIG}/jellyfin/${CONFIG}` }],
  // The password kept is still the one for where they were before.
  ['aiometadata', { jellyfinServerUrl: `http://own.test/stremio/${CONFIG}/jellyfin/${CONFIG}`, aioConfigId: '99999999-8888-7777-6666-555555555555' }],
]
const signedInAt = (h, id, jellyfinUserId, [kind, where]) => Object.assign(signedIn(h, id, jellyfinUserId, kind), where)

test('someone on no server when a merge brought them the profile keeps the household of a configuration of their own', async () => {
  for (const at of AT) {
    for (const [id, restart] of [[CONFIG.replace(/-/g, ''), false], [CONFIG.toUpperCase(), true]]) {
      const h = household()
      await h.merge('sam', 'kid')
      if (restart) await h.restart()
      signedInAt(h, 'sam', id, at)
      ownHousehold(h, 'sam')
      await theirOwn(h, 'sam')
      assert.equal(await lookAgain(h, 'sam', [{ id: 'OW-5', name: 'Added' }]), 1)
      await h.undo('sam')
      assert.deepEqual([h.own()['p-kid'], await shown(h, 'sam')], ['kid', [...OWN, h.prisma.jellyfinProfile.rows.at(-1).id]])
      // Of the household's own configuration, they are its main user, not of one of their own.
      const mains = household()
      mains.get('main').jellyfinUserId = CONFIG
      await mains.merge('sam', 'kid')
      signedInAt(mains, 'sam', id, at)
      ownHousehold(mains, 'sam')
      mains.prisma.jellyfinProfile.rows.at(-1).jellyfinUserId = CONFIG
      await partOfMains(mains, 'sam')
    }
  }
})

test('someone who got the profile with a merge and follows the household before Main does builds no second one', async () => {
  for (const at of AT) {
    for (const reconnected of [false, true]) {
      for (const restart of [false, true]) {
        const h = household()
        signedIn(h, 'sam', 'SAM-1')
        await h.merge('sam', 'kid')
        if (restart) await h.restart()
        signedInAt(h, 'sam', 'NN-1', at)
        if (reconnected) h.profile('p-again', 'Kid', 'NN-1', null, 10)
        ownHousehold(h, 'sam')
        await partOfMains(h, 'sam', `Main reconnected ${reconnected}`)
      }
    }
  }
})

test('a sign-in under an alias doesn’t say whose configuration it is: it counts as theirs when they had one before', async () => {
  for (const had of [true, false]) {
    const h = household()
    if (had) signedIn(h, 'sam', 'SAM-1')
    await h.merge('sam', 'kid')
    signedInAt(h, 'sam', 'NN-1', ['aiostreams', { jellyfinServerUrl: `${PLAIN}/u/home`, aioConfigId: 'home' }])
    ownHousehold(h, 'sam')
    await (had ? theirOwn : partOfMains)(h, 'sam')
  }
})

test('pausing someone who signed in without a password after the merge never reaches the profile that came with it', async () => {
  const { pauseAccess } = require('../server/utils/aioPause')
  for (const [, where] of AT) {
    for (const [id, listed] of [['NN-1', false], ['NN-1', true], [CONFIG, false]]) {
      const h = household()
      Object.assign(h.get('main'), { aioConfigId: '11111111-2222-3333-4444-555555555555', aioConfigPassword: 'enc:pw' })
      await h.merge('sam', 'kid')
      signedInAt(h, 'sam', id, ['aiostreams', where])
      if (listed) h.profile('p-again', 'Kid', id, null, 10)
      assert.equal(await pauseAccess(h.prisma, 'default', { id: 'sam' }), null)
      // Taken up as the household user they came back as: that one is theirs.
      if (!listed) continue
      h.prisma.jellyfinProfile.rows.at(-1).ownUserId = 'sam'
      assert.deepEqual((await pauseAccess(h.prisma, 'default', { id: 'sam' })).users, ['nn1'])
    }
  }
})

test('someone who moved to another configuration of their own by Quick Connect after the merge: that household is hidden until the undo', async () => {
  // Moved to another configuration of his own by Quick Connect: the plain address is the same, the kept one is the old.
  const h = household()
  signedInAt(h, 'sam', CONFIG, AT[0])
  await h.merge('sam', 'kid')
  h.get('sam').jellyfinUserId = '99999999888877776666555555555555'
  ownHousehold(h, 'sam')
  await partOfMains(h, 'sam')
  await h.undo('sam')
  assert.deepEqual(await shown(h, 'sam'), ['o-new'])
})

test('pausing someone never reaches a profile that came with a merge, that very server user included', async () => {
  // The undo gives the profile back, and nothing would end the pause then.
  const { pauseAccess } = require('../server/utils/aioPause')
  for (const restart of [false, true]) {
    const h = household()
    Object.assign(h.get('main'), { aioConfigId: '11111111-2222-3333-4444-555555555555', aioConfigPassword: 'enc:pw' })
    signedIn(h, 'sam', 'BB-1', 'aiostreams')
    assert.equal(await pauseAccess(h.prisma, 'default', { id: 'sam' }), null)
    await h.merge('sam', 'kid')
    if (restart) await h.restart()
    assert.equal(await pauseAccess(h.prisma, 'default', { id: 'sam' }), null)
  }
})

test('an export leaves out who a merge brought a profile to: the record of the merge isn’t in it', async () => {
  for (const [id, brought] of [['SAM-1', ['p-kid']], [null, ['p-kid']], ['bb1', []]]) {
    const h = household()
    if (id) signedIn(h, 'sam', id)
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
    await h.merge('sam', 'kid')
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], brought)
  }
})

test('the main person signing in again gives nothing to someone without a server user id a merge brought the profile to', async () => {
  const h = household()
  Object.assign(signedIn(h, 'sam', null, 'aiostreams'), { jellyfinToken: null })
  await h.merge('sam', 'kid')
  await mainSignsInAgain(h)
  assert.equal(h.get('sam').jellyfinToken, null)
})

test('a merge that brings the server sign-in along: the profile is still theirs for a pause, a picture, Remove from Activity and an export', async () => {
  for (const restart of [false, true]) {
    const h = household({ kid: 'jellyfin' })
    signedIn(h, 'kid', 'BB-1')
    await h.merge('sam', 'kid')
    if (restart) await h.restart()
    const signIn = h.prisma.userProviderCredential.rows.find((c) => c.userId === 'sam' && c.providerType === 'jellyfin')
    assert.equal(signIn.jellyfinUserId, 'BB-1')
    // Remove from Activity looks with the sign-in the merge gave them; a pause and a picture with their own row.
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('sam'), providerType: 'jellyfin', jellyfinUserId: signIn.jellyfinUserId }))?.id, 'p-kid')
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid')
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
  }
})

test('the household’s main person merged into someone separated from it: they still read only their own viewing', async () => {
  // Still that server user, signed in as another one since, or with no id on file after an import.
  for (const kidIs of ['BB-1', 'KID-9', null]) {
    for (const restart of [false, true]) {
      const h = household({ kid: 'jellyfin' })
      signedIn(h, 'kid', kidIs, 'aiostreams', 'http://home.test/jellyfin')
      Object.assign(h.get('main'), { ...APP.nuvio, jellyfinToken: null })
      Object.assign(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), { ownUserId: null, createdAt: day(2) })
      // An account SlickSync made for them on a household server says nothing about it.
      h.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'kid', providerType: 'jellyfin', jellyfinUserId: 'BB-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) })
      const why = `${kidIs}, restart ${restart}`
      await h.merge('kid', 'main')
      if (restart) await h.restart()
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true, why)
      assert.deepEqual(await read(h, 'kid'), [], why)
      // A pause, a picture and Remove from Activity still go to their own profile.
      assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('kid')))?.id, 'p-kid', why)
      await h.undo('kid')
      assert.deepEqual(await read(h, 'kid'), [], why)
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true, why)
    }
  }
})

test('someone who is that server user and holds the household stays part of it when the profile’s person is merged into them', async () => {
  // Kid uses Stremio now; Sam was added later as the same server user.
  const h = household({ kid: 'stremio', sam: 'jellyfin' })
  signedIn(h, 'sam', 'BB-1', 'aiostreams', 'http://home.test/jellyfin')
  Object.assign(h.get('main'), { ...APP.nuvio, jellyfinToken: null })
  Object.assign(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), { ownUserId: null, createdAt: day(2) })
  await h.merge('sam', 'main')
  await h.restart()
  await h.merge('sam', 'kid')
  assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => p.id === 'p-kid').map((p) => [p.ownUserId, p.ownerUserId]), [['sam', 'sam']])
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true)
  assert.deepEqual(await read(h, 'sam'), [])
})

test('two people who each hold their own household: what one was merged with says nothing about the other', async () => {
  const h = household({ kid: 'jellyfin' })
  signedIn(h, 'kid', null, 'aiostreams', 'http://home.test/jellyfin')
  Object.assign(h.get('main'), { ...APP.nuvio, jellyfinToken: null })
  Object.assign(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), { ownUserId: null, createdAt: day(2) })
  await h.merge('kid', 'main')
  await h.restart()
  // Third holds theirs too, with a sign-in from a merge without a record that was Kid's server user.
  theirs(h, 'p-third', 'Third', 'TH-1', 'third', 'third', 1)
  theirs(h, 't-new', 'New', 'TH-2', 'third', null, 5)
  h.prisma.userProviderCredential.rows.push({ id: 'c-else', userId: 'third', providerType: 'other', jellyfinUserId: 'BB-1', origin: null, donorId: 'gone', createdAt: day(1) })
  // Both are still part of the household they hold, so its later rows are repeats to the tidy.
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
  assert.deepEqual(h.prisma.jellyfinProfile.rows.map((p) => p.id), ['p-kid', 'p-third'])
})

test('a profile’s person merged into the main person: the profile is theirs only when its server sign-in came along', async () => {
  for (const restart of [false, true]) {
    for (const [kid, theirs] of [['jellyfin', 'p-kid'], ['nuvio', undefined]]) {
      const h = household({ kid })
      Object.assign(h.get('main'), { ...APP.stremio, jellyfinToken: null })
      if (kid === 'jellyfin') signedIn(h, 'kid', 'BB-1', 'aiostreams', 'http://home.test/jellyfin')
      await h.merge('main', 'kid')
      if (restart) await h.restart()
      assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('main'), providerType: 'jellyfin', jellyfinUserId: 'BB-1' }))?.id, theirs, `${kid}, restart ${restart}`)
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
    }
  }
})

test('a merge of a merge: a profile brought alone is still not theirs when the one in between has a server sign-in', async () => {
  for (const restart of [false, true]) {
    const h = household({ third: 'stremio' })
    signedIn(h, 'sam', 'SAM-1')
    ownHousehold(h, 'sam')
    await h.merge('sam', 'kid')
    if (restart) await h.restart()
    await h.merge('third', 'sam')
    if (restart) await h.restart()
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('third'), jellyfinUserId: 'SAM-1' }), null)
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
    await theirOwn(h, 'third')
    // Each undo hands back what its merge moved.
    await h.undo('third')
    assert.deepEqual(h.own(), { ...SEPARATE, 'p-kid': 'sam', 'o-new': null, 'o-teen': null, 'o-main': 'main' })
    await h.undo('sam')
    assert.deepEqual(h.own(), { ...SEPARATE, 'o-new': null, 'o-teen': null, 'o-main': 'main' })
  }
})

test('a merge of a merge of a merge: the first one says whether the profile came alone, whichever sign-in is read first', async () => {
  const h = household({ third: 'stremio' })
  signedIn(h, 'sam', 'SAM-1')
  h.person('last', neverServerUser({}))
  await h.merge('sam', 'kid')
  await h.merge('third', 'sam')
  await h.merge('last', 'third')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('last'), providerType: 'jellyfin', jellyfinUserId: 'SAM-1' }), null)
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
  }
})

test('a merge of a merge that began with the server sign-in along: the profile is theirs all the way', async () => {
  for (const restart of [false, true]) {
    // Someone on Stremio was merged into Kid first, or nobody was.
    for (const earlier of [false, true]) {
      const h = household({ kid: 'jellyfin', sam: 'nuvio', third: 'stremio' })
      signedIn(h, 'kid', 'BB-1', 'aiostreams', 'http://home.test/jellyfin')
      h.person('last', neverServerUser({}))
      if (earlier) await h.merge('kid', 'third')
      await h.merge('sam', 'kid')
      if (restart) await h.restart()
      await h.merge('last', 'sam')
      if (restart) await h.restart()
      assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('last'), providerType: 'jellyfin', jellyfinUserId: 'BB-1' }))?.id, 'p-kid', `restart ${restart}, earlier ${earlier}`)
      assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
    }
  }
})

test('a configuration export says whose a profile is, but not who a merge brought it to', async () => {
  const exported = async (h) => {
    h.prisma.addon = table()
    h.prisma.appAccount = table()
    const router = require('../server/routes/publicAuth')({ prisma: h.prisma, getAccountId: () => 'default', INSTANCE_TYPE: 'private', DEFAULT_ACCOUNT_ID: 'default', encrypt: (v) => v, decrypt: (v) => v, scopedWhere: () => ({}) })
    const { users } = await router.buildConfigExportPayload({ appAccountId: 'default' })
    return Object.fromEntries(users.find((u) => u.username === 'main').jellyfinHousehold.profiles.map((p) => [p.name, p.ownUsername]))
  }
  for (const restart of [false, true]) {
    const h = household()
    assert.deepEqual(await exported(h), { Kid: 'kid', Teen: 'teen' })
    await h.merge('sam', 'kid')
    if (restart) await h.restart()
    assert.deepEqual(await exported(h), { Kid: null, Teen: 'teen' })
    // With its server sign-in along, the profile is theirs.
    const along = household({ kid: 'jellyfin' })
    signedIn(along, 'kid', 'BB-1')
    await along.merge('sam', 'kid')
    if (restart) await along.restart()
    assert.deepEqual(await exported(along), { Kid: 'sam', Teen: 'teen' })
  }
})

test('a merge made before its record said who the survivor was: an export goes on naming them, and other sign-ins change nothing', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  await h.oldMerge('sam', 'kid')
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
  // Someone else holds a sign-in that was that server user, from a merge without a record.
  const other = household()
  signedIn(other, 'sam', 'SAM-1')
  other.prisma.userProviderCredential.rows.push({ id: 'c-else', userId: 'teen', providerType: 'other', jellyfinUserId: 'BB-1', origin: null, donorId: 'gone', createdAt: day(1) })
  // Nor does an account SlickSync made for them on a household server.
  other.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'sam', providerType: 'jellyfin', jellyfinUserId: 'BB-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) })
  await other.merge('sam', 'kid')
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(other.prisma, other.prisma.jellyfinProfile.rows)], ['p-kid'])
})

test('two people who list each other: a profile that came to one with a merge leaves the other their own', async () => {
  // Sam was added first and listed Main; Main listed him later.
  const h = household({ sam: 'jellyfin', third: 'stremio' })
  signedIn(h, 'sam', 'SAM-1')
  h.prisma.jellyfinProfile.rows[0].ownerUserId = 'sam'
  h.profile('p-sam', 'Sam', 'SAM-1', 'sam', 10)
  await h.merge('main', 'kid')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-sam')
  await h.merge('sam', 'third')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-sam')
})

test('a merge without a list that brought the server sign-in along: whichever sign-in is read first, the profile is theirs', async () => {
  const h = household({ sam: 'jellyfin', third: 'stremio' })
  signedIn(h, 'sam', 'BB-1')
  await h.oldMerge('kid', 'sam')
  await h.oldMerge('third', 'kid')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('third'), jellyfinUserId: 'BB-1' }))?.id, 'p-kid')
  }
  // A server sign-in with no id on file may be the profile's.
  h.prisma.userProviderCredential.rows.find((c) => c.providerType === 'jellyfin').jellyfinUserId = null
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('third'), jellyfinUserId: 'BB-1' }))?.id, 'p-kid')
})

test('two people merged into each other in turn, one of them put back by an import: the profile is theirs again', async () => {
  const h = household({ sam: 'jellyfin' })
  signedIn(h, 'sam', 'SAM-1')
  const kid = { ...h.get('kid') }
  await h.merge('sam', 'kid')
  h.prisma.user.rows.push({ ...kid, providerType: 'stremio' })
  await h.merge('kid', 'sam')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('kid')))?.id, 'p-kid')
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
})

test('someone who has that server user’s sign-in from another merge: part of the household, and the profile that came alone isn’t theirs', async () => {
  // Third was added as the same server user, and is merged into Sam before Kid is.
  const h = household()
  signedIn(h, 'third', 'BB-1', 'aiostreams', 'http://home.test/jellyfin')
  await h.merge('sam', 'third')
  await h.merge('sam', 'kid')
  ownHousehold(h, 'sam')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true)
  assert.deepEqual([await shown(h, 'sam'), await read(h, 'sam')], [[], []])
  assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
})

test('Merge back keeps the profile’s sign-in when its person has none left', async () => {
  const h = household()
  h.get('kid').jellyfinToken = null
  await h.mergeBack()
  assert.deepEqual([h.prisma.jellyfinProfile.rows[0].token, h.prisma.jellyfinProfile.rows[0].needsPin], ['enc:p-kid', false])
})

test('a merge’s record that could not be read is read again', async () => {
  const h = household()
  await h.merge('sam', 'kid')
  const at = h.recordOf('kid')
  fs.renameSync(at, `${at}.away`)
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [])
  fs.renameSync(`${at}.away`, at)
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
})

test('an export of a household with profiles nobody was separated from asks for no empty id, which the database refuses', async () => {
  const h = household()
  h.profile('p-new', 'New', 'EE-4', null)
  await h.merge('sam', 'kid')
  const real = h.prisma.user.findMany
  h.prisma.user.findMany = async (q) => { if (q?.where?.id?.in?.some((id) => id == null)) throw new Error('Argument `in` is missing'); return real(q) }
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
})

test('a profile’s person merged into the main person: what someone else separated listed again is still tidied', async () => {
  const h = household()
  ownHousehold(h, 'teen')
  await h.merge('main', 'kid')
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
})

test('an older merge says itself which sign-ins came along: another server user’s counts too', async () => {
  const h = household()
  h.person('x', { ...APP.jellyfin, ...onceServerUser('CC-9') })
  await h.oldMerge('kid', 'x')
  await h.oldMerge('sam', 'kid')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true)
  // One merged into them on its own did not come along with the profile.
  const apart = household()
  apart.person('x', { ...APP.jellyfin, ...onceServerUser('CC-9') })
  await apart.oldMerge('sam', 'kid')
  await apart.oldMerge('sam', 'x')
  assert.equal(await jellyfinProfiles.profileOfPerson(apart.prisma, apart.get('sam')), null)
})

test('an older merge: a sign-in that may be the profile’s counts even when the record doesn’t list it', async () => {
  for (const id of [null, 'BB-1']) {
    const h = household()
    h.person('x', { ...APP.jellyfin, ...onceServerUser(id), jellyfinToken: 'enc:x' })
    await h.oldMerge('sam', 'kid')
    await h.oldMerge('sam', 'x')
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid')
  }
})

test('an older merge that brought a profile alone, then merged onward: the same answer whichever sign-in is read first', async () => {
  const h = household({ third: 'stremio' })
  signedIn(h, 'sam', 'SAM-1')
  ownHousehold(h, 'sam')
  await h.oldMerge('sam', 'kid')
  await h.merge('third', 'sam')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    // The older merge brought it alone, so it is not Third's, and Sam's own household is read whole.
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('third'), providerType: 'jellyfin', jellyfinUserId: 'SAM-1' }), null, `order ${i}`)
    assert.deepEqual(await read(h, 'third'), ['o-new', 'o-teen'], `order ${i}`)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'third'), false, `order ${i}`)
  }
})

test('someone who became both the main person and someone separated from them by merges reads only their own viewing', async () => {
  // Kid is still on the server, so that sign-in comes along: Sam, never on one, is that server user through it.
  const ways = [
    async (h) => { await h.merge('kid', 'main'); await h.merge('sam', 'kid') },
    async (h) => { await h.merge('sam', 'kid'); await h.merge('sam', 'main') },
    async (h) => { await h.merge('sam', 'main'); await h.merge('sam', 'kid') },
  ]
  for (const [i, way] of ways.entries()) {
    const h = household({ kid: 'jellyfin' })
    signedIn(h, 'kid', 'BB-1', 'aiostreams', 'http://home.test/jellyfin')
    Object.assign(h.get('main'), { ...APP.nuvio, jellyfinToken: null })
    Object.assign(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), { ownUserId: null, createdAt: day(2) })
    await way(h)
    await h.restart()
    assert.equal(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').ownerUserId, 'sam', `way ${i + 1}`)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true, `way ${i + 1}`)
    assert.deepEqual(await read(h, 'sam'), [], `way ${i + 1}`)
  }
})

test('an older merge of someone who was that server user too says nothing about a profile its own person brings later', async () => {
  const h = household({ kid: 'jellyfin' })
  h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
  signedIn(h, 'kid', 'CC-9')
  await h.oldMerge('sam', 'kid1')
  await h.merge('sam', 'kid')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    // Kid's own server sign-in came along with the profile, so it is Sam's.
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true, `order ${i}`)
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid', `order ${i}`)
  }
})

test('an older merge that brought that very server sign-in still says who they are when the profile comes by a later merge', async () => {
  const h = household({ sam: 'nuvio', kid: 'stremio' })
  Object.assign(h.get('sam'), { ...onceServerUser('S-0'), jellyfinServerUrl: 'http://other.test/jellyfin' })
  h.person('kid1', { ...APP.jellyfin, ...onceServerUser('BB-1') })
  await h.oldMerge('sam', 'kid1')
  await h.merge('sam', 'kid')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true, `order ${i}`)
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid', `order ${i}`)
  }
})

test('two people who were the same server user, one merged in before the update and one after: the newer merge’s list says who brought the profile', async () => {
  // The last: the profile's person signed in as another of the household's users since; the one before: the other was merged into them first.
  for (const [first, id] of [['sam', 'BB-1'], ['kid', 'BB-1'], ['sam', 'CC-9'], ['kid', 'CC-9']]) {
    const h = household()
    signedIn(h, 'sam', 'SAM-1')
    ownHousehold(h, 'sam')
    h.get('kid').jellyfinUserId = id
    h.person('kid1', { ...APP.stremio, ...onceServerUser('BB-1') })
    await h.oldMerge(first, 'kid1')
    await h.merge('sam', 'kid')
    for (let i = 0; i < 2; i++) {
      h.prisma.userProviderCredential.rows.reverse()
      assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], `${first} ${id} order ${i}`)
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false, `${first} ${id} order ${i}`)
    }
  }
})

test('an older merge whose record lists no sign-ins at all, or can’t be read: a server sign-in from another merge doesn’t break it', async () => {
  for (const spoil of [(at) => { const { movedCredentialIds, ...r } = JSON.parse(fs.readFileSync(at, 'utf8')); fs.writeFileSync(at, JSON.stringify(r)) }, (at) => fs.rmSync(at)]) {
    const h = household()
    h.person('x', { ...APP.jellyfin, ...onceServerUser('CC-9') })
    await h.oldMerge('sam', 'kid')
    spoil(h.recordOf('kid'))
    await h.oldMerge('sam', 'x')
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false)
  }
})

test('an older merge brought the profile to someone on another app, who is merged onward now: the newer merge’s list says who brought it', async () => {
  const h = household({ kid: 'stremio', sam: 'nuvio', third: 'jellyfin' })
  await h.oldMerge('sam', 'kid')
  await h.merge('third', 'sam')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], `order ${i}`)
  }
})

test('the same with the two apps the other way round, onward to someone with a household of their own', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  ownHousehold(h, 'sam')
  h.person('x', { ...APP.stremio })
  await h.oldMerge('x', 'kid')
  await h.merge('sam', 'x')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], `order ${i}`)
  }
})

test('the same, onward to another server user: the export names nobody and the new person keeps their own household', async () => {
  const h = household({ kid: 'stremio' })
  h.person('nu', APP.nuvio)
  signedIn(h, 'sam', 'CC-9')
  ownHousehold(h, 'sam')
  await h.oldMerge('nu', 'kid')
  await h.merge('sam', 'nu')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], `order ${i}`)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false, `order ${i}`)
  }
})

test('the same, onward to another user of the same configuration: no household row goes', async () => {
  const at = { jellyfinServerUrl: 'http://home.test/jellyfin/11111111-2222-3333-4444-555555555555' }
  const h = household({ kid: 'stremio' })
  Object.assign(h.get('main'), at)
  h.person('nu', APP.nuvio)
  Object.assign(signedIn(h, 'sam', 'CC-9'), at)
  ownHousehold(h, 'sam')
  await h.oldMerge('nu', 'kid')
  await h.merge('sam', 'nu')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false, `order ${i}`)
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0, `order ${i}`)
  }
  assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.id), OWN)
})

test('the same when the one in between is on a server of their own: the export names nobody', async () => {
  const h = household()
  signedIn(h, 'third', 'CC-9')
  await h.oldMerge('third', 'kid')
  await h.merge('sam', 'third')
  // Someone else has that server user’s own sign-in from an older merge: it says nothing about this person.
  h.prisma.userProviderCredential.rows.push({ id: 'c-else', userId: 'teen', providerType: 'jellyfin', jellyfinUserId: 'BB-1', origin: null, donorId: 'gone', createdAt: day(1) })
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], `order ${i}`)
  }
})

test('an older merge brought the server sign-in, a newer one the profile: the export names nobody', async () => {
  const h = household({ sam: 'stremio' })
  h.person('kid1', { ...APP.jellyfin, ...onceServerUser('BB-1') })
  await h.oldMerge('sam', 'kid1')
  await h.merge('sam', 'kid')
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true)
})

test('a profile separated again after the one who stayed was deleted and restored: whichever sign-in is read first, the server sign-in says who they are', async () => {
  for (const [first, second] of [['nuvio', 'jellyfin'], ['jellyfin', 'nuvio']]) {
    const h = household({ sam: 'stremio' })
    const on = (app) => ({ ...APP[app], ...onceServerUser('BB-1') })
    Object.assign(h.get('kid'), on(first))
    await h.merge('sam', 'kid')
    await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
    h.person('kid2', on(second))
    Object.assign(h.prisma.jellyfinProfile.rows[0], { ownUserId: 'kid2', skip: false })
    await h.merge('sam', 'kid2')
    for (let i = 0; i < 2; i++) {
      h.prisma.userProviderCredential.rows.reverse()
      assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid', `${first} order ${i}`)
    }
  }
})

test('an older merge that brought another server sign-in along lists the profile: they are part of the household by it, also with an older merge of the same server user added again', async () => {
  const h = household({ sam: 'nuvio' })
  h.person('kid1', { ...APP.stremio, ...onceServerUser('BB-1') })
  signedIn(h, 'kid', 'CC-9')
  await h.oldMerge('sam', 'kid1')
  await h.oldMerge('sam', 'kid')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid', `order ${i}`)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), true, `order ${i}`)
  }
})

test('an older merge of the same server user added again leaves the person who is that server user their profile: pauses, pictures and Remove from Activity stay theirs', async () => {
  const h = household()
  h.person('kid1', { ...APP.stremio, ...onceServerUser('BB-1') })
  signedIn(h, 'kid', 'BB-1')
  await h.oldMerge('kid', 'kid1')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('kid')))?.id, 'p-kid')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
})

test('someone who is that server user themselves: a profile a merge with a record brought stays apart, also where an older merge brought it first', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('x', { ...APP.stremio, stremioAuthKey: 'enc:x' })
  await h.oldMerge('x', 'kid')
  signedIn(h, 'sam', 'BB-1')
  await h.merge('sam', 'x')
  assert.equal(h.own()['p-kid'], 'sam')
  assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
})

test('an older merge brought the profile to someone who is another server user: not theirs, also where its record lists no profiles', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  await h.oldMerge('sam', 'kid')
  const { separatedProfileIds, ...record } = h.record('kid')
  fs.writeFileSync(h.recordOf('kid'), JSON.stringify(record))
  assert.equal(h.own()['p-kid'], 'sam')
  assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
})

test('an older record lists a profile for the person it was merged into, not for whoever they were merged into later', async () => {
  const h = household({ sam: 'stremio' })
  h.person('x', { ...APP.nuvio, nuvioUserId: 'nuv-x', ...onceServerUser('BB-1') })
  signedIn(h, 'kid', 'CC-9')
  await h.oldMerge('x', 'kid')
  await h.oldMerge('sam', 'x')
  const { separatedProfileIds, movedCredentialIds, ...record } = h.record('x')
  fs.writeFileSync(h.recordOf('x'), JSON.stringify(record))
  assert.equal(h.own()['p-kid'], 'sam')
  assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
})

test('two records list the profile, one with the server sign-in and one alone: the export names nobody', async () => {
  for (const [first, second] of [['nuvio', 'jellyfin'], ['jellyfin', 'nuvio']]) {
    const h = household({ sam: 'stremio' })
    const on = (app) => ({ ...APP[app], ...onceServerUser('BB-1') })
    Object.assign(h.get('kid'), on(first))
    await h.merge('sam', 'kid')
    await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
    h.person('kid2', on(second))
    Object.assign(h.prisma.jellyfinProfile.rows[0], { ownUserId: 'kid2', skip: false })
    await h.merge('sam', 'kid2')
    for (let i = 0; i < 2; i++) {
      h.prisma.userProviderCredential.rows.reverse()
      assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'], first + ' order ' + i)
    }
  }
})

test('two merges since the update list the profile, and the one who stayed signed in as someone else in between: the newer one says who they were', async () => {
  const at = { jellyfinServerUrl: 'http://home.test/jellyfin/99999999-2222-3333-4444-555555555555' }
  for (const [first, second] of [['nuvio', 'stremio'], ['stremio', 'nuvio']]) {
    const h = household()
    Object.assign(signedIn(h, 'sam', 'SAM-1'), at)
    ownHousehold(h, 'sam')
    const on = (app) => ({ ...APP[app], ...onceServerUser('BB-1') })
    Object.assign(h.get('kid'), on(first))
    await h.merge('sam', 'kid')
    // Sam was deleted and restored, the profile separated again, and Sam reconnected as another user of that server.
    h.get('sam').jellyfinUserId = 'SAM-2'
    h.person('kid2', on(second))
    Object.assign(h.prisma.jellyfinProfile.rows[0], { ownUserId: 'kid2', skip: false })
    await new Promise((r) => setTimeout(r, 5))
    await h.merge('sam', 'kid2')
    for (let i = 0; i < 2; i++) {
      h.prisma.userProviderCredential.rows.reverse()
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false, `${first} order ${i}`)
    }
  }
})

test('a newer record and an older one both list the profile: the newer one says who brought it, whichever sign-in is read first', async () => {
  const h = household({ sam: 'stremio' })
  signedIn(h, 'kid', 'CC-9')
  await h.oldMerge('sam', 'kid')
  // Sam was deleted and restored, and the profile separated again.
  await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
  h.person('kid2', { ...APP.nuvio, ...onceServerUser('BB-1') })
  Object.assign(h.prisma.jellyfinProfile.rows[0], { ownUserId: 'kid2', skip: false })
  await h.merge('sam', 'kid2')
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null, `order ${i}`)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false, `order ${i}`)
  }
})

test('two older merges of that server user, one of them their own sign-in back with them after an import: the profile is theirs whichever sign-in is read first', async () => {
  const h = household()
  signedIn(h, 'sam', 'SAM-1')
  h.prisma.jellyfinProfile.rows[0].ownUserId = 'sam'
  h.prisma.userProviderCredential.rows.push(
    { id: 'c-back', userId: 'sam', providerType: 'nuvio', jellyfinUserId: 'BB-1', origin: null, donorId: 'sam', createdAt: day(2) },
    { id: 'c-twin', userId: 'sam', providerType: 'stremio', jellyfinUserId: 'BB-1', origin: null, donorId: 'gone', createdAt: day(3) },
  )
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid', `order ${i}`)
  }
})

test('an import put the profile back after a merge brought it alone, and a merge with the server sign-in brought it again: the export names the survivor, as for any such merge', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), creds = h.prisma.userProviderCredential.rows, row = h.prisma.jellyfinProfile.rows[0]
  await h.merge('sam', 'kid')
  creds.at(-1).createdAt = day(5)
  h.person('kid2', { ...APP.jellyfin, ...onceServerUser('BB-1') })
  Object.assign(row, { ownUserId: 'kid2', skip: false, createdAt: day(6) })
  await h.merge('sam', 'kid2')
  creds.at(-1).createdAt = day(7)
  // The second time it was imported once more while merged: both merges are older than the row.
  for (const made of [day(6), day(8)]) for (let i = 0; i < 2; i++) {
    row.createdAt = made
    creds.reverse()
    assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], [], 'order ' + i)
  }
})

test('an import while merged made the profile row again, nobody’s: Undo merge still gives it back', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), row = h.prisma.jellyfinProfile.rows[0]
  await h.merge('sam', 'kid')
  Object.assign(row, { ownUserId: null, skip: false, createdAt: new Date(Date.now() + 100000) })
  await h.undo('sam')
  assert.equal(h.own()['p-kid'], 'kid')
})

test('the same server user added again and merged away: nobody reads the household list they left, and the undos give it back', async () => {
  const h = household({ kid: 'stremio', sam: 'stremio' })
  h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
  // Their own household check listed the household again.
  for (const [name, id] of [['Main', 'AA-0'], ['Teen', 'CC-2'], ['Mia', 'DD-4']]) h.prisma.jellyfinProfile.rows.push({ id: `p1-${name}`, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: id, name, token: `enc:${name}`, ownUserId: name === 'Main' ? 'main' : null, skip: false, createdAt: day(5) })
  h.profile('p-mia', 'Mia', 'DD-4', null)
  // Both merges are older than the update, with no restart in between.
  await h.merge('kid', 'kid1')
  const { separatedProfilesListed, survivorServerUser, leftProfileIds, ...record } = h.record('kid1')
  fs.writeFileSync(h.recordOf('kid1'), JSON.stringify(record))
  signedIn(h, 'kid', 'CC-9')
  await h.oldMerge('sam', 'kid')
  assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'sam'), [])
  assert.equal(h.prisma.jellyfinProfile.rows.some((p) => p.ownerUserId === 'sam'), false)
  // The main person is part of nobody's household for being on that list: who their server adds next is read.
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
  for (const who of ['sam', 'kid']) { await h.undo(who); await h.restart() }
  assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'sam'), [])
  assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === 'kid1').map((p) => p.name), ['Main', 'Teen', 'Mia'])
})

test('a household list that repeats nobody else\'s still goes along at the next start', async () => {
  const lists = (h, owner, made, names) => { for (const [name, id] of names) h.prisma.jellyfinProfile.rows.push({ id: `${owner}-${name}`, accountId: 'default', ownerUserId: owner, jellyfinUserId: id, name, token: `enc:${name}`, ownUserId: name === 'Main' ? 'main' : null, skip: false, createdAt: day(made) }) }
  const owners = (h, prefix) => [...new Set(h.prisma.jellyfinProfile.rows.filter((p) => p.id.startsWith(prefix)).map((p) => p.ownerUserId))]
  // The main person's own household, although someone in it has a list with the main person on it.
  const main = household({ kid: 'nuvio', sam: 'stremio' })
  lists(main, 'teen', 5, [['Main', 'AA-0'], ['Mia', 'DD-4']])
  main.profile('p-late', 'Late', 'EE-5', null, 9)
  Object.assign(main.get('main'), APP.nuvio)
  await main.merge('sam', 'main')
  await main.restart()
  assert.deepEqual(owners(main, 'p-'), ['sam'])
  // Someone no other list names, or who had their list first.
  for (const [id, made] of [['EE-5', 5], ['BB-1', 0]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.person('kid1', { ...onceServerUser(id), ...APP.nuvio })
    lists(h, 'kid1', made, [['Teen', 'CC-2'], ['Zoe', 'ZZ-9']])
    await h.merge('third', 'kid')
    await h.merge('sam', 'kid1')
    await h.restart()
    assert.deepEqual(owners(h, 'kid1-'), ['sam'], id)
  }
})

test('older merges all the way: a profile brought alone to someone on a server of their own, merged onward before the update, is not theirs', async () => {
  const h = household({ sam: 'stremio' })
  h.person('x', { ...APP.jellyfin, jellyfinServerKind: 'aiostreams', jellyfinServerUrl: 'http://home.test/jellyfin', jellyfinUserId: 'XX-1' })
  await h.oldMerge('x', 'kid')
  await h.oldMerge('sam', 'x')
  assert.deepEqual(h.record('x').separatedProfileIds, ['p-kid'])
  for (let i = 0; i < 2; i++) {
    h.prisma.userProviderCredential.rows.reverse()
    assert.equal(await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')), null)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'sam'), false)
  }
})

test('someone who is that server user themselves keeps the profile where an older record lists it', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('x', { ...APP.jellyfin, jellyfinServerKind: 'aiostreams', jellyfinServerUrl: 'http://home.test/jellyfin', jellyfinUserId: 'XX-1' })
  Object.assign(h.get('sam'), onceServerUser('BB-1'), { jellyfinToken: null })
  await h.oldMerge('x', 'kid')
  await h.oldMerge('sam', 'x')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('sam')))?.id, 'p-kid')
})

test('the household’s main person, on an app by now, with an older merge that lists the profile on an app sign-in: their household stays theirs', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('x', { ...APP.jellyfin, jellyfinUserId: 'XX-1' })
  Object.assign(h.get('kid'), { jellyfinUserId: 'CC-9' })
  Object.assign(h.get('main'), { ...APP.stremio, jellyfinToken: null })
  await h.oldMerge('kid', 'x')
  await h.oldMerge('main', 'kid')
  assert.deepEqual(h.record('kid').separatedProfileIds, ['p-kid'])
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
})

test('the kept person deleted and restored from the Trash: they still do not read the list that waits for the undo', async () => {
  for (const track of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.stremio })
    Object.assign(h.get('sam'), APP.jellyfin, { jellyfinUserId: 'SS-0' })
    for (const [name, id] of [['Teen', 'CC-2'], ['Mia', 'DD-4']]) h.prisma.jellyfinProfile.rows.push({ id: 'p1-' + name, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: id, name, token: 'enc:' + name, ownUserId: null, skip: false, createdAt: day(5) })
    await h.merge('sam', 'kid1')
    await h.merge('sam', 'kid')
    await h.restart()
    // The Trash keeps the sign-ins and lets the profile go; it can be tracked again on the household's card.
    await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'sam')
    if (track) h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').skip = false
    await h.restart()
    assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'sam'), [])
    await h.undo('sam'); await h.undo('sam')
    assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === 'kid1').map((p) => p.name), ['Teen', 'Mia'])
  }
})

test('the main person merged away with nobody having their list yet: someone separated from it is still part of it, whatever list they got since', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  Object.assign(h.get('main'), APP.nuvio)
  h.prisma.jellyfinProfile.rows.push({ id: 'k-teen', accountId: 'default', ownerUserId: 'kid', jellyfinUserId: 'CC-2', name: 'Teen', token: 'enc:t', ownUserId: null, skip: false, createdAt: day(6) })
  h.prisma.jellyfinProfile.rows.push({ id: 'k-main', accountId: 'default', ownerUserId: 'kid', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:m', ownUserId: null, skip: false, createdAt: day(6) })
  await h.merge('sam', 'main')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
})

test('a list that waits for the undo changes nothing for its people on the lists of someone who is still there, nor for anyone else on it', async () => {
  const h = household()
  const row = (id, ownerUserId, name, jellyfinUserId, ownUserId, made) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  // The main person is on the list that waits and on Third's, both from after their own. Whoever left the first was the same server user as Kid.
  h.prisma.userProviderCredential.rows.push({ id: 'c-gone', userId: 'kept', providerType: 'stremio', donorId: 'gone', jellyfinUserId: 'BB-1', origin: null, createdAt: day(5) })
  row('w-main', 'gone', 'Main', 'AA-0', 'main', 5)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
  row('t-main', 'third', 'Main', 'AA-0', 'main', 5)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  // Sam has no household from before that list, whoever else on it does: he is still part of it.
  row('w-sam', 'gone', 'Sam', 'EE-5', 'sam', 5)
  row('w-mia', 'gone', 'Mia', 'DD-4', null, 5)
  row('s-mia', 'sam', 'Mia', 'DD-4', null, 6)
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1)
  assert.equal(h.prisma.jellyfinProfile.rows.some((p) => p.id === 's-mia'), false)
})

test('someone separated from a household keeps being part of it while its main person is merged away, also with a household of their own from somewhere else that was there first', async () => {
  const h = household({ sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, name, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name, token: `enc:${id}`, ownUserId, skip: false, createdAt: day(made) })
  row('t-sue', 'teen', 'Sue', '55-1', null, 0)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  row('t-mia', 'teen', 'Mia', 'DD-4', null, 5)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'teen'), true)
  assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'teen')).map((p) => p.name), ['Sue'])
  // The same server user as Kid added again and merged away: the main person's household has them on it, so the list they left counts for nothing.
  const k = household({ sam: 'jellyfin' })
  k.person('kid1', { ...onceServerUser('bb1'), ...APP.stremio })
  k.prisma.jellyfinProfile.rows.push({ id: 'k-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:m', ownUserId: 'main', skip: false, createdAt: day(5) })
  await k.merge('sam', 'kid1')
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), false)
  // Next to another such list, only the sign-ins of whoever left each one count: any of them that says who they were.
  const signIns = k.prisma.userProviderCredential.rows
  k.prisma.jellyfinProfile.rows.push({ id: 'x-main', accountId: 'default', ownerUserId: 'someone', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:x', ownUserId: 'main', skip: false, createdAt: day(5) })
  signIns.push({ ...signIns[0], id: 'other', userId: 'third', donorId: 'someone', jellyfinUserId: '55-1' })
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), true)
  for (const [jellyfinUserId, part] of [['BB-1', false], [null, true]]) {
    signIns.push({ ...signIns[0], id: 'again', userId: 'fourth', donorId: 'someone', jellyfinUserId })
    assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), part)
    signIns.pop()
  }
})

test('the main person keeps reading who joined their household after a list that waits for the undo, and their profile is the one on the list of someone who is still there', async () => {
  const h = household(), rows = h.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, name, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  // Two lists that wait: Third is on the first, the main person on the second.
  row('v-third', 'gone', 'Third', 'EE-5', 'third', 5)
  row('w-main', 'left', 'Main', 'AA-0', 'main', 5)
  row('w-baby', 'left', 'Baby', 'QQ-7', null, 5)
  row('w-teen', 'left', 'Teen', 'CC-2', null, 5)
  row('m-baby', 'main', 'Baby', 'QQ-7', null, 6)
  assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'main')).map((p) => p.id), ['m-baby'])
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  row('t-main', 'third', 'Main', 'AA-0', 'main', 7)
  await h.merge('main', 'kid')
  assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, h.get('main')))?.id, 't-main')
})

test('the person of a profile merged away first: an import or the Trash leaves the profile without a name, and the list of the same server user added again still stays for the undo', async () => {
  for (const how of ['import', 'trash']) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), row = h.prisma.jellyfinProfile.rows[0]
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.stremio })
    h.prisma.jellyfinProfile.rows.push({ id: 'p1-Mia', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'DD-4', name: 'Mia', token: 'enc:Mia', ownUserId: null, skip: false, createdAt: day(5) })
    await h.merge('sam', 'kid')
    Object.assign(row, { ownUserId: null, skip: how === 'trash' })
    await h.merge('sam', 'kid1')
    await h.restart()
    assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'sam'), [], how)
    await h.undo('sam')
    assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'kid1')).map((p) => p.jellyfinUserId), ['DD-4'], how)
  }
})

test('two sign-ins name one person merged away twice: either says who they were, whichever is read first', async () => {
  for (const reversed of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), creds = h.prisma.userProviderCredential.rows
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.stremio })
    await h.merge('sam', 'kid1')
    creds.at(-1).createdAt = day(4)
    h.person('kid1', { ...onceServerUser('ZZ-9'), ...APP.nuvio })
    h.prisma.jellyfinProfile.rows.push({ id: 'p1-Mia', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'DD-4', name: 'Mia', token: 'enc:Mia', ownUserId: null, skip: false, createdAt: day(5) })
    await h.merge('sam', 'kid1')
    if (reversed) creds.reverse()
    await h.restart()
    assert.equal(h.prisma.jellyfinProfile.rows.at(-1).ownerUserId, 'kid1', String(reversed))
  }
})

test('no sign-in says who was merged away, as after an import that kept none: the list they left still stays for the undo where it repeats an older one', async () => {
  for (const [other, owner] of [['CC-2', 'kid1'], ['ZZ-9', 'sam']]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' })
    signedIn(h, 'sam', 'SS-1')
    h.person('kid1', { ...onceServerUser('BB-1'), jellyfinUserId: null, ...APP.stremio })
    h.profile('p-teen', 'Teen', 'CC-2', null)
    h.prisma.jellyfinProfile.rows.push({ id: 'p1-ann', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'XX-7', name: 'Ann', token: null, ownUserId: null, skip: false, createdAt: day(5) })
    h.prisma.jellyfinProfile.rows.push({ id: 'p1-teen', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: other, name: 'Teen', token: null, ownUserId: null, skip: false, createdAt: day(5) })
    h.prisma.jellyfinProfile.rows.push({ id: 'p1-new', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'YY-7', name: 'New', token: null, ownUserId: null, skip: false, createdAt: day(5) })
    await h.merge('sam', 'kid1')
    await h.merge('sam', 'kid')
    await h.restart()
    assert.equal(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p1-teen').ownerUserId, owner)
  }
})

test('no sign-in says who left a list, as after an import that kept none: whoever is on that list says whose household it repeats', async () => {
  // The same server user as Kid added again and merged away: their list has Teen on it as the main person's household does, so it counts for nothing.
  const k = household({ sam: 'jellyfin' }), rows = k.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, name, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name, token: `enc:${id}`, ownUserId, skip: false, createdAt: day(made) })
  k.person('kid1', { ...onceServerUser('BB-1'), jellyfinUserId: null, ...APP.stremio })
  row('k-main', 'kid1', 'Main', 'AA-0', 'main', 5)
  row('k-teen', 'kid1', 'Teen', 'cc2', null, 5)
  await k.merge('sam', 'kid1')
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), false)
  // With nobody of that household on it, it is another household's, whoever another such list has on it.
  rows.find((p) => p.id === 'k-teen').jellyfinUserId = 'ZZ-9'
  row('x-main', 'someone', 'Main', 'AA-0', 'main', 5)
  row('x-teen', 'someone', 'Teen', 'CC-2', null, 5)
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), true)
  rows.find((p) => p.id === 'k-teen').jellyfinUserId = 'CC-2'
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), false)
  // A sign-in that says who they were decides alone: the list they left is not asked.
  k.prisma.userProviderCredential.rows.find((c) => c.donorId === 'kid1').jellyfinUserId = '55-1'
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), true)
  // It says nothing for the other list, where still nobody is named.
  k.prisma.userProviderCredential.rows.find((c) => c.donorId === 'kid1').jellyfinUserId = 'BB-1'
  assert.equal(await jellyfinProfiles.isSeparatedMember(k.prisma, 'main'), false)
  // The main person merged away the same way: someone separated from their household stays part of it with an older household from somewhere else, and not with one that has the same people on it.
  const h = household({ sam: 'jellyfin' })
  h.prisma.jellyfinProfile.rows.push({ id: 't-sue', accountId: 'default', ownerUserId: 'teen', jellyfinUserId: '55-1', name: 'Sue', token: 'enc:t-sue', ownUserId: null, skip: false, createdAt: day(0) })
  Object.assign(h.get('main'), APP.nuvio, { jellyfinUserId: null })
  await h.merge('sam', 'main')
  assert.equal(h.prisma.userProviderCredential.rows.find((c) => c.donorId === 'main').jellyfinUserId, null)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'teen'), true)
  h.prisma.jellyfinProfile.rows.push({ id: 't-kid', accountId: 'default', ownerUserId: 'teen', jellyfinUserId: 'bb1', name: 'Kid', token: 'enc:t-kid', ownUserId: null, skip: false, createdAt: day(0) })
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'teen'), false)
})

test('the main person of the household merged away as well: the list of the same server user added again still stays for the undo, and theirs goes along', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' })
  signedIn(h, 'sam', 'SS-1')
  h.person('kid1', { ...onceServerUser('BB-1'), ...APP.stremio })
  for (const [id, jellyfinUserId] of [['p1-teen', 'CC-2'], ['p1-zoe', 'ZZ-9']]) h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId, name: id, token: null, ownUserId: null, skip: false, createdAt: day(5) })
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'kid1')
  await h.merge('sam', 'main')
  await h.restart()
  const owner = (id) => h.prisma.jellyfinProfile.rows.find((p) => p.id === id).ownerUserId
  assert.deepEqual([owner('p1-teen'), owner('p1-zoe'), owner('p-teen')], ['kid1', 'kid1', 'sam'])
})

test('a sign-in SlickSync made for a household server comes along at a merge: an export still leaves the person of a profile the merge brought alone out', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.prisma.userProviderCredential.rows.push({ id: 'c-made', userId: 'kid', providerType: 'jellyfin', jellyfinUserId: 'MADE-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) })
  await h.merge('sam', 'kid')
  assert.equal(h.prisma.userProviderCredential.rows.find((c) => c.id === 'c-made').userId, 'sam')
  assert.deepEqual([...await jellyfinProfiles.broughtByMerge(h.prisma, h.prisma.jellyfinProfile.rows)], ['p-kid'])
})

test('a list of the same household that someone separated from it got since makes no difference while its main person is merged away', async () => {
  const h = household({ sam: 'jellyfin' })
  for (const [name, id, own] of [['Main', 'AA-0', 'main'], ['Kid', 'BB-1', null]]) h.prisma.jellyfinProfile.rows.push({ id: `t-${name}`, accountId: 'default', ownerUserId: 'teen', jellyfinUserId: id, name, token: `enc:${name}`, ownUserId: own, skip: false, createdAt: day(5) })
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'teen'), true)
  assert.deepEqual(await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'teen'), [])
})

test('two lists wait for the undo and a sign-in names only one of those who left them: the other still repeats the household by who is on it', async () => {
  const h = household()
  const row = (owner, jellyfinUserId, ownUserId) => h.prisma.jellyfinProfile.rows.push({ id: `${owner}-${jellyfinUserId}`, accountId: 'default', ownerUserId: owner, jellyfinUserId, name: jellyfinUserId, token: 'enc:t', ownUserId, skip: false, createdAt: day(5) })
  for (const owner of ['named', 'unnamed']) { row(owner, 'AA-0', 'main'); row(owner, 'DD-4', null) }
  row('unnamed', 'CC-2', null)
  h.prisma.userProviderCredential.rows.push({ id: 'c-named', userId: 'sam', providerType: 'nuvio', donorId: 'named', jellyfinUserId: 'BB-1', origin: null, createdAt: day(5) })
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
})

test('a household of two, and no sign-in says who left a list: with only the main user on it the list is that household\'s', async () => {
  const uuid = '11111111-2222-3333-4444-555555555555', id = uuid.replace(/-/g, '')
  const h = household(), rows = h.prisma.jellyfinProfile.rows
  const row = (owner, jellyfinUserId, ownUserId, made) => rows.push({ id: `${owner}-${jellyfinUserId}`, accountId: 'default', ownerUserId: owner, jellyfinUserId, name: jellyfinUserId, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  Object.assign(h.get('main'), { jellyfinUserId: id, aioConfigId: uuid })
  row('gone', id, 'main', 5)
  row('main', 'QQ-7', null, 6)
  assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'main')).map((p) => p.id), ['main-QQ-7'])
  // Someone else on it, one more on it, or a list that names them as another server user: it can be another household's.
  h.get('main').jellyfinUserId = 'AA-0'
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  rows.find((p) => p.ownerUserId === 'gone').jellyfinUserId = 'AA-0'
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  rows.find((p) => p.ownerUserId === 'gone').jellyfinUserId = id
  Object.assign(h.get('main'), { jellyfinUserId: id })
  row('gone', 'ZZ-9', null, 5)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  rows.pop()
  rows.find((p) => p.ownerUserId === 'gone').jellyfinUserId = 'EE-5'
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
  // The main user is on a list like that themselves, and so is someone else it names as them.
  rows.find((p) => p.ownerUserId === 'gone').jellyfinUserId = id
  h.person('other', { ...APP.stremio })
  row('left', id, 'other', 5)
  row('other', 'RR-8', null, 1)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), false)
  row('other', id, null, 6)
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'other'), true)
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1)
  // A sign-in that names whoever left it says they were on another household.
  h.prisma.userProviderCredential.rows.push({ id: 'c-gone', userId: 'sam', providerType: 'nuvio', donorId: 'gone', jellyfinUserId: 'EE-5', origin: null, createdAt: day(5) })
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'main'), true)
})

test('no sign-in says who was merged away and their list shares nobody with an older one: it still stays for the undo with the person on it whose household the older one is', async () => {
  // A household of two, one more on the list nobody else has, no server sign-in kept for the main person either, the main person merged away as well,
  // also by a merge of the version before, which left their profile on the list with them.
  // It goes along with nobody on it who has a household, with theirs made later or on another account, and where a sign-in says who left it.
  const cases = [
    [null, ['aa0'], 'kid1'],
    [null, ['XX-7', 'aa0'], 'kid1'],
    [null, ['aa0', 'XX-7'], 'kid1'],
    [null, ['aa0'], 'kid1', (h) => { h.get('main').jellyfinUserId = null }],
    [null, ['aa0'], 'kid1', (h) => { Object.assign(h.get('main'), APP.nuvio) }, ['third', 'main']],
    [null, ['aa0'], 'kid1', (h) => { Object.assign(h.get('main'), APP.nuvio) }, ['third', 'main'], (rows) => { rows.find((p) => p.id === 'p1-aa0').ownUserId = 'main' }],
    [null, ['XX-7'], 'sam'],
    [null, ['aa0'], 'sam', (h) => { h.prisma.jellyfinProfile.rows[0].createdAt = day(6) }],
    [null, ['aa0'], 'sam', (h) => { h.prisma.jellyfinProfile.rows.at(-1).accountId = 'other' }],
    ['QQ-1', ['aa0'], 'sam'],
  ]
  for (const [i, [was, listed, owner, change, alsoMerged = ['sam', 'kid'], after]] of cases.entries()) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    signedIn(h, 'sam', 'SS-1')
    rows.splice(rows.findIndex((p) => p.id === 'p-teen'), 1)
    h.person('kid1', { ...onceServerUser('BB-1'), jellyfinUserId: was, ...APP.stremio })
    for (const id of listed) rows.push({ id: `p1-${id}`, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: id, name: id, token: null, ownUserId: id === 'aa0' ? 'main' : null, skip: false, createdAt: day(5) })
    if (change) change(h)
    await h.merge('sam', 'kid1')
    await h.merge(...alsoMerged)
    if (after) after(rows)
    await h.restart()
    assert.equal(rows.find((p) => p.id === `p1-${listed.at(-1)}`).ownerUserId, owner, `case ${i}`)
  }
})

test('Undo merge never touches a row of another account that an import gave the same id', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), row = h.prisma.jellyfinProfile.rows[0]
  await h.merge('sam', 'kid')
  Object.assign(row, { accountId: 'other', ownUserId: null, skip: false, createdAt: new Date(Date.now() + 100000) })
  await h.undo('sam')
  assert.equal(row.ownUserId, null)
})

test('the list of the same server user added again stays for the undo however the server wrote their id', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' })
  h.person('kid1', { ...onceServerUser('bb1'), ...APP.stremio })
  h.prisma.jellyfinProfile.rows.push({ id: 'p1-Mia', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'DD-4', name: 'Mia', token: 'enc:Mia', ownUserId: null, skip: false, createdAt: day(5) })
  await h.merge('sam', 'kid1')
  await h.restart()
  assert.equal(h.prisma.jellyfinProfile.rows.at(-1).ownerUserId, 'kid1')
})

test('a profile on a list in another account makes no list here a repeat: it still goes along at the next start', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('kid1', { ...onceServerUser('EE-5'), ...APP.nuvio })
  const row = (id, accountId, ownerUserId, name, jellyfinUserId, made) => h.prisma.jellyfinProfile.rows.push({ id, accountId, ownerUserId, jellyfinUserId, name, token: 'enc:t', ownUserId: null, skip: false, createdAt: day(made) })
  row('o-them', 'other', 'elsewhere', 'Them', 'EE-5', 0)
  row('p1-Zoe', 'default', 'kid1', 'Zoe', 'ZZ-9', 5)
  await h.merge('sam', 'kid1')
  await h.restart()
  assert.equal(h.prisma.jellyfinProfile.rows.at(-1).ownerUserId, 'sam')
  assert.equal(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'o-them').ownerUserId, 'elsewhere')
})

test('the main person merged away from an app, a restart, and the undo: their household is theirs again as old as it was, and stays theirs once they sign in again', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  row('p-mia', 'main', 'DD-4', null, 1)
  row('p1-main', 'kid1', 'AA-0', 'main', 5)
  row('p1-mia', 'kid1', 'DD-4', null, 5)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  const theirs = (id) => h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === id).map((p) => p.id)
  assert.deepEqual(theirs('sam'), ['p-kid', 'p-teen', 'p-mia'])
  await h.undo('sam')
  assert.deepEqual([theirs('sam'), theirs('main')], [[], ['p-kid', 'p-teen', 'p-mia']])
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.deepEqual(theirs('main'), ['p-kid', 'p-teen', 'p-mia'])
})

test('the undo leaves a household row alone that is on another account by now', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  const rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(rows.find((p) => p.id === 'p-kid'), { accountId: 'other', ownerUserId: 'someone' })
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.accountId, p.ownerUserId]), [['p-kid', 'other', 'someone'], ['p-teen', 'default', 'main']])
})

test('two households of two, and no sign-in says who left either list: each main user has their own household, whichever list is read first and however their id is written', async () => {
  const h = household(), rows = h.prisma.jellyfinProfile.rows
  const uuids = ['11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']
  const row = (owner, jellyfinUserId, ownUserId, made) => rows.push({ id: `${owner}-${jellyfinUserId}`, accountId: 'default', ownerUserId: owner, jellyfinUserId, name: jellyfinUserId, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  const member = (id) => jellyfinProfiles.isSeparatedMember(h.prisma, id)
  h.person('other', { ...onceServerUser('') })
  for (const [i, id] of ['main', 'other'].entries()) Object.assign(h.get(id), { providerType: 'jellyfin', jellyfinUserId: uuids[i].replace(/-/g, ''), aioConfigId: uuids[i] })
  row('gone', uuids[0].toUpperCase(), 'main', 5)
  row('left', uuids[1].toUpperCase(), 'other', 5)
  // Without a household of their own, or with one made since, they are part of the one they are listed in.
  assert.deepEqual([await member('main'), await member('other')], [false, true])
  row('other', 'RR-8', null, 6)
  assert.deepEqual([await member('main'), await member('other')], [false, true])
  rows.at(-1).createdAt = day(1)
  assert.deepEqual([await member('main'), await member('other')], [false, false])
  // Whoever joined either household since stays on it, also in the look at everybody at once.
  row('main', 'QQ-7', 'gone', 7)
  row('other', 'QQ-8', 'left', 7)
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  row('left2', uuids[0], 'main', 5)
  assert.equal(await member('main'), false)
  // One more on one of the two lists they are on: that one can be another household's.
  row('left2', 'ZZ-9', null, 5)
  assert.equal(await member('main'), true)
})

test('a person with an older household on somebody else’s list says nothing about a list that was left: it still goes along at the next start', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.person('kid1', { ...onceServerUser(null), ...APP.stremio })
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: null, ownUserId, skip: false, createdAt: day(made) })
  row('p1-new', 'kid1', 'XX-7', null, 5)
  row('t-main', 'third', 'AA-0', 'main', 6)
  await h.merge('sam', 'kid1')
  await h.restart()
  assert.equal(rows.find((p) => p.id === 'p1-new').ownerUserId, 'sam')
})

test('an older merge of the main person from an app, a restart, and the undo: whoever was never on a server gives their household back with their profile', async () => {
  const cases = {
    'their household, which stays theirs once the profile is': [{}, 'main', ['p-kid', 'p-teen']],
    'the survivor was on a server once: it can be their own': [{ before: (h) => Object.assign(h.get('sam'), { jellyfinUserId: 'SS-1' }) }, 'sam', ['p-kid', 'p-teen']],
    'nobody has the main person on a list: nothing says whose it is': [{ alone: true }, 'sam', ['p-kid', 'p-teen']],
    'a row of theirs that waited for them stays, and the other copy too': [{ after: (h) => h.prisma.jellyfinProfile.rows.push({ ...h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), id: 'p-teen2', ownerUserId: 'main' }) }, 'main', ['p-kid', 'p-teen2']],
    'a row that is on another account by now': [{ after: (h) => Object.assign(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen'), { accountId: 'other' }) }, 'main', ['p-kid']],
  }
  for (const [name, [{ before, alone, after }, owner, theirs]] of Object.entries(cases)) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    before?.(h)
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    if (!alone) rows.push({ id: 'p1-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:t', ownUserId: 'main', skip: false, createdAt: day(5) })
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('sam', 'main')
    assert.equal(rows.find((p) => p.id === 'p-teen').ownerUserId, 'sam', name)
    after?.(h)
    await h.undo('sam')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === owner).map((p) => p.id), theirs, name)
  }
})

test('an older merge into someone who holds a household the donor is on: the undo leaves the household where it is', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  for (const p of rows) p.ownerUserId = 'sam'
  await h.oldMerge('sam', 'kid')
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.ownUserId]), [['p-kid', 'sam', 'kid'], ['p-teen', 'sam', 'teen']])
})

test('an older merge undone first while the list of the same server user added again waits: the list still waits', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  rows.splice(1)
  h.person('kid1', { ...onceServerUser(null), ...APP.stremio })
  h.person('tom', APP.stremio)
  rows.push({ id: 'p1-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:t', ownUserId: 'main', skip: false, createdAt: day(5) })
  Object.assign(h.get('main'), APP.nuvio)
  Object.assign(h.get('sam'), APP.nuvio)
  await h.oldMerge('tom', 'main')
  await h.oldMerge('sam', 'kid1')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.ownUserId]), [['p-kid', 'tom', 'kid'], ['p1-main', 'kid1', 'tom']])
  await h.undo('tom')
  await h.restart()
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.ownUserId]), [['p-kid', 'main', 'kid'], ['p1-main', 'kid1', 'main']])
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.ownUserId]), [['p-kid', 'main', 'kid'], ['p1-main', 'kid1', 'main']])
})

test('an older merge undone where a merge undone before may have left a household: only what is surely theirs comes back', async () => {
  // With such a merge on record: who is on a list with their profile (Teen on one, Mia on another), and whose list that is (Kid). Without one: all they hold.
  const sure = ['p-kid', 'p-teen', 'p-mia'], all = [...sure, 'p-zoe'], { readdirSync } = fs
  const cases = {
    'someone else was merged into them and taken out again: what that left stays': [async (h) => { await h.oldMerge('sam', 'ned'); await h.undo('sam') }, sure, ['p-zoe', 'n-new', 'n-main']],
    'someone merged into them since had such a merge of their own': [async (h) => { neverServerUser(h.get('third')); await h.oldMerge('third', 'ned'); await h.undo('third'); await h.oldMerge('sam', 'third') }, sure, ['p-zoe', 'n-new', 'n-main']],
    'the folder of the records cannot be listed': [async () => { fs.readdirSync = (f, ...a) => { if (/merges$/.test(String(f))) throw new Error('EACCES'); return readdirSync(f, ...a) } }, sure, ['p-zoe']],
    'a record of an undone merge that cannot be read': [async () => { fs.mkdirSync(path.join(dataDir, 'backup', 'merges'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'backup', 'merges', 'merge-x.json.undone'), '{') }, sure, ['p-zoe']],
    'a record of a merge that still stands and cannot be read is no sign of it': [async () => { fs.mkdirSync(path.join(dataDir, 'backup', 'merges'), { recursive: true }); fs.writeFileSync(path.join(dataDir, 'backup', 'merges', 'merge-x.json'), '{') }, all, []],
    'their own merge into them, undone before, is no such merge': [async (h) => { Object.assign(h.get('main'), APP.nuvio); await h.oldMerge('sam', 'main'); await h.undo('sam') }, all, []],
    'what a merge into themselves, undone before, had left with them comes back with the rest': [async (h) => { await h.oldMerge('main', 'ned'); await h.undo('main') }, [...all, 'n-new', 'n-main'], []],
    'a merge into them that still stands is no sign of it': [async (h) => { neverServerUser(h.get('third')); await h.oldMerge('sam', 'third') }, all, []],
  }
  for (const [name, [before, theirs, stays]] of Object.entries(cases)) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
    // Kid1 is the server user of the profile Kid, written as a sign-in keeps it; Zoe joined the household after his list was made.
    h.person('kid1', { ...onceServerUser('bb1'), providerType: 'jellyfin' })
    h.person('ned', { ...onceServerUser('NN-0'), ...APP.nuvio })
    h.person('pat', { ...onceServerUser('PP-5'), providerType: 'jellyfin' })
    row('p-mia', 'main', 'MM-4', null, 1)
    row('p-zoe', 'main', 'ZZ-3', null, 6)
    row('p1-main', 'kid1', 'AA-0', 'main', 5)
    row('p1-teen', 'kid1', 'CC-2', null, 5)
    row('p2-main', 'pat', 'AA-0', 'main', 5)
    row('p2-mia', 'pat', 'MM-4', null, 5)
    // Ned's household, with a row for the main user's own server user on it.
    row('n-new', 'ned', 'XX-9', null, 1)
    row('n-main', 'ned', 'AA-0', null, 1)
    await before(h)
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('sam', 'main')
    assert.equal(rows.find((p) => p.id === 'p-teen').ownerUserId, 'sam', name)
    await h.undo('sam')
    fs.readdirSync = readdirSync
    const of = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => p.id).sort()
    assert.deepEqual([rows.filter((p) => p.jellyfinUserId === 'AA-0' && p.ownUserId).map((p) => p.ownUserId), of('main'), of('sam')], [['main', 'main'], [...theirs].sort(), [...stays].sort()], name)
  }
})

test('the survivor turned a handed-on profile off meanwhile: the undo gives it back on, as it was', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  rows.at(-1).skip = true
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  await jellyfinProfiles.setTracked(h.prisma, rows.find((p) => p.id === 'p-mia'), false)
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.skip]), [['p-kid', 'main', false], ['p-teen', 'main', false], ['p-mia', 'main', false], ['p-zoe', 'main', true]])
})

test('the survivor signed in to that household meanwhile: after the undo they keep their own list, as they set it', async () => {
  for (const as of ['AA-0', 'DD-4', 'QQ-9']) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('sam', 'main')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser(as), providerType: 'jellyfin', stremioAuthKey: null })
    rows.find((p) => p.id === 'p-zoe').skip = true
    await h.undo('sam')
    const list = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => [p.name, p.ownUserId, p.skip])
    assert.deepEqual(list('main'), [['Kid', 'kid', false], ['Teen', 'teen', false], ['Mia', null, false], ['Zoe', null, false]], as)
    assert.deepEqual(list('sam'), as === 'QQ-9' ? [] : [['Kid', 'kid', false], ['Teen', 'teen', false], ...(as === 'DD-4' ? [] : [['Mia', null, false]]), ['Zoe', null, true]], as)
  }
})

test('the survivor signed in to that household and moved on to an app: their own list stays theirs all the same', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'stremio' })
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId, p.ownUserId]), [['Kid', 'main', 'kid'], ['Teen', 'main', 'teen'], ['Kid', 'sam', 'kid'], ['Teen', 'sam', 'teen']])
})

test('the undo turns on only what the donor read, and copies only what the survivor holds here', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  for (const [id, user] of [['p-mia', 'DD-4'], ['p-zoe', 'EE-5'], ['p-ann', 'FF-6']]) h.profile(id, id, user, null)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
  const row = (id) => rows.find((p) => p.id === id)
  // A separated profile whose person was deleted is off; one row is on another account by now, one with someone else.
  Object.assign(row('p-teen'), { ownUserId: null, skip: true })
  h.prisma.trashItem.rows.push({ id: 'gone-teen', accountId: 'default', kind: 'user', label: 'teen', payload: JSON.stringify({ user: h.get('teen') }) })
  h.prisma.user.rows.splice(h.prisma.user.rows.indexOf(h.get('teen')), 1)
  Object.assign(row('p-mia'), { accountId: 'other', skip: true })
  Object.assign(row('p-ann'), { ownerUserId: 'third' })
  await h.undo('sam')
  assert.deepEqual([row('p-mia').ownerUserId, row('p-mia').skip], ['sam', true])
  assert.deepEqual([row('p-teen').ownerUserId, row('p-teen').skip], ['main', true])
  assert.deepEqual(rows.slice(5).map((p) => [p.name, p.ownerUserId]), [['Kid', 'sam'], ['Teen', 'sam'], ['p-zoe', 'sam']])
})

test('nobody has a server user on file, as after an import that kept none: the survivor gets no list of their own from the undo', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), { ...APP.nuvio, jellyfinUserId: null })
  await h.merge('sam', 'main')
  await h.restart()
  assert.deepEqual(rows.map((p) => p.ownerUserId), ['sam', 'sam'])
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => p.ownerUserId), ['main', 'main'])
})

test('a record that lists the rows left but not which were read: the undo gives them back and turns nothing on', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  rows.push({ id: 's-off', accountId: 'default', ownerUserId: 'third', jellyfinUserId: 'TT-7', name: 'Off', token: 'enc:t', needsPin: false, skip: true, ownUserId: null, createdAt: day(1) })
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  await jellyfinProfiles.setTracked(h.prisma, rows.find((p) => p.id === 'p-mia'), false)
  const record = h.record('main')
  delete record.leftTrackedIds
  fs.writeFileSync(h.recordOf('main'), JSON.stringify(record))
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId, p.skip]), [['p-kid', 'main', false], ['p-teen', 'main', false], ['p-mia', 'main', true], ['s-off', 'third', true]])
})

test('an older merge whose survivor turned a profile off meanwhile: its record does not say what was read, and the household comes back on', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  rows.at(-1).skip = true
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  rows.push({ id: 'p1-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:t', ownUserId: 'main', skip: false, createdAt: day(5) })
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  await jellyfinProfiles.setTracked(h.prisma, rows.find((p) => p.id === 'p-mia'), false)
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => [p.id, p.skip]), [['p-kid', false], ['p-teen', false], ['p-mia', true], ['p-zoe', true]])
  await h.undo('sam')
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'main').map((p) => [p.id, p.skip]), [['p-kid', false], ['p-teen', false], ['p-mia', false], ['p-zoe', false]])
})

test('the list a survivor keeps from the undo names a person only where no merge that still stands may have put the name there', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows, signIns = h.prisma.userProviderCredential
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  h.person('mia', APP.nuvio)
  Object.assign(h.get('main'), APP.nuvio)
  // Kid was merged into someone before: the row names them since, and that merge's record lists the row.
  await h.merge('third', 'kid')
  await h.merge('sam', 'main')
  await h.restart()
  assert.deepEqual(rows.map((p) => [p.ownerUserId, p.ownUserId]), [['sam', 'third'], ['sam', 'teen'], ['sam', null], ['sam', null]])
  // The survivor signs in to that household and separates Mia; Teen has a sign-in that is no merge.
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  rows.find((p) => p.id === 'p-mia').ownUserId = 'mia'
  signIns.rows.push({ id: 'c-made', userId: 'teen', providerType: 'jellyfin', jellyfinUserId: 'MADE-1', origin: 'jellyfin-server:1', donorId: null, createdAt: day(1) })
  const real = signIns.findMany
  signIns.findMany = async (q) => { if (q?.where?.userId?.in?.some((id) => id == null)) throw new Error('Argument `in` is missing'); return real(q) }
  await h.undo('sam')
  signIns.findMany = real
  const list = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => [p.name, p.ownUserId])
  assert.deepEqual(list('main'), [['Kid', 'third'], ['Teen', 'teen'], ['Zoe', null], ['Mia', null]])
  assert.deepEqual(list('sam'), [['Mia', 'mia'], ['Teen', 'teen'], ['Zoe', null]])
  // The undo of the earlier merge then leaves nobody named for the one it brings back.
  await h.undo('third')
  assert.deepEqual(rows.filter((p) => p.ownUserId === 'third'), [])
})

test('a household waits for the undo with whoever was merged in, and the person kept is on a list made after it: they are part of nobody’s, and run one of their own once they sign in', async () => {
  // the merged-away main person’s list was there first, or it wasn’t
  for (const [made, member, old] of [[1, false], [1, false, true], [5, true], [7, true]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, day_) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(day_) })
    for (const id of ['kid1', 'lia']) h.person(id, { ...onceServerUser(id), providerType: 'jellyfin' })
    h.person('tom', APP.stremio)
    h.person('lee', APP.nuvio)
    row('s-bob', 'sam', 'SS-1', null, 0)
    row('p1-main', 'kid1', 'AA-0', 'main', 5)
    row('p1-mia', 'kid1', 'DD-4', null, 5)
    row('p1-teen', 'kid1', 'CC-2', null, 5)
    for (const p of h.prisma.jellyfinProfile.rows) if (p.ownerUserId === 'main') p.createdAt = day(made)
    // A public import keeps no server sign-in for whoever is on another app, and Kid on the list is with Sam, whose own household is older: it waits.
    neverServerUser(h.get('kid'))
    Object.assign(neverServerUser(h.get('main')), APP.nuvio)
    await h.merge('sam', 'kid')
    await h[old ? 'oldMerge' : 'merge']('tom', 'main')
    await h.restart()
    assert.equal(h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').ownerUserId, 'main')
    // Signed in there as the main user, or as anyone else.
    for (const id of ['AA-0', 'DD-4']) {
      Object.assign(h.get('tom'), { ...onceServerUser(id), providerType: 'jellyfin' })
      assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), member, `${made} ${id}`)
    }
    // Their own sign-in still says which server user they are, where no record says a merge brought the profile.
    assert.equal((await jellyfinProfiles.profileOfPerson(h.prisma, { ...h.get('tom'), jellyfinUserId: 'AA-0' }))?.id, old ? 'p1-main' : undefined)
    // The main person back while the merge stands, as after an import: that household is theirs, not one that waits.
    h.person('main', APP.nuvio)
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), true, `back, ${made}`)
    h.prisma.user.rows.pop()
    if (member) continue
    row('t-mia', 'tom', 'DD-4', null, 9)
    // Somebody else on that later list, also with someone merged in, has nothing that waits: theirs is the repeat.
    await h.merge('lia', 'lee')
    row('p1-lia', 'kid1', 'lia', 'lia', 5)
    row('l-mia', 'lia', 'DD-4', null, 9)
    assert.deepEqual((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'tom')).map((p) => p.id), ['t-mia'])
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1)
    assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => ['tom', 'lia'].includes(p.ownerUserId)).map((p) => p.id), ['t-mia'])
  }
  // On that very household's list, separated after the others on it: they are part of it.
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  Object.assign(h.get('main'), APP.stremio)
  h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-kid').createdAt = day(5)
  await h.merge('kid', 'main')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
  // Signed in since as somebody else there, too.
  h.get('kid').jellyfinUserId = 'AA-0'
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'kid'), true)
})

test('a household waits for the undo with whoever was merged in: the person kept is still part of another household that lists them, and of the same one where they were on that list before the merge', async () => {
  for (const older of [false, true]) {
    // Somebody else's household on another server, made after the main person's: nobody of the waiting one is on it.
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, day_) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(day_) })
    h.person('lou', { ...onceServerUser('LL-0'), providerType: 'jellyfin' })
    h.person('bob', { ...onceServerUser('LL-1'), providerType: 'jellyfin' })
    row('l-bob', 'lou', 'LL-1', 'bob', 5)
    row('l-sue', 'lou', 'LL-2', null, 5)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('bob', 'main')
    // A record from before the update doesn't say who the person kept was.
    if (older) { const { separatedProfilesListed, survivorServerUser, leftProfileIds, leftTrackedIds, ...record } = h.record('main'); fs.writeFileSync(h.recordOf('main'), JSON.stringify(record)) }
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'bob'), true, `older ${older}`)
    // Another list there that does repeat the waiting one is not the one they are on.
    row('p1-teen', 'third', 'CC-2', null, 5)
    row('t-sam', 'third', 'EE-5', 'sam', 5)
    assert.equal((await jellyfinProfiles.trackedProfiles(h.prisma, (v) => v, 'third')).length, 1)
    row('b-sue', 'bob', 'LL-2', null, 9)
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1, `${older}, tidied`)
    // Nor does an owner no server user is known for make it the same one.
    h.get('lou').jellyfinUserId = null
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'bob'), true, `${older}, unnamed`)
    // Signed in since as someone on a later list of the waiting household, with only its owner in both.
    h.get('lou').jellyfinUserId = 'dd4'
    h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen').jellyfinUserId = 'DD-4'
    Object.assign(h.get('bob'), { jellyfinUserId: 'AA-0' })
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'bob'), false, `${older}, the same household`)
  }
  // On a later list of the very household before the merge, as that server user still: they are part of it, until they sign in as someone else there.
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  h.person('mia', { ...onceServerUser('DD-4'), providerType: 'jellyfin' })
  h.prisma.jellyfinProfile.rows.push({ id: 'p1-mia', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'DD-4', name: 'Mia', token: 'enc:t', ownUserId: 'mia', skip: false, createdAt: day(5) })
  h.prisma.jellyfinProfile.rows.push({ id: 'p1-teen', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-teen').jellyfinUserId, name: 'Teen', token: 'enc:t', ownUserId: null, skip: false, createdAt: day(5) })
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('mia', 'main')
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'mia'), true)
  h.get('mia').jellyfinUserId = 'AA-0'
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'mia'), false)
})

test('a household waits for the undo with whoever was merged in: one user of it older than the later list is enough, and one of two merged in back again leaves the other’s waiting', async () => {
  for (const [first, second] of [[1, 7], [7, 1]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    h.person('tom', APP.stremio)
    h.person('lee', { ...APP.nuvio })
    const rows = h.prisma.jellyfinProfile.rows
    rows.find((p) => p.id === 'p-kid').createdAt = day(first)
    rows.find((p) => p.id === 'p-teen').createdAt = day(second)
    const row = (id, jellyfinUserId, ownUserId) => rows.push({ id, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(5) })
    row('p1-main', 'AA-0', 'main')
    row('p1-teen', 'CC-2', null)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('tom', 'main')
    Object.assign(h.get('tom'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), false, `${first}`)
    // Lee, merged in as well, is back, as after an import.
    h.prisma.userProviderCredential.rows.push({ ...h.prisma.userProviderCredential.rows[0], id: 'c-lee', providerType: 'stremio', donorId: 'lee', mergeArchivePath: null })
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), false, `${first}, lee back`)
  }
})

test('a household waits for the undo with whoever was merged in: a merge that brought the later list’s profile makes the person kept no part of it, also where they were that same server user before', async () => {
  // Tom was that server user too, or nobody a record from before the update could name.
  for (const older of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    h.person('tom', older ? APP.stremio : { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, day_) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(day_) })
    row('p1-main', 'kid1', 'AA-0', 'main', 5)
    row('p1-teen', 'kid1', 'CC-2', null, 5)
    Object.assign(h.get('main'), APP.nuvio)
    if (older) neverServerUser(h.get('main'))
    await h[older ? 'oldMerge' : 'merge']('tom', 'main')
    if (older) await h.restart()
    else assert.deepEqual([h.record('main').survivorServerUser, h.record('main').separatedProfileIds], ['AA-0', ['p1-main']])
    if (older) h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === 'tom').forEach((p) => { p.ownerUserId = 'main' })
    assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), false, `older ${older}`)
    // Somebody else on that list, signed in there after a merge that left no household: what waits with Tom is not theirs.
    h.person('lia', APP.stremio)
    h.person('lee', APP.nuvio)
    await h.merge('lia', 'lee')
    Object.assign(h.get('lia'), { ...onceServerUser('EE-5'), providerType: 'jellyfin' })
    row('p1-lia', 'kid1', 'EE-5', 'lia', 6)
    row('l-teen', 'lia', 'CC-2', null, 9)
    row('t-teen', 'tom', 'CC-2', null, 9)
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 1)
    assert.deepEqual(h.prisma.jellyfinProfile.rows.filter((p) => ['tom', 'lia'].includes(p.ownerUserId)).map((p) => p.id), ['t-teen'])
  }
})

test('a household of two waits for the undo with whoever was merged in, next to the list of the same server user added again: the two share nobody, and the merge that brought the profile says they are one household', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' })
  h.prisma.jellyfinProfile.rows.splice(h.prisma.jellyfinProfile.rows.findIndex((p) => p.id === 'p-teen'), 1)
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  h.person('tom', APP.stremio)
  h.prisma.jellyfinProfile.rows.push({ id: 'p1-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:t', ownUserId: 'main', skip: false, createdAt: day(5) })
  Object.assign(h.get('kid1'), APP.nuvio)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'kid1')
  await h.merge('tom', 'main')
  Object.assign(h.get('tom'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
  assert.equal(await jellyfinProfiles.isSeparatedMember(h.prisma, 'tom'), false)
})

test('an older merge undone where a merge undone before may have left a household: who left a list, or has it from a merge, is of the household too', async () => {
  // Kid1 is the server user of the profile Kid and was merged away as well: his list waits under his id, or went along to Third.
  for (const holder of ['kid1', 'third']) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
    h.person('kid1', { ...onceServerUser('bb1'), ...APP.stremio })
    h.person('ned', { ...onceServerUser('NN-0'), ...APP.nuvio })
    row('p1-main', 'kid1', 'AA-0', 'main', 5)
    row('p1-teen', 'kid1', 'CC-2', null, 5)
    row('n-new', 'ned', 'XX-9', null, 1)
    await h.oldMerge('sam', 'ned')
    await h.undo('sam')
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('third', 'kid1')
    await h.oldMerge('sam', 'main')
    // A start on the version before hands it on.
    for (const p of rows) if (p.ownerUserId === 'kid1') p.ownerUserId = holder
    // A sign-in SlickSync made says nothing: it is for another server.
    h.prisma.userProviderCredential.rows.push({ id: 'made', userId: 'third', providerType: 'jellyfin', origin: 'jellyfin-server:s', donorId: null, jellyfinUserId: 'XX-9', createdAt: day(1) })
    await h.undo('sam')
    const of = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => p.id).sort()
    assert.deepEqual([of('main'), of('sam')], [['p-kid', 'p-teen'], ['n-new']], holder)
  }
})

test('an older merge undone where someone who was never on a server had been merged in and taken out before: all of the household comes back', async () => {
  const run = async (before) => {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    h.person('ned', APP.nuvio)
    h.person('pat', { ...onceServerUser('PP-5'), ...APP.stremio })
    row('p-zoe', 'main', 'ZZ-3', null, 6)
    row('p1-main', 'kid1', 'AA-0', 'main', 5)
    row('q-new', 'pat', 'XX-9', null, 1)
    await before(h)
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('sam', 'main')
    await h.undo('sam')
    const of = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => p.id).sort()
    return [of('main'), of('sam')]
  }
  const ned = async (h) => { await h.oldMerge('sam', 'ned'); await h.undo('sam') }
  assert.deepEqual(await run(ned), [['p-kid', 'p-teen', 'p-zoe'], []])
  // Ned holds what a merge into him left: that went along.
  assert.deepEqual(await run(async (h) => { await h.oldMerge('ned', 'pat'); await h.undo('ned'); await ned(h) }), [['p-kid'], ['p-teen', 'p-zoe', 'q-new']])
})

test('an older merge undone with several undone merges on record: any of them may be the one that left a household', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  h.person('ned', { ...onceServerUser('NN-0'), ...APP.nuvio })
  row('p1-main', 'kid1', 'AA-0', 'main', 5)
  row('n-new', 'ned', 'XX-9', null, 1)
  // Read by name, the one that counts is between two that say nothing.
  for (const [into, who] of [['third', 'aaa'], ['sam', 'ned'], ['third', 'zzz']]) {
    if (who !== 'ned') h.person(who, APP.nuvio)
    await h.oldMerge(into, who)
    await h.undo(into)
  }
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  await h.undo('sam')
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.id).sort(), ['n-new', 'p-teen'])
})

test('the survivor separated a profile on their own list of that household: it stays theirs, whatever is merged with its person, and the donor has it as it was', async () => {
  for (const by of ['nobody', 'into', 'onto']) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('sam', 'main')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
    h.person('mia', APP.nuvio)
    Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia' })
    h.person('pat', { providerType: 'stremio', stremioAuthKey: 'enc:p' })
    if (by === 'into') await h.merge('mia', 'pat')
    if (by === 'onto') await h.merge('pat', 'mia')
    await h.undo('sam')
    const mia = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Mia').map((p) => [p.ownUserId, p.skip])
    assert.deepEqual([mia('sam'), mia('main')], [[[by === 'onto' ? 'pat' : 'mia', false]], [[null, false]]], by)
    if (by === 'nobody') continue
    await h.undo(by === 'into' ? 'mia' : 'pat')
    assert.deepEqual([mia('sam'), mia('main')], [[['mia', false]], [[null, false]]], by)
  }
})

test('the survivor signed in as someone added to that household since: they keep their own list too', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null })
  rows.push({ id: 's-main', accountId: 'default', ownerUserId: 'sam', jellyfinUserId: 'aa0', name: 'Main', token: 'enc:t', needsPin: false, skip: false, ownUserId: null, createdAt: day(9) })
  rows.find((p) => p.id === 'p-zoe').skip = true
  await h.undo('sam')
  const list = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => [p.name, p.ownUserId, p.skip])
  assert.deepEqual(list('main'), [['Kid', 'kid', false], ['Teen', 'teen', false], ['Zoe', null, false]])
  assert.deepEqual(list('sam'), [['Main', null, false], ['Kid', 'kid', false], ['Teen', 'teen', false], ['Zoe', null, true]])
})

test('the survivor took a separated profile back and turned it off: the undo gives it back on, but not where its person was deleted', async () => {
  for (const how of ['taken back', 'deleted', 'deleted and brought back']) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows, kid = rows.find((p) => p.id === 'p-kid')
    Object.assign(h.get('main'), APP.nuvio)
    const was = { ...h.get('kid') }
    h.prisma.trashItem.rows.push({ id: 'x', accountId: 'other', kind: 'user', label: 'kid', payload: JSON.stringify({ user: was }) }, { id: 'y', accountId: 'default', kind: 'addon', label: 'kid', payload: JSON.stringify({ user: was }) }, { id: 'z', accountId: 'default', kind: 'user', label: 'ann', payload: JSON.stringify({ user: { id: 'ann' } }) })
    await h.merge('sam', 'main')
    await h.restart()
    if (how === 'taken back') {
      await jellyfinProfiles.mergeProfileBack(h.prisma, { profile: { ...kid }, owner: { ...h.get('sam') } })
      await jellyfinProfiles.setTracked(h.prisma, kid, false)
    } else {
      await h.prisma.user.delete({ where: { id: 'kid' } })
      await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'kid')
      if (how === 'deleted') h.prisma.trashItem.rows.push({ id: 'k', accountId: 'default', kind: 'user', label: 'kid', payload: JSON.stringify({ user: was }) })
      else h.prisma.user.rows.push(was)
    }
    // Teen's row is on another account by now, off there.
    const teen = rows.find((p) => p.id === 'p-teen')
    Object.assign(teen, { accountId: 'other', ownUserId: null, skip: true })
    h.prisma.user.rows.splice(h.prisma.user.rows.indexOf(h.get('teen')), 1)
    await h.undo('sam')
    assert.deepEqual([kid.ownerUserId, kid.ownUserId, kid.skip], ['main', null, how.startsWith('deleted')], how)
    assert.deepEqual([teen.ownerUserId, teen.skip], ['sam', true])
  }
})

test('a record that does not list whose the rows left were: no row changes hands for it', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  const record = h.record('main')
  delete record.leftSeparated
  fs.writeFileSync(h.recordOf('main'), JSON.stringify(record))
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId, p.ownUserId]), [['Kid', 'main', 'kid'], ['Teen', 'main', 'teen'], ['Kid', 'sam', 'kid'], ['Teen', 'sam', 'teen']])
})

test('Merge back on one list that names a person frees the profile on every list that does', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  await h.undo('sam')
  // Someone else is that server user on another list, and another server user's row names them too: neither is this profile of theirs.
  const more = [['x-kid', 'BB-1', 'third'], ['x-other', 'QQ-9', 'kid']].map(([id, jellyfinUserId, ownUserId]) => ({ id, accountId: 'default', ownerUserId: 'third', jellyfinUserId, name: id, token: 'enc:x', needsPin: false, skip: false, ownUserId, createdAt: day(9) }))
  rows.push(...more)
  Object.assign(h.get('kid'), { jellyfinToken: 'enc:kid', jellyfinUserId: 'BB-1' })
  await jellyfinProfiles.mergeProfileBack(h.prisma, { profile: { ...rows.find((p) => p.ownerUserId === 'sam' && p.name === 'Kid') }, owner: { ...h.get('sam') } })
  assert.deepEqual(more.map((p) => [p.ownUserId === 'third', p.token]), [[true, 'enc:x'], [false, 'enc:x']])
  assert.deepEqual(rows.filter((p) => p.name === 'Kid').map((p) => [p.ownerUserId, p.ownUserId, p.skip]), [['main', null, false], ['sam', null, false]])
  assert.equal(rows.filter((p) => p.ownUserId === 'teen').length, 2)
})

test('the copies a survivor keeps carry their sign-in, and rows of theirs that were never handed on are not copied', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  Object.assign(rows.find((p) => p.id === 'p-kid'), { loginName: 'main/Kid', needsPin: true })
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('aa0'), providerType: 'jellyfin', stremioAuthKey: null })
  rows.push({ id: 's-baby', accountId: 'default', ownerUserId: 'sam', jellyfinUserId: 'FF-6', name: 'Baby', token: 'enc:b', needsPin: false, skip: false, ownUserId: null, createdAt: day(9) })
  const token = rows.find((p) => p.id === 'p-kid').token
  await h.undo('sam')
  const own = rows.filter((p) => p.ownerUserId === 'sam')
  assert.deepEqual(own.map((p) => p.name), ['Baby', 'Kid', 'Teen'])
  assert.deepEqual([own[1].token, own[1].loginName, own[1].needsPin], [token, 'main/Kid', true])
})

test('the survivor separated a profile the donor had turned off: the donor has it off again, and the survivor keeps its person', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null, true)
  rows.find((p) => p.id === 'p-mia').skip = true
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  h.person('mia', APP.nuvio)
  h.person('pat', { providerType: 'stremio', stremioAuthKey: 'enc:p' })
  Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia', skip: false })
  await h.merge('mia', 'pat')
  await h.undo('sam')
  const mia = rows.filter((p) => p.name === 'Mia').map((p) => [p.ownerUserId, p.ownUserId, p.skip, new Date(p.createdAt).getTime()])
  assert.deepEqual(mia.map((m) => m.slice(0, 3)), [['sam', 'mia', false], ['main', null, true]])
  assert.equal(mia[0][3], mia[1][3])
})

test('whoever a separated profile was merged into since was deleted and brought back: the undo leaves the profile to the undo of that merge', async () => {
  for (const who of ['kid', 'teen']) {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), kid = h.prisma.jellyfinProfile.rows.find((p) => p.id === 'p-' + who)
  Object.assign(h.get('main'), APP.nuvio)
  Object.assign(h.get('teen'), APP.nuvio)
  h.person('pat', { providerType: 'stremio', stremioAuthKey: 'enc:p' })
  await h.merge('sam', 'main')
  await h.restart()
  await h.merge('pat', who)
  const pat = { ...h.get('pat') }
  await h.prisma.user.delete({ where: { id: 'pat' } })
  await jellyfinProfiles.forgetPersonHousehold(h.prisma, 'pat')
  h.prisma.user.rows.push(pat)
  await h.undo('sam')
  assert.deepEqual([kid.ownerUserId, kid.ownUserId, kid.skip], ['main', null, true])
  await h.undo('pat')
  assert.deepEqual([kid.ownerUserId, kid.ownUserId, kid.skip], ['main', who, false])
  }
})

test('a chain of two merges, and the last one kept separated a profile of the household: it stays theirs after both undos, and the first donor has it as it was', async () => {
  for (const [off, as] of [[false, 'CC-2'], [true, 'CC-2'], [false, 'AA-0'], [false, 'EE-5']]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    rows.find((p) => p.id === 'p-mia').skip = off
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.merge('tom', 'main')
    await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    Object.assign(h.get('sam'), onceServerUser(as))
    // Someone added since has the main user on their list.
    if (as === 'EE-5') h.profile('p-new', 'Main', 'AA-0', null), Object.assign(rows.find((p) => p.id === 'p-new'), { ownerUserId: 'sam' })
    h.person('mia', APP.nuvio)
    Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia', skip: false })
    await h.undo('sam')
    await h.undo('tom')
    const mia = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Mia').map((p) => [p.ownUserId, p.skip])
    assert.deepEqual([mia('sam'), mia('main'), mia('tom')], [[['mia', false]], [[null, off]], []])
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'tom'), [])
  }
})

test('separated profiles the survivor took back and turned off: each is judged by its own person, wherever that person is in Recently deleted', async () => {
  for (const teenIs of ['taken back', 'here', 'deleted', 'merged into someone deleted']) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows, trash = h.prisma.trashItem.rows
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('sam', 'main')
    await h.restart()
    for (const id of teenIs === 'here' ? ['kid'] : ['kid', 'teen']) h.prisma.user.rows.splice(h.prisma.user.rows.indexOf(h.get(id)), 1)
    for (const p of rows) Object.assign(p, { ownUserId: null, skip: true })
    if (teenIs === 'deleted') trash.push({ id: 't', accountId: 'default', kind: 'user', label: 'teen', payload: JSON.stringify({ user: { id: 'teen' } }) })
    if (teenIs === 'merged into someone deleted') trash.push({ id: 't', accountId: 'default', kind: 'user', label: 'pat', payload: JSON.stringify({ user: { id: 'pat' }, credentials: [{ userId: 'pat', donorId: 'teen' }] }) })
    trash.push({ id: 'a', accountId: 'default', kind: 'user', label: 'ann', payload: JSON.stringify({ user: { id: 'ann' } }) })
    await h.undo('sam')
    assert.deepEqual(rows.map((p) => [p.name, p.skip]), [['Kid', false], ['Teen', teenIs !== 'taken back']], teenIs)
  }
})

test('the profile made new for the donor carries its sign-in and picture, and the copies of a survivor who came since are as old as the rows they copy', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  h.person('mia', APP.nuvio)
  Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia', loginName: 'home/Mia', needsPin: true, avatarUrl: 'mia.png' })
  await h.undo('sam')
  const row = (owner, name) => rows.find((p) => p.ownerUserId === owner && p.name === name)
  const { token, loginName, needsPin, avatarUrl } = row('main', 'Mia')
  assert.deepEqual([token, loginName, needsPin, avatarUrl], ['enc:p-mia', 'home/Mia', true, 'mia.png'])
  assert.deepEqual(row('main', 'Mia').createdAt, day(1))
  assert.deepEqual(row('sam', 'Zoe').createdAt, row('main', 'Zoe').createdAt)
  assert.notEqual(row('sam', 'Zoe').id, row('main', 'Zoe').id)
})

test('a survivor without a server user on file gets no copies, also with the donor on a list of theirs', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  h.profile('p-main', 'Main', 'AA-0', null)
  Object.assign(rows.find((p) => p.id === 'p-main'), { ownerUserId: 'sam' })
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId]), [['Kid', 'main'], ['Teen', 'main'], ['Main', 'sam']])
})

test('a chain of two merges: what the one in between did with the profile made new for them, or on a list of their own, does not change what the first donor gets', async () => {
  for (const how of ['turned off', 'a list of their own']) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.merge('tom', 'main')
    if (how === 'turned off') await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    if (how === 'turned off') {
      Object.assign(h.get('sam'), onceServerUser('CC-2'))
      h.person('mia', APP.nuvio)
      Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia' })
    }
    await h.undo('sam')
    if (how === 'turned off') rows.find((p) => p.ownerUserId === 'tom' && p.name === 'Mia').skip = true
    else {
      h.profile('t-mia', 'Mia', 'DD-4', null, 20)
      Object.assign(rows.find((p) => p.id === 't-mia'), { ownerUserId: 'tom', skip: true })
    }
    await h.undo('tom')
    const mia = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Mia').map((p) => [p.ownUserId, p.skip])
    assert.deepEqual([mia('main'), mia('tom')], [[[null, false]], how === 'turned off' ? [] : [[null, true]]], how)
  }
})

test('a chain of two merges: a profile the one in between took back and turned off is on again for the first donor, also where the last one separated it since', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows, kid = rows.find((p) => p.id === 'p-kid')
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  await h.restart()
  await h.prisma.user.delete({ where: { id: 'kid' } })
  Object.assign(kid, { ownUserId: null, skip: true })
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('CC-2'))
  h.person('kid2', APP.nuvio)
  Object.assign(kid, { ownUserId: 'kid2', skip: false })
  await h.undo('sam')
  await h.undo('tom')
  const theirs = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Kid').map((p) => [p.ownUserId, p.skip])
  assert.deepEqual([theirs('main'), theirs('sam'), theirs('tom')], [[[null, false]], [['kid2', false]], []])
})

test('the one in between merged into the same person again after its undo: the second undo works, and each keeps their own row', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('CC-2'))
  h.person('mia', APP.nuvio)
  Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia' })
  await h.undo('sam')
  await h.merge('sam', 'tom')
  await h.restart()
  await h.undo('sam')
  await h.undo('tom')
  const mia = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Mia').map((p) => p.ownUserId)
  assert.deepEqual([mia('sam'), mia('main'), mia('tom')], [['mia'], [null], []])
})

test('a chain of two merges, and the last one kept separated a profile: theirs also after an import between the undos, without a start between the merges, and where the one in between has a server user of their own', async () => {
  for (const [how, as] of [['import', 'CC-2'], ['no start', 'CC-2'], ['no start', 'AA-0'], ['own server user', 'AA-0'], ['own server user', 'CC-2'], ['own server user', 'EE-5']]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'FF-6', null)
    rows.find((p) => p.id === 'p-zoe').skip = true
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t', ...(how === 'own server user' ? { jellyfinUserId: 'TT-9' } : {}) })
    await h.merge('tom', 'main')
    if (how !== 'no start') await h.restart()
    if (how === 'own server user') h.profile('p-ann', 'Ann', 'TT-1', null), Object.assign(rows.find((p) => p.id === 'p-ann'), { ownerUserId: 'tom' })
    await h.merge('sam', 'tom')
    await h.restart()
    Object.assign(h.get('sam'), onceServerUser(as))
    if (as === 'EE-5') h.profile('p-new', 'Main', 'AA-0', null), Object.assign(rows.find((p) => p.id === 'p-new'), { ownerUserId: 'sam' })
    h.person('mia', APP.nuvio)
    Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia' })
    await h.undo('sam')
    // An import on the same install gives every row its id back, and a new date.
    if (how === 'import') rows.forEach((p, i) => { p.createdAt = new Date(+day(28) + i) })
    await h.undo('tom')
    const of = (id, name) => rows.filter((p) => p.ownerUserId === id && p.name === name).map((p) => [p.ownUserId, p.skip])
    assert.deepEqual([of('sam', 'Mia'), of('main', 'Mia'), of('main', 'Zoe')], [[['mia', false]], [[null, false]], [[null, true]]], how + ' ' + as)
    assert.deepEqual(of('main', 'Kid'), [['kid', false]], how + ' ' + as)
    // Another household, the one in between's own, goes back to them alone.
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'tom' || p.name === 'Ann').map((p) => [p.name, p.ownerUserId]), how === 'own server user' ? [['Ann', 'tom']] : [], how + ' ' + as)
  }
})

test('a chain of two merges without a start between them: only the household on the merge that goes back leaves the survivor, and what the one in between had turned off stays off for them', async () => {
  const chain = async (startBetween) => {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.merge('tom', 'main')
    if (startBetween) await h.restart()
    return { h, rows, mia: rows.find((p) => p.id === 'p-mia') }
  }
  // Turned off by the last one: on again for the one in between.
  let { h, rows, mia } = await chain(false)
  await h.merge('sam', 'tom')
  await h.restart()
  assert.equal(mia.ownerUserId, 'sam')
  mia.skip = true
  await h.undo('sam')
  assert.deepEqual([mia.ownerUserId, mia.skip], ['tom', false])
  // Turned off by the one in between: as they had it.
  ;({ h, rows, mia } = await chain(true))
  mia.skip = true
  await h.merge('sam', 'tom')
  await h.restart()
  await h.undo('sam')
  assert.deepEqual([mia.ownerUserId, mia.skip], ['tom', true])
  // No start at all: the list still waits under its own id.
  ;({ h, rows, mia } = await chain(false))
  await h.merge('sam', 'tom')
  await h.undo('sam')
  assert.deepEqual([...new Set(rows.map((p) => p.ownerUserId))], ['main'])
  // The main person merged into the last one themselves: their household is no part of the other merge.
  h = household({ kid: 'nuvio', sam: 'jellyfin' })
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('sam', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.undo('sam')
  assert.ok(h.get('tom') && !h.get('main'))
  assert.deepEqual([...new Set(h.prisma.jellyfinProfile.rows.map((p) => p.ownerUserId))], ['sam'])
})

test('the donor was on the list of whoever was merged into them before: a survivor who never signed in there gets none of it at the undo', async () => {
  for (const signsIn of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    Object.assign(h.get('main'), APP.nuvio)
    Object.assign(h.get('sam'), onceServerUser('SS-1'))
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.merge('tom', 'main')
    await h.restart()
    Object.assign(h.get('tom'), { ...onceServerUser('DD-4'), providerType: 'stremio' })
    h.profile('p-main', 'Main', 'AA-0', null)
    Object.assign(rows.find((p) => p.id === 'p-main'), { ownerUserId: 'tom' })
    await h.merge('sam', 'tom')
    await h.restart()
    // The same server user written another way is no new sign-in.
    Object.assign(h.get('sam'), onceServerUser(signsIn ? 'EE-5' : 'ss1'))
    await h.undo('sam')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.name).sort(), signsIn ? ['Kid', 'Main', 'Mia', 'Teen'] : [])
  }
})

test('someone who had their household’s list from a merge, merged into someone of another household: the undo leaves nothing of it there', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  Object.assign(h.get('main'), APP.stremio)
  await h.merge('kid', 'main')
  await h.restart()
  await h.merge('sam', 'kid')
  await h.restart()
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId]), [['Kid', 'sam'], ['Teen', 'sam'], ['Zoe', 'sam']])
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId, p.ownUserId]), [['Kid', 'kid', 'kid'], ['Teen', 'kid', 'teen'], ['Zoe', 'kid', null]])
})

test('the survivor signed in to that household’s configuration since, and nothing on their list says so: they keep their own list too', async () => {
  const C = '11111111-2222-3333-4444-555555555555', at = (kind, c) => (kind === 'aiometadata' ? { jellyfinServerUrl: `http://home.test/jellyfin/${c}`, aioConfigId: null } : { jellyfinServerUrl: 'http://home.test/jellyfin', aioConfigId: c })
  for (const kind of ['aiostreams', 'aiometadata']) for (const same of [true, false]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio, { jellyfinServerKind: kind, ...at(kind, C) })
    await h.merge('sam', 'main')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null, jellyfinServerKind: kind, ...at(kind, same ? C : C.replace(/1/g, '9')) })
    rows.find((p) => p.id === 'p-zoe').skip = true
    await h.undo('sam')
    const list = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => [p.name, p.ownUserId, p.skip])
    assert.deepEqual(list('main'), [['Kid', 'kid', false], ['Teen', 'teen', false], ['Zoe', null, false]])
    assert.deepEqual(list('sam'), same ? [['Kid', 'kid', false], ['Teen', 'teen', false], ['Zoe', null, true]] : [], `${kind} ${same}`)
  }
})

test('the survivor and the donor signed in by an address of the same name on two servers: that is not one household', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio, { jellyfinServerUrl: 'http://home.test/jellyfin/u/family', aioConfigId: 'family' })
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null, jellyfinServerUrl: 'http://other.test/jellyfin/u/family', aioConfigId: 'family' })
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId]), [['Kid', 'main'], ['Teen', 'main']])
})

test('the list a survivor keeps from the undo is as old as the one they had, unless they were on a newer list before the merge', async () => {
  for (const before of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, jellyfinUserId, ownUserId) => rows.push({ id, accountId: 'default', ownerUserId: 'kid1', jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(5) })
    const baby = { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null, aioConfigId: '11111111-2222-3333-4444-555555555555' }
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    row('p1-main', 'AA-0', 'main')
    row('p1-teen', 'CC-2', null)
    row('p1-zoe', 'EE-5', null)
    if (before) Object.assign(h.get('sam'), baby)
    row('p1-baby', 'QQ-9', before ? 'sam' : null)
    Object.assign(h.get('main'), APP.nuvio, { aioConfigId: baby.aioConfigId })
    await h.merge('sam', 'main')
    await h.restart()
    // Their id is written another way since.
    Object.assign(h.get('sam'), baby, { jellyfinUserId: 'qq9' })
    rows.find((p) => p.id === 'p1-baby').ownUserId = 'sam'
    await h.undo('sam')
    await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'main').map((p) => p.name), ['Kid', 'Teen', 'Zoe'])
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => [p.name, p.ownUserId]), before ? [['Kid', 'kid']] : [['Kid', 'kid'], ['Teen', 'teen'], ['Zoe', null]])
  }
})

test('a household waits for the undo with whoever was merged in: what the record says is about the row it lists, however ids are written, and whichever merge of theirs it is', async () => {
  const setup = () => {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, day_) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(day_) })
    h.person('lou', { ...onceServerUser('LL-0'), providerType: 'jellyfin' })
    h.person('bob', { ...onceServerUser('LL-1'), providerType: 'jellyfin' })
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    row('l-bob', 'lou', 'LL-1', 'bob', 5)
    row('l-sue', 'lou', 'LL-2', null, 5)
    return { h, row, member: (id) => jellyfinProfiles.isSeparatedMember(h.prisma, id) }
  }
  // Kid has a list of his own and is a profile on the main person's: the merge brought that row, not the one Bob was on.
  let { h, row, member } = setup()
  row('k-mia', 'kid', 'DD-4', null, 1)
  await h.merge('bob', 'kid')
  assert.deepEqual(h.record('kid').separatedProfileIds, ['p-kid'])
  assert.equal(await member('bob'), true)
  // Mia was on that very household's later list; her id is written another way since.
  ;({ h, row, member } = setup())
  h.person('mia', { ...onceServerUser('DD-4'), providerType: 'jellyfin' })
  row('p1-mia', 'kid1', 'DD-4', 'mia', 5)
  row('p1-teen', 'kid1', 'CC-2', null, 5)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('mia', 'main')
  h.get('mia').jellyfinUserId = 'dd4'
  assert.equal(await member('mia'), true)
  // Two merged in, and the household is the second one's; and with no record to read, the lists still say it.
  ;({ h, row, member } = setup())
  h.person('tom', APP.stremio)
  h.person('ned', { providerType: 'other' })
  row('p1-main', 'kid1', 'AA-0', 'main', 5)
  row('p1-teen', 'kid1', 'CC-2', null, 5)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('tom', 'ned')
  await h.merge('tom', 'main')
  Object.assign(h.get('tom'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
  assert.equal(await member('tom'), false)
  h.prisma.userProviderCredential.rows.find((c) => c.donorId === 'main').mergeArchivePath = null
  assert.equal(await member('tom'), false, 'no record')
  ;({ h, member } = setup())
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('bob', 'main')
  h.prisma.userProviderCredential.rows.find((c) => c.donorId === 'main').mergeArchivePath = null
  assert.equal(await member('bob'), true, 'no record, another household')
})

test('an older merge undone where someone with only a server’s address left had been merged in and taken out before: what that may have left stays', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  h.person('ned', { ...onceServerUser(null), ...APP.nuvio })
  row('p1-main', 'kid1', 'AA-0', 'main', 5)
  row('n-new', 'ned', 'XX-9', null, 1)
  await h.oldMerge('sam', 'ned')
  await h.undo('sam')
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  await h.undo('sam')
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'main').map((p) => p.id).includes('n-new'), false)
  assert.equal(rows.find((p) => p.id === 'n-new').ownerUserId, 'sam')
})

test('an older merge whose survivor signed in to that household since: the undo gives the profile from before the merge back, and they keep their own list', async () => {
  for (const [as, made, but, theirs] of [['AA-0', 5, null, true], ['dd4', 5, null, true], ['AA-0', 'after', null, false], ['AA-0', 5, 'had one', false], ['AA-0', 5, 'someone else', false]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    neverServerUser(h.get('sam'))
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    row('p1-main', 'kid1', 'AA-0', 'main', made === 'after' ? new Date(Date.now() + 1e7) : day(made))
    Object.assign(h.get('main'), APP.nuvio)
    // Someone else merged in, who was on a server too: it could be theirs.
    if (but === 'someone else') await h.oldMerge('sam', 'teen')
    // Signed in before the first start after the merge: the household stays under the gone id.
    await h.oldMerge('sam', 'main')
    for (const p of rows) if (p.ownerUserId === 'sam') p.ownerUserId = 'main'
    Object.assign(h.get('sam'), { ...onceServerUser(as), providerType: 'jellyfin' })
    const since = new Date(Date.now() + 2e7)
    // A row that names whoever has the profile's list would say the survivor isn't on it.
    row('s-kid', 'sam', 'BB-1', but === 'had one' ? 'kid' : 'kid1', since)
    // One user from before the merge on it: they had a household of their own by then.
    row('s-teen', 'sam', 'CC-2', 'teen', but === 'had one' ? day(6) : since)
    row('s-new', 'sam', 'EE-5', null, since)
    // As someone else there they have the main user on their list, and the start hands them the row for themselves.
    if (as !== 'AA-0') row('s-main', 'sam', 'AA-0', null, since)
    row('p-mia', 'main', 'DD-4', null, day(1))
    rows.unshift({ ...rows.find((p) => p.id === 'p-mia'), id: 'p-new', jellyfinUserId: 'EE-5', createdAt: day(9) })
    if (as === 'AA-0') row('s-mia', 'sam', 'DD-4', null, since)
    await h.restart()
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, theirs ? 'main' : 'sam', `${as} ${made} ${but}`)
    if (!theirs) continue
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.id), ['s-kid', 's-teen', 's-new', as === 'AA-0' ? 's-mia' : 's-main'])
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'main').map((p) => p.id), ['p-new', 'p-kid', 'p-teen', 'p-mia'])
  }
})

test('an older merge of the same server user added again into the profile’s own person, who signed in elsewhere since: the undo leaves the profile with them', async () => {
  for (const list of [true, false]) {
    const h = household({ kid: 'stremio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
    if (list) row('p1-main', 'kid1', 'AA-0', 'main', day(5))
    await h.oldMerge('kid', 'kid1')
    Object.assign(h.get('kid'), { ...onceServerUser('XX-9'), providerType: 'jellyfin' })
    row('k-new', 'kid', 'YY-8', null, new Date(Date.now() + 1e7))
    await h.restart()
    await h.undo('kid')
    assert.equal(rows.find((p) => p.id === 'p-kid').ownUserId, 'kid')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'kid').map((p) => p.id), ['k-new'])
  }
})

test('the donor’s profile made new for the one a survivor separated carries its sign-in, login name, PIN mark and picture, and so does a copy', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  const carries = { loginName: 'cfg/x', needsPin: true, avatarUrl: '/x.png' }
  for (const id of ['p-mia', 'p-zoe']) Object.assign(rows.find((p) => p.id === id), carries)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin', stremioAuthKey: null })
  h.person('mia', APP.nuvio)
  Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia' })
  await h.undo('sam')
  const of = (name) => rows.filter((p) => p.name === name).map((p) => [p.ownerUserId, p.token, p.loginName, p.needsPin, p.avatarUrl])
  assert.deepEqual(of('Mia'), ['sam', 'main'].map((id) => [id, 'enc:p-mia', 'cfg/x', true, '/x.png']))
  assert.deepEqual(of('Zoe'), ['main', 'sam'].map((id) => [id, 'enc:p-zoe', 'cfg/x', true, '/x.png']))
})

test('a household waits for the undo with whoever was merged in: who the person kept was is compared however it is written, and only a user on it before the later list makes the two one', async () => {
  const run = async ({ now = 'LL-1', shared = 1, record = (r) => r }) => {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, day_) => h.prisma.jellyfinProfile.rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(day_) })
    h.person('lou', { ...onceServerUser('LL-0'), providerType: 'jellyfin' })
    h.person('bob', { ...onceServerUser('LL-1'), providerType: 'jellyfin' })
    row('l-bob', 'lou', 'LL-1', 'bob', 5)
    row('l-sue', 'lou', 'LL-2', null, 5)
    row('p-sue', 'main', 'LL-2', null, shared)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('bob', 'main')
    const kept = record(h.record('main'))
    if (kept) fs.writeFileSync(h.recordOf('main'), JSON.stringify(kept))
    else fs.unlinkSync(h.recordOf('main'))
    h.get('bob').jellyfinUserId = now
    return jellyfinProfiles.isSeparatedMember(h.prisma, 'bob')
  }
  assert.equal(await run({}), true)
  assert.equal(await run({ now: 'll1' }), true)
  assert.equal(await run({ now: null }), true)
  assert.equal(await run({ now: 'AA-0' }), false)
  assert.equal(await run({ now: 'AA-0', shared: 7 }), true)
  // A record that is gone says nothing: who is on both does.
  assert.equal(await run({ now: 'AA-0', record: () => null }), false)
})

test('the survivor took two separated profiles back and turned them off: the undo gives both back on', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  for (const p of [...rows]) {
    await jellyfinProfiles.mergeProfileBack(h.prisma, { profile: { ...p }, owner: { ...h.get('sam') } })
    await jellyfinProfiles.setTracked(h.prisma, p, false)
  }
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId, p.skip]), [['Kid', 'main', false], ['Teen', 'main', false]])
})

test('two separated profiles whose people were deleted and brought back while merged both stay off after the undo', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  for (const id of ['kid', 'teen']) {
    const was = { ...h.get(id) }
    await h.prisma.user.delete({ where: { id } })
    await jellyfinProfiles.forgetPersonHousehold(h.prisma, id)
    h.prisma.user.rows.push(was)
  }
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.name, p.ownerUserId, p.skip]), [['Kid', 'main', true], ['Teen', 'main', true]])
})

test('an older merge undone where a merge undone before may have left a household: any merged-in sign-in of whoever has the list may say who is of it', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, made) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt: day(made) })
  h.person('kid1', { ...onceServerUser('bb1'), ...APP.stremio })
  h.person('ned', { ...onceServerUser('NN-0'), ...APP.nuvio })
  row('p1-main', 'kid1', 'AA-0', 'main', 5)
  row('p1-teen', 'kid1', 'CC-2', null, 5)
  row('n-new', 'ned', 'XX-9', null, 1)
  await h.oldMerge('sam', 'ned')
  await h.undo('sam')
  Object.assign(h.get('main'), APP.nuvio)
  h.prisma.userProviderCredential.rows.push({ id: 'c-lee', userId: 'third', providerType: 'nuvio', origin: null, donorId: 'lee', jellyfinUserId: null, mergeArchivePath: null, createdAt: day(1) })
  await h.oldMerge('third', 'kid1')
  await h.oldMerge('sam', 'main')
  for (const p of rows) if (p.ownerUserId === 'kid1') p.ownerUserId = 'third'
  await h.undo('sam')
  const of = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => p.id).sort()
  assert.deepEqual([of('main'), of('sam')], [['p-kid', 'p-teen'], ['n-new']])
})

test('a chain of two merges without a start between them, where the one in between has a row of their own for the same server user: the first donor’s row waits for the undo of its own merge', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  h.profile('t-mia', 'Mia', 'DD-4', null)
  const mia = rows.find((p) => p.id === 'p-mia'), own = rows.find((p) => p.id === 't-mia')
  own.ownerUserId = 'tom'
  await h.merge('sam', 'tom')
  await h.restart()
  assert.deepEqual([mia.ownerUserId, own.ownerUserId], ['sam', 'tom'])
  await h.undo('sam')
  assert.deepEqual([mia.ownerUserId, own.ownerUserId], ['main', 'tom'])
  await h.undo('tom')
  assert.deepEqual([mia.ownerUserId, own.ownerUserId], ['main', 'tom'])
})

test('a chain of two merges, and the one in between has a list of their own of that household: what the last one kept set on theirs stays theirs after both undos', async () => {
  for (const between of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    for (const [id, name, them] of [['t-mia', 'Mia', 'DD-4'], ['t-zoe', 'Zoe', 'EE-5']]) { h.profile(id, name, them, null, 2); rows.at(-1).ownerUserId = 'tom' }
    await h.merge('tom', 'main')
    if (between) await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    const mine = rows.find((p) => p.ownerUserId === 'sam' && p.name === 'Mia')
    assert.equal(mine.id, 'p-mia')
    // Sam signs in there as Zoe, separates Mia.
    Object.assign(h.get('sam'), onceServerUser('EE-5'))
    h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
    mine.ownUserId = 'mia'
    // One row per owner and server user, at every step: the database refuses a second.
    const table = h.prisma.jellyfinProfile
    for (const step of ['create', 'update', 'updateMany']) {
      const run = table[step]
      table[step] = async (q) => {
        const done = await run.call(table, q), keys = rows.map((p) => `${p.ownerUserId} ${p.jellyfinUserId}`)
        assert.equal(new Set(keys).size, keys.length)
        return done
      }
    }
    await h.undo('sam')
    await h.undo('tom')
    const of = (owner) => rows.filter((p) => p.ownerUserId === owner).map((p) => [p.name, p.ownUserId, p.skip].join(' ')).sort()
    assert.deepEqual(of('sam').filter((x) => x.startsWith('Mia')), ['Mia mia false'])
    assert.deepEqual(of('main'), ['Kid kid false', 'Mia  false', 'Teen teen false', 'Zoe  false'])
    assert.ok(rows.find((p) => p.id === 't-mia').ownerUserId === 'tom' && !rows.find((p) => p.id === 't-mia').ownUserId)
  }
})

test('a chain of two merges, the first of them from before the update: the undo of the second leaves the survivor their own household, and is done', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('s-bob', 'Bob', 'SS-2', null)
  rows.at(-1).ownerUserId = 'sam'
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.oldMerge('tom', 'main')
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('EE-5'))
  const mia = rows.find((p) => p.id === 'p-mia')
  h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
  mia.ownUserId = 'mia'
  h.profile('s-main', 'Main', 'AA-0', null)
  rows.at(-1).ownerUserId = 'sam'
  const record = h.recordOf('tom')
  await h.undo('sam')
  assert.deepEqual([rows.find((p) => p.id === 's-bob').ownerUserId, mia.ownerUserId, fs.existsSync(`${record}.undone`)], ['sam', 'sam', true])
})

test('a chain of two merges, the first from before the update: the last one kept, who signed in there as someone on the list, keeps what they set, and their own household', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  h.profile('s-bob', 'Bob', 'SS-2', null)
  rows.at(-1).ownerUserId = 'sam'
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.oldMerge('tom', 'main')
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('EE-5'))
  h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
  rows.find((p) => p.id === 'p-mia').ownUserId = 'mia'
  const record = h.recordOf('tom')
  await h.undo('sam')
  assert.deepEqual([rows.find((p) => p.id === 's-bob').ownerUserId, rows.find((p) => p.id === 'p-mia').ownerUserId, fs.existsSync(`${record}.undone`)], ['sam', 'sam', true])
})

test('a chain of two merges: the older record can not be written after the undo, and the undo is done all the same', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('AA-0'))
  h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
  rows.find((p) => p.id === 'p-mia').ownUserId = 'mia'
  const record = h.recordOf('tom'), write = fs.writeFileSync
  let tried = 0
  fs.writeFileSync = () => { tried += 1; throw new Error('read-only') }
  try { await h.undo('sam') } finally { fs.writeFileSync = write }
  assert.deepEqual([tried, fs.existsSync(`${record}.undone`)], [1, true])
})

test('the donor was on the list of whoever was merged into them before: a survivor who set it up in that household and signed in elsewhere since keeps it as they set it', async () => {
  const c = (n) => `${n.repeat(8)}-2222-3333-4444-555555555555`
  // In another household, or in that one by an address of another name with no configuration in it.
  for (const now of [{ aioConfigId: c('9') }, { aioConfigId: null, jellyfinServerUrl: 'http://home.lan/jellyfin' }]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio, { aioConfigId: c('1') })
    Object.assign(h.get('sam'), onceServerUser('SS-1'))
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.merge('tom', 'main')
    await h.restart()
    Object.assign(h.get('tom'), onceServerUser('DD-4'))
    h.profile('p-main', 'Main', 'AA-0', null)
    rows.find((p) => p.id === 'p-main').ownerUserId = 'tom'
    await h.merge('sam', 'tom')
    await h.restart()
    // Sam was there as Baby, added since, and separated Zoe.
    h.person('zoe', { ...onceServerUser('EE-5'), ...APP.nuvio })
    rows.find((p) => p.id === 'p-zoe').ownUserId = 'zoe'
    Object.assign(h.get('sam'), onceServerUser('XX-7'), now)
    await h.undo('sam')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam' && p.ownUserId === 'zoe').map((p) => p.id), ['p-zoe'])
    assert.ok(rows.some((p) => p.ownerUserId === 'sam' && p.name === 'Teen'))
  }
})

test('a chain of two merges, the first from before the update into someone with a household of their own: the last one kept, who signed in to either, keeps what they set', async () => {
  for (const as of ['AA-0', 'TT-1']) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    h.profile('t-ann', 'Ann', 'TT-2', null)
    rows.at(-1).ownerUserId = 'tom'
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { ...onceServerUser('TT-1'), providerType: 'stremio', stremioAuthKey: 'enc:t' })
    await h.oldMerge('tom', 'main')
    await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    Object.assign(h.get('sam'), onceServerUser(as))
    h.person('zoe', { ...onceServerUser('EE-5'), ...APP.nuvio })
    h.person('ann', { ...onceServerUser('TT-2'), ...APP.nuvio })
    rows.find((p) => p.id === 'p-zoe').ownUserId = 'zoe'
    rows.find((p) => p.id === 't-ann').ownUserId = 'ann'
    await h.undo('sam')
    assert.deepEqual(rows.filter((p) => p.ownUserId === 'zoe' || p.ownUserId === 'ann').map((p) => [p.id, p.ownerUserId].join(' ')).sort(), ['p-zoe sam', 't-ann sam'])
  }
})

test('an older merge whose survivor signed in to that household since, and a start handed them someone no longer on the server, or they had a household elsewhere: the undo gives the profile back all the same', async () => {
  for (const [as, elsewhere] of [['AA-0', false], ['dd4', false], ['AA-0', true]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    neverServerUser(h.get('sam'))
    h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    row('p1-main', 'kid1', 'AA-0', 'main', day(5))
    row('p1-teen', 'kid1', 'cc2', null, day(5))
    if (elsewhere) row('s-own', 'sam', 'XX-1', null, day(6))
    row('p-mia', 'main', 'DD-4', null, day(1))
    if (!elsewhere) row('p-gone', 'main', 'GG-7', null, day(1))
    rows.push({ id: 'x-main', accountId: 'other', ownerUserId: 'xx', jellyfinUserId: 'AA-0', name: 'x', token: null, ownUserId: null, skip: false, createdAt: new Date(0) })
    Object.assign(h.get('main'), APP.nuvio)
    // Signed in before the first start after the merge: the household stays under the gone id.
    await h.oldMerge('sam', 'main')
    for (const p of rows) if (p.ownerUserId === 'sam' && p.id !== 's-own') p.ownerUserId = 'main'
    Object.assign(h.get('sam'), { ...onceServerUser(as), providerType: 'jellyfin' })
    const since = new Date(Date.now() + 2e7)
    row('s-kid', 'sam', 'BB-1', 'kid1', since)
    row('s-teen', 'sam', 'CC-2', 'teen', since)
    if (as === 'AA-0') row('s-mia', 'sam', 'DD-4', null, since)
    else row('s-main', 'sam', 'AA-0', null, since)
    await h.restart()
    if (!elsewhere) assert.equal(rows.find((p) => p.id === 'p-gone').ownerUserId, 'sam')
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, 'main')
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
    for (const id of ['s-kid', 's-teen']) assert.equal(rows.find((p) => p.id === id)?.ownerUserId, 'sam')
  }
})

test('an older merge into the profile’s own person, who signed in since: the undo leaves the profile with them', async () => {
  // Separated from the card of someone added again: the donor is the same server user, added again too, or the main user from before.
  // Nobody who is on a list keeps rows that repeat it, so what they have since is for others.
  for (const [donorUser, list, handed] of [['bb1', [['DD-4', day(2)]], []], ['bb1', [['DD-4', day(1)]], []], ['AA-0', [['BB-1', day(1)]], ['DD-4', 'EE-5']]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    rows.length = 0
    if (donorUser === 'bb1') row('p-kid', 'main', 'BB-1', null, day(1))
    list.forEach(([id, at], i) => row(`d-${i}`, 'donor', id, null, at))
    row('p1-own', 'mia1', donorUser === 'bb1' ? 'BB-1' : 'AA-0', 'sam', day(5))
    for (const id of ['DD-4', 'EE-5']) row(`p1-${id}`, 'mia1', id, null, day(5))
    neverServerUser(h.get('kid'))
    if (donorUser !== 'bb1') neverServerUser(h.get('main'))
    h.person('mia1', { ...onceServerUser('MM-6'), providerType: 'jellyfin' })
    h.person('donor', { ...onceServerUser(donorUser), ...APP.nuvio })
    await h.oldMerge('sam', 'donor')
    for (const p of rows) if (p.id.startsWith('d-')) p.ownerUserId = 'donor'
    for (const id of handed) row(`s-${id}`, 'sam', id, null, day(1))
    Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin' })
    row('s-new', 'sam', 'YY-1', null, new Date(Date.now() + 2e7))
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-own').ownUserId, 'sam', `${donorUser} ${list}`)
  }
})

test('two sign-ins name the same configuration however it is written, by the address or the account typed, and a name for one is none', async () => {
  const C = 'abcdef11-2222-3333-4444-555555555555', other = C.replace(/1/g, '9'), typed = (aioConfigId, jellyfinServerUrl = 'http://home.test/jellyfin') => ({ jellyfinServerUrl, aioConfigId }), at = (path, aioConfigId = null) => typed(aioConfigId, `http://home.test/jellyfin/${path}`)
  for (const [donor, survivor, same] of [
    [typed(C), typed(C.toUpperCase()), true], [typed(C), typed(C.replace(/-/g, '')), true], [at(C), at(C.toUpperCase()), true],
    [at(`${C}/code`), typed(C), true], [at(C, other), typed(C), true],
    [typed('cafe'), typed('cafe', 'http://other.test/jellyfin'), false], [at('u/family', C), typed(C), false],
    [at(`u/${C}-home`), at(`u/${C}-home`), false],
  ]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' })
    Object.assign(h.get('main'), APP.nuvio, donor)
    await h.merge('sam', 'main')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null, ...survivor })
    await h.undo('sam')
    assert.equal(h.prisma.jellyfinProfile.rows.filter((p) => p.ownerUserId === 'sam').length, same ? 2 : 0, `${donor.jellyfinServerUrl} ${donor.aioConfigId} ${survivor.aioConfigId}`)
  }
})

test('a survivor signed in to one of two merged households’ configuration since: they keep that one’s list, not the other’s', async () => {
  const at = (n) => ({ jellyfinServerUrl: 'http://home.test/jellyfin', aioConfigId: `${n}1111111-2222-3333-4444-555555555555` })
  for (const theirs of [1, 2]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.person('lou', { ...onceServerUser('LL-0'), ...APP.stremio, ...at(2) })
    rows.push({ id: 'l-sue', accountId: 'default', ownerUserId: 'lou', jellyfinUserId: 'LL-2', name: 'Sue', token: 'enc:t', ownUserId: null, skip: false, createdAt: day(1) })
    Object.assign(h.get('main'), APP.nuvio, at(1))
    await h.merge('main', 'lou')
    await h.restart()
    await h.merge('sam', 'main')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), providerType: 'jellyfin', stremioAuthKey: null, ...at(theirs) })
    await h.undo('sam')
    assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.name).sort(), theirs === 1 ? ['Kid', 'Teen'] : ['Sue'], `${theirs}`)
  }
})

test('a survivor who was another server user before the merge: the copies they keep are as old as the rows they copy too', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  Object.assign(h.get('main'), APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
  await h.undo('sam')
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => [p.name, p.createdAt]), [['Kid', day(1)], ['Teen', day(1)], ['Zoe', day(1)]])
})

test('an older merge whose survivor signed in to that household since and then opened another app: they keep that list too', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  neverServerUser(h.get('sam'))
  h.person('kid1', { ...onceServerUser('BB-1'), providerType: 'jellyfin' })
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
  row('p1-main', 'kid1', 'AA-0', 'main', day(5))
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  for (const p of rows) if (p.ownerUserId === 'sam') p.ownerUserId = 'main'
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), ...APP.nuvio })
  const since = new Date(Date.now() + 2e7)
  row('s-kid', 'sam', 'BB-1', 'kid1', since)
  row('s-teen', 'sam', 'CC-2', 'teen', since)
  row('s-new', 'sam', 'EE-5', null, since)
  await h.restart()
  await h.undo('sam')
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.id), ['s-kid', 's-teen', 's-new'])
})


test('a chain of two merges, and the last one signed in to the first donor’s configuration since, with nothing on their list to say so: they keep their own list of it too', async () => {
  const C = '11111111-2222-3333-4444-555555555555'
  for (const same of [true, false]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio, { jellyfinServerUrl: 'http://home.test/jellyfin', aioConfigId: C })
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    Object.assign(h.get('sam'), { ...onceServerUser('SS-1'), providerType: 'jellyfin', stremioAuthKey: null })
    await h.merge('tom', 'main')
    await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    Object.assign(h.get('sam'), { ...onceServerUser('QQ-9'), jellyfinServerUrl: 'http://home.test/jellyfin', aioConfigId: same ? C : C.replace(/1/g, '9') })
    rows.find((p) => p.id === 'p-zoe').skip = true
    await h.undo('sam')
    await h.undo('tom')
    const zoe = (id) => rows.filter((p) => p.ownerUserId === id && p.name === 'Zoe').map((p) => p.skip)
    assert.deepEqual([zoe('sam'), zoe('main')], [same ? [true] : [], [false]])
  }
})

test('a chain of two merges, the first of them made before records listed a household: both undos work, and what the last one separated stays theirs', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.oldMerge('tom', 'main')
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('CC-2'))
  rows.push({ id: 'p-own', accountId: 'default', ownerUserId: 'sam', jellyfinUserId: 'ZZ-1', name: 'Own', token: 'enc:t', needsPin: false, skip: false, ownUserId: null, createdAt: day(1) })
  h.person('mia', APP.nuvio)
  Object.assign(rows.find((p) => p.id === 'p-mia'), { ownUserId: 'mia', skip: false })
  await h.undo('sam')
  await h.undo('tom')
  const list = (id) => rows.filter((p) => p.ownerUserId === id).map((p) => [p.name, p.ownUserId]).sort()
  assert.deepEqual([list('sam'), list('tom'), list('main')], [[['Kid', 'kid'], ['Mia', 'mia'], ['Own', null]], [['Kid', 'kid'], ['Mia', null], ['Teen', 'teen']], []])
})

test('a chain of two merges with a start between them: what the last one turned off is on again for the one in between', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.restart()
  const mia = rows.find((p) => p.id === 'p-mia')
  mia.skip = true
  await h.undo('sam')
  assert.deepEqual([mia.ownerUserId, mia.skip], ['tom', false])
})

test('a chain of two merges without a start between them, where the one in between has one row of their own for the same server user: the rest of the first donor’s household goes back with them, and that row waits under the first donor’s id', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  h.profile('t-mia', 'Mia', 'DD-4', null)
  rows.find((p) => p.id === 't-mia').ownerUserId = 'tom'
  await h.merge('sam', 'tom')
  await h.restart()
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => [p.id, p.ownerUserId]), [['p-kid', 'tom'], ['p-teen', 'tom'], ['p-mia', 'main'], ['t-mia', 'tom']])
})

test('an older merge of the same server user added again into the profile’s own person, who signed in elsewhere since: someone else’s household being older than the profile does not give it away', async () => {
  const h = household({ kid: 'stremio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null, 0)
  h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
  rows.push({ id: 'p1-main', accountId: 'default', ownerUserId: 'kid1', jellyfinUserId: 'AA-0', name: 'Main', token: 'enc:t', needsPin: false, ownUserId: 'main', skip: false, createdAt: day(5) })
  await h.oldMerge('kid', 'kid1')
  Object.assign(h.get('kid'), { ...onceServerUser('XX-9'), providerType: 'jellyfin' })
  rows.push({ id: 'k-new', accountId: 'default', ownerUserId: 'kid', jellyfinUserId: 'YY-8', name: 'New', token: 'enc:t', needsPin: false, ownUserId: null, skip: false, createdAt: new Date(Date.now() + 1e7) })
  await h.restart()
  await h.undo('kid')
  assert.equal(rows.find((p) => p.id === 'p-kid').ownUserId, 'kid')
})

test('a household from a merge, held by someone separated from another household, with a profile whose person was merged into whoever that one is: the profile stays for the undo', async () => {
  for (const older of [false, true]) {
    const h = household({ kid: 'stremio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    Object.assign(h.get('main'), APP.nuvio)
    Object.assign(h.get('sam'), { ...onceServerUser('SS-1'), jellyfinServerUrl: 'http://other.test/jellyfin' })
    h.person('bob', { providerType: 'jellyfin', ...onceServerUser('BO-3'), jellyfinServerUrl: 'http://other.test/jellyfin' })
    rows.push({ id: 's-bob', accountId: 'default', ownerUserId: 'sam', jellyfinUserId: 'BO-3', name: 'Bob', token: 'enc:t', needsPin: false, ownUserId: 'bob', skip: false, createdAt: day(0) })
    for (const p of rows) if (p.id !== 's-bob') p.createdAt = day(2)
    await h.merge('bob', 'main')
    await h.restart()
    await (older ? h.oldMerge('sam', 'kid') : h.merge('sam', 'kid'))
    await h.restart()
    // A row for whoever that one is, on a list made after, is a repeat and goes as before.
    rows.push({ id: 'b-sam', accountId: 'default', ownerUserId: 'bob', jellyfinUserId: 'SS-1', name: 'Sam', token: 'enc:t', needsPin: false, ownUserId: 'sam', skip: false, createdAt: day(3) })
    // So does what someone else separated from there has twice.
    h.person('ann', { providerType: 'jellyfin', ...onceServerUser('AN-4') })
    const row = rows.find((p) => p.id === 's-bob')
    rows.push({ ...row, id: 's-ann', jellyfinUserId: 'AN-4', name: 'Ann', ownUserId: 'ann' }, { ...row, id: 'a-bob', ownerUserId: 'ann', ownUserId: null, createdAt: day(3) })
    // Made before records listed the profile, the undo couldn't give it back: Merge back on it would remove whoever it names.
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), older ? 3 : 2)
    await h.undo('sam')
    await h.undo('bob')
    const kid = rows.find((p) => p.id === 'p-kid')
    assert.deepEqual([kid?.ownerUserId, kid?.ownUserId], older ? [undefined, undefined] : ['main', 'kid'])
  }
})

test('a profile a merge brought, on a list made after one that has the same server user, or someone else on it: the list repeats that one and it goes', async () => {
  for (const twice of ['BB-1', 'CC-2']) {
    const h = household({ kid: 'stremio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    Object.assign(h.get('main'), APP.nuvio)
    Object.assign(h.get('sam'), onceServerUser('SS-1'))
    h.person('bob', { providerType: 'jellyfin', ...onceServerUser('BO-3') })
    const row = { accountId: 'default', ownerUserId: 'sam', token: 'enc:t', needsPin: false, ownUserId: null, skip: false, createdAt: day(0) }
    rows.push({ ...row, id: 's-bob', jellyfinUserId: 'BO-3', name: 'Bob', ownUserId: 'bob' }, { ...row, id: 's-twice', jellyfinUserId: twice, name: 'Twice' })
    for (const p of rows) if (!p.id.startsWith('s-')) p.createdAt = day(2)
    await h.merge('bob', 'main')
    await h.restart()
    await h.merge('sam', 'kid')
    await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default')
    assert.equal(rows.some((p) => p.id === 'p-kid'), false)
  }
})

test('a chain of two merges, and the one in between has a list of their own of that household: the undo of the last merge could not write the older record, and the older undo is done all the same', async () => {
  for (const between of [false, true]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio)
    h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
    for (const [id, name, them] of [['t-mia', 'Mia', 'DD-4'], ['t-zoe', 'Zoe', 'EE-5']]) { h.profile(id, name, them, null, 2); rows.at(-1).ownerUserId = 'tom' }
    await h.merge('tom', 'main')
    if (between) await h.restart()
    await h.merge('sam', 'tom')
    await h.restart()
    const mine = rows.find((p) => p.ownerUserId === 'sam' && p.name === 'Mia')
    assert.equal(mine.id, 'p-mia')
    // Sam signs in there as Zoe, separates Mia.
    Object.assign(h.get('sam'), onceServerUser('EE-5'))
    h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
    mine.ownUserId = 'mia'
    // One row per owner and server user, at every step: the database refuses a second.
    const table = h.prisma.jellyfinProfile
    for (const step of ['create', 'update', 'updateMany']) {
      const run = table[step]
      table[step] = async (q) => {
        const done = await run.call(table, q), keys = rows.map((p) => `${p.ownerUserId} ${p.jellyfinUserId}`)
        assert.equal(new Set(keys).size, keys.length)
        return done
      }
    }
    const write = fs.writeFileSync
    fs.writeFileSync = () => { throw new Error('no space left') }
    try { await h.undo('sam') } finally { fs.writeFileSync = write }
    // Taken back and turned off by then, it stays off.
    if (between) Object.assign(mine, { ownUserId: null, skip: true })
    await h.undo('tom')
    const of = (owner) => rows.filter((p) => p.ownerUserId === owner).map((p) => [p.name, p.ownUserId, p.skip].join(' ')).sort()
    assert.deepEqual(of('sam').filter((x) => x.startsWith('Mia')), [between ? 'Mia  true' : 'Mia mia false'])
    assert.deepEqual(of('main'), ['Kid kid false', 'Mia  false', 'Teen teen false', 'Zoe  false'])
    assert.ok(rows.find((p) => p.id === 't-mia').ownerUserId === 'tom' && !rows.find((p) => p.id === 't-mia').ownUserId)
  }
})

test('a survivor who signed in to the donor’s household since, set it up, and is back at their own server or on an app by the undo: they keep it as they set it', async () => {
  const row = (p) => `${p.name} ${p.ownUserId} ${p.skip}`
  for (const as of [null, 'DD-4', 'AA-0', 'XX-9']) for (const back of [APP.jellyfin, APP.nuvio]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    h.profile('p-mia', 'Mia', 'DD-4', null)
    h.profile('p-zoe', 'Zoe', 'EE-5', null)
    Object.assign(h.get('main'), APP.nuvio)
    await h.merge('sam', 'main')
    await h.restart()
    if (as) {
      Object.assign(h.get('sam'), onceServerUser(as))
      for (let i = 0; i < 2; i++) await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
      assert.deepEqual(h.record('main').survivorSignIns.map((s) => s.jellyfinUserId), [as])
    }
    // Zoe turned off, Mia separated.
    rows.find((p) => p.id === 'p-zoe').skip = true
    h.person('mia', { ...onceServerUser('DD-4'), ...APP.nuvio })
    rows.find((p) => p.id === 'p-mia').ownUserId = 'mia'
    Object.assign(h.get('sam'), { jellyfinUserId: null }, back)
    await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
    // Home is who they were at the merge, or nobody on a server.
    if (as) assert.equal(h.record('main').survivorSignIns.length, 1)
    await h.undo('sam')
    const of = (owner) => rows.filter((p) => p.ownerUserId === owner).map(row).sort()
    const kept = as === 'DD-4' || as === 'AA-0'
    assert.deepEqual(of('sam'), kept ? ['Kid kid false', 'Mia mia false', 'Teen teen false', 'Zoe null true'] : [], `${as}`)
    assert.deepEqual(of('main'), ['Kid kid false', kept ? 'Mia null false' : 'Mia mia false', 'Teen teen false', 'Zoe null false'])
    // As old as the ones they copy.
    if (kept) assert.deepEqual(rows.find((p) => p.ownerUserId === 'sam' && p.name === 'Zoe').createdAt, day(1))
  }
})

test('a survivor who signed in since as a household user nobody has a row for, by the configuration, and is back at their own server: they keep the household as they set it', async () => {
  const uuid = '11111111-2222-4333-8444-555555555555', on = (id, config) => ({ ...onceServerUser(id), jellyfinServerUrl: `http://home.test/stremio/${config}/jellyfin`, aioConfigId: config })
  for (const config of [uuid, uuid.replace('5555', '6666')]) {
    const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
    Object.assign(h.get('main'), on(uuid, uuid), APP.nuvio)
    await h.merge('sam', 'main')
    await h.restart()
    for (const as of ['XX-9', 'XX-8']) {
      Object.assign(h.get('sam'), on(as, config))
      await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
    }
    assert.equal(h.record('main').survivorSignIns.length, 2)
    Object.assign(h.get('sam'), { aioConfigId: null }, APP.jellyfin)
    await h.undo('sam')
    assert.equal(rows.filter((p) => p.ownerUserId === 'sam').length, config === uuid ? 2 : 0)
  }
})

test('a survivor who signed in to another household since and is on an app by the undo, and a donor no sign-in names: having no server user makes them nobody alike', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), { jellyfinUserId: null }, APP.nuvio)
  await h.merge('sam', 'main')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('XX-9'))
  await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
  Object.assign(h.get('sam'), { jellyfinUserId: null }, APP.nuvio)
  await h.undo('sam')
  assert.deepEqual(rows.map((p) => p.ownerUserId), ['main', 'main'])
})

test('a survivor who signed in to another household since and is on an app by the undo gets nothing of a household whose person was on a list they were handed', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { ...onceServerUser('DD-4'), providerType: 'stremio', stremioAuthKey: 'enc:t' })
  h.profile('t-main', 'Main', 'AA-0', null, 2)
  rows.at(-1).ownerUserId = 'tom'
  await h.merge('tom', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('XX-9'))
  await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
  Object.assign(h.get('sam'), { jellyfinUserId: null }, APP.nuvio)
  await h.undo('sam')
  assert.ok(!rows.some((p) => p.ownerUserId === 'sam'))
})

test('where a survivor signed in since is on the record of their own merges only, and the undo of an earlier one says nothing about them', async () => {
  const h = household({ kid: 'nuvio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  h.profile('p-mia', 'Mia', 'DD-4', null)
  h.profile('p-zoe', 'Zoe', 'EE-5', null)
  Object.assign(h.get('main'), APP.nuvio)
  h.person('tom', { providerType: 'stremio', stremioAuthKey: 'enc:t' })
  await h.merge('tom', 'main')
  await h.restart()
  await h.merge('sam', 'tom')
  await h.restart()
  Object.assign(h.get('sam'), onceServerUser('DD-4'))
  await jellyfinProfiles.saveHousehold(h.prisma, (t) => t, h.get('sam'), [])
  assert.equal(h.record('tom').survivorSignIns.length, 1)
  assert.equal(h.record('main').survivorSignIns, undefined)
  Object.assign(h.get('sam'), APP.jellyfin)
  await h.undo('sam')
  assert.ok(rows.some((p) => p.ownerUserId === 'sam' && p.name === 'Zoe'))
  await h.undo('tom')
  assert.ok(!rows.some((p) => p.ownerUserId === 'tom'))
  assert.equal(rows.filter((p) => p.ownerUserId === 'main').length, 4)
  assert.ok(!fs.readdirSync(path.join(process.cwd(), 'data', 'backup', 'merges')).some((f) => f.endsWith('.tmp')))
})

test('a household from a merge, held by someone separated from another household who signed in at their own server again: the profile on it still stays for the undo', async () => {
  const h = household({ kid: 'stremio', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  Object.assign(h.get('sam'), { ...onceServerUser('SS-1'), jellyfinServerUrl: 'http://other.test/jellyfin' })
  h.person('bob', { providerType: 'jellyfin', ...onceServerUser('BO-3'), jellyfinServerUrl: 'http://other.test/jellyfin' })
  // Someone else separated from there, with a household of their own at a third server.
  h.person('ann', { providerType: 'jellyfin', ...onceServerUser('AN-4'), jellyfinServerUrl: 'http://third.test/jellyfin' })
  h.person('lee', { ...onceServerUser('LE-5'), ...APP.nuvio })
  const row = { accountId: 'default', ownerUserId: 'sam', token: 'enc:t', needsPin: false, ownUserId: null, skip: false, createdAt: day(0) }
  for (const p of rows) p.createdAt = day(2)
  rows.push({ ...row, id: 's-bob', jellyfinUserId: 'BO-3', name: 'Bob', ownUserId: 'bob' }, { ...row, id: 's-ann', jellyfinUserId: 'AN-4', name: 'Ann', ownUserId: 'ann' }, { ...row, id: 's-sue', jellyfinUserId: 'SU-4', name: 'Sue' })
  rows.push({ ...row, id: 'a-lee', ownerUserId: 'ann', jellyfinUserId: 'LE-5', name: 'Lee', ownUserId: 'lee', createdAt: day(2) })
  await h.merge('bob', 'main')
  await h.restart()
  await h.merge('sam', 'lee')
  await h.merge('sam', 'kid')
  // What that sign-in lists on Bob repeats Sam's household, and goes; what the merge handed him isn't from there.
  rows.push({ ...row, id: 'b-sam', ownerUserId: 'bob', jellyfinUserId: 'SS-1', name: 'Sam', ownUserId: 'sam', createdAt: day(3) }, { ...row, id: 'b-sue', ownerUserId: 'bob', jellyfinUserId: 'SU-4', name: 'Sue', createdAt: day(3) })
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
  assert.deepEqual(rows.map((p) => p.id).sort(), ['a-lee', 'p-kid', 'p-teen', 's-ann', 's-bob', 's-sue'])
  await h.undo('sam')
  await h.undo('bob')
  const kid = rows.find((p) => p.id === 'p-kid')
  assert.deepEqual([kid?.ownerUserId, kid?.ownUserId], ['main', 'kid'])
})

test('a household from a merge, held by someone separated from another household, with a list of someone separated from it: only the list goes, each repeats the household its own person is from', async () => {
  const h = household({ teen: 'jellyfin', sam: 'jellyfin' }), rows = h.prisma.jellyfinProfile.rows
  Object.assign(h.get('main'), APP.nuvio)
  Object.assign(h.get('sam'), { ...onceServerUser('SS-1'), jellyfinServerUrl: 'http://other.test/jellyfin' })
  h.person('bob', { providerType: 'jellyfin', ...onceServerUser('BO-3'), jellyfinServerUrl: 'http://other.test/jellyfin' })
  h.profile('p-mia', 'Mia', 'DD-3', null)
  for (const p of rows) p.createdAt = day(2)
  const row = { accountId: 'default', token: 'enc:t', needsPin: false, ownUserId: null, skip: false }
  rows.push({ ...row, id: 's-bob', ownerUserId: 'sam', jellyfinUserId: 'BO-3', name: 'Bob', ownUserId: 'bob', createdAt: day(0) })
  await h.merge('bob', 'main')
  await h.restart()
  rows.push({ ...row, id: 't-kid', ownerUserId: 'teen', jellyfinUserId: 'BB-1', name: 'Kid', createdAt: day(3) }, { ...row, id: 't-mia', ownerUserId: 'teen', jellyfinUserId: 'DD-3', name: 'Mia', createdAt: day(3) })
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 2)
  assert.deepEqual(rows.map((p) => p.id).sort(), ['p-kid', 'p-mia', 'p-teen', 's-bob'])
})

test('an older merge of the first main user into someone added again as that same server user: the undo gives the profile back, and the one kept keeps the household they had before', async () => {
  // [their list made (null: they have none), donor's list made, whose the profile is after the undo, a start handed the donor's on]
  for (const [made, first, theirs, handed] of [[6, 1, 'main'], [4, 1, 'sam'], [6, 5.5, 'sam'], [null, 1, 'sam'], [6, 1, 'sam', true]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    for (const p of rows) p.createdAt = day(first)
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
    row('p-mia', 'main', 'DD-4', null, day(first))
    row('p1-main', 'kid1', 'AA-0', 'main', day(5))
    row('p1-mia', 'kid1', 'dd4', null, day(5))
    Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), ...APP.stremio })
    if (made) row('s-kid', 'sam', 'BB-1', 'kid', day(made))
    if (made) row('s-mia', 'sam', 'DD-4', null, day(made))
    if (handed) rows.splice(0, rows.length, ...rows.filter((p) => p.id !== 'p-kid' && p.id !== 'p-mia'))
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('sam', 'main')
    if (!made || handed) for (const p of rows) if (/^p-/.test(p.id)) p.ownerUserId = 'main'
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, theirs, `${made} ${first}`)
    if (theirs !== 'main') continue
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
    assert.ok(rows.some((p) => p.id === 's-mia' && p.ownerUserId === 'sam'))
    assert.ok(rows.some((p) => p.id === 's-kid' && p.ownerUserId === 'sam'))
  }
})

test('an older merge whose survivor is signed in to another configuration by now, as someone on the list they had of it: that row stays theirs at the undo', async () => {
  const [C1, C2] = ['11111111-2222-3333-4444-555555555555', '99999999-8888-7777-6666-555555555555']
  for (const [at, goes, was = C1] of [[C2, false], [C1, true], [null, true], [C2, true, null]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    neverServerUser(h.get('sam'))
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
    row('p1-main', 'kid1', 'AA-0', 'main', day(5))
    row('p1-mia', 'kid1', 'DD-4', null, day(5))
    row('s-sue', 'sam', 'YY-8', null, day(3))
    Object.assign(h.get('main'), { ...APP.nuvio, aioConfigId: was })
    await h.oldMerge('sam', 'main')
    // Signed in to the donor's household before the start, so theirs waits under the gone id, and then elsewhere.
    for (const p of rows) if (p.id === 'p-kid') p.ownerUserId = 'main'
    row('s-mia', 'sam', 'DD-4', null, new Date(Date.now() + 2e7))
    Object.assign(h.get('sam'), { ...onceServerUser('YY-8'), providerType: 'jellyfin', aioConfigId: at })
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, 'main', String(at))
    assert.equal(rows.find((p) => p.id === 's-sue').ownerUserId, goes ? 'main' : 'sam', String(at))
  }
})

test('an older merge whose survivor had a household elsewhere and signed in to one of two since: the undo gives the profile back all the same', async () => {
  // Nobody is on both lists there. With nothing from before it goes back; otherwise the row for whoever has the profile's list says it, also once they were merged into someone.
  for (const [names, away, theirs, elsewhere = true] of [['kid', false, 'main', false], ['kid1', false, 'main'], ['kid1', true, 'main'], ['kid', false, 'sam'], ['kid', true, 'sam'], ['third', true, 'sam']]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    rows.splice(0, rows.length, ...rows.filter((p) => p.id === 'p-kid'))
    neverServerUser(h.get('sam'))
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
    row('p1-main', 'kid1', 'AA-0', 'main', day(5))
    if (elsewhere) row('s-own', 'sam', 'YY-8', null, day(6))
    Object.assign(h.get('main'), APP.nuvio)
    await h.oldMerge('sam', 'main')
    // Signed in before the start: the household waits under the gone id.
    for (const p of rows) if (p.id === 'p-kid') p.ownerUserId = 'main'
    Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
    row('s-kid', 'sam', names === 'third' ? 'ZZ-9' : 'BB-1', names, new Date(Date.now() + 2e7))
    if (away) await h.merge('third', 'kid1')
    // Someone else's list, whose owner that row is for.
    if (names === 'third') {
      h.person('zed', { ...onceServerUser('ZZ-9'), ...APP.stremio })
      row('z-main', 'zed', 'AA-0', 'sam', day(5))
      await h.merge('third', 'zed')
    }
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, theirs, `${names} ${away}`)
    if (away) await h.undo('third')
    assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
    assert.ok(rows.some((p) => p.id === 's-kid' && p.ownerUserId === 'sam'))
  }
})

test('an older merge into someone who was on that server before the donor was, and is signed in there as someone else by now: the undo gives the profile back, and they keep their household', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  for (const p of rows) p.createdAt = day(3)
  const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
  h.person('kid1', { ...onceServerUser('BB-1'), ...APP.nuvio })
  row('p-mia', 'main', 'DD-4', null, day(3))
  row('p1-main', 'kid1', 'AA-0', 'main', day(5))
  row('p1-mia', 'kid1', 'DD-4', null, day(5))
  // Mia, with everyone else there on their list.
  Object.assign(h.get('sam'), { ...onceServerUser('DD-4'), ...APP.stremio })
  row('s-main', 'sam', 'AA-0', null, day(2))
  row('s-kid', 'sam', 'BB-1', null, day(2))
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  Object.assign(h.get('sam'), { ...onceServerUser('AA-0'), providerType: 'jellyfin' })
  row('s-mia', 'sam', 'DD-4', null, new Date(Date.now() + 2e7))
  await h.undo('sam')
  assert.equal(rows.find((p) => p.id === 'p1-main').ownUserId, 'main')
  assert.equal(await jellyfinProfiles.repairEchoedHouseholds(h.prisma, 'default'), 0)
  assert.deepEqual(rows.filter((p) => p.ownerUserId === 'sam').map((p) => p.id), ['s-main', 's-kid', 's-mia'])
})

test('older merges in a chain, and the last one kept signed in since: a row for themselves goes back where it can be from the household of whoever was merged into the donor before', async () => {
  const C2 = '99999999-8888-7777-6666-555555555555'
  for (const [as, where, goes] of [['BB-1', '11111111-2222-3333-4444-555555555555', true], ['EE-5', '11111111-2222-3333-4444-555555555555', true], ['EE-5', C2, false]]) {
    const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
    const row = (id, ownerUserId, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId, jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
    neverServerUser(h.get('sam'))
    rows.splice(0, rows.length)
    row('p-kid', 'main', 'BB-1', null, day(1))
    row('p-new', 'main', 'EE-5', null, day(1))
    row('t-main', 'third', 'AA-0', 'main', day(5))
    Object.assign(h.get('main'), { ...APP.stremio, aioConfigId: '11111111-2222-3333-4444-555555555555' })
    h.get('kid').aioConfigId = '88888888-8888-7777-6666-555555555555'
    await h.oldMerge('kid', 'main')
    await h.oldMerge('sam', 'kid')
    await h.restart()
    row('k-old', 'kid', 'WW-7', null, day(1))
    Object.assign(h.get('sam'), { ...onceServerUser(as), providerType: 'jellyfin', aioConfigId: where })
    row('s-third', 'sam', 'VV-6', 'third', new Date(Date.now() + 2e7))
    await h.undo('sam')
    assert.equal(rows.find((p) => p.id === 't-main').ownUserId, 'kid', String([as, where]))
    assert.equal(rows.find((p) => p.jellyfinUserId === as).ownerUserId, goes ? 'kid' : 'sam', String([as, where]))
  }
})

test('an older merge of the main person into someone on whose own list the profile is, and a start handed their household on: nothing says it was theirs, and it stays', async () => {
  const h = household({ kid: 'nuvio', sam: 'stremio' }), rows = h.prisma.jellyfinProfile.rows
  const row = (id, jellyfinUserId, ownUserId, createdAt) => rows.push({ id, accountId: 'default', ownerUserId: 'sam', jellyfinUserId, name: id, token: 'enc:t', ownUserId, skip: false, createdAt })
  Object.assign(h.get('sam'), { ...onceServerUser('EE-5'), ...APP.stremio })
  row('s-main', 'AA-0', 'main', day(5))
  row('s-mia', 'DD-4', null, day(5))
  Object.assign(h.get('main'), APP.nuvio)
  await h.oldMerge('sam', 'main')
  Object.assign(h.get('sam'), { ...onceServerUser('DD-4'), providerType: 'jellyfin' })
  row('s-new', 'EE-5', null, new Date(Date.now() + 2e7))
  await h.undo('sam')
  assert.equal(rows.find((p) => p.id === 's-main').ownUserId, 'sam')
})
