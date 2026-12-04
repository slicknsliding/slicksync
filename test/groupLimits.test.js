// Limits for a whole group (server/utils/groupLimits.js): the stricter of a
// person's own and their groups' limits, and the switch that takes everyone off.
const test = require('node:test')
const assert = require('node:assert/strict')
const gl = require('../server/utils/groupLimits')
const st = require('../server/utils/screenTime')
const { getAccountDateString } = require('../server/utils/dateUtils')

const TZ = 'America/Los_Angeles'
const MON_NOON_LA = new Date('2026-10-05T19:00:00Z')
const group = (id, name, userIds) => ({ id, name, userIds })

test('minutes: the smaller wins, on the days either asked for', () => {
  const a = st.cleanLimit({ minutes: 120, days: [1, 2] })
  const b = st.cleanLimit({ minutes: 90, days: [] })
  assert.deepEqual(gl.mergeLimits([a, b]), { minutes: 90, days: [] })
  assert.deepEqual(gl.mergeLimits([a, st.cleanLimit({ minutes: 150, days: [3] })]), { minutes: 120, days: [1, 2, 3] })
  assert.equal(gl.mergeLimits([null, null]), null)
})

test('pausing: either one pauses, back on at the later time, stop playing if either asks', () => {
  const a = st.cleanLimit({ minutes: 60, days: [], onReach: 'pause', resumeAt: '07:00' })
  const b = st.cleanLimit({ minutes: 90, days: [], onReach: 'pause', stopPlaying: true })
  const c = st.cleanLimit({ minutes: 120, days: [] })
  assert.deepEqual(gl.mergeLimits([a, b]), { minutes: 60, days: [], onReach: 'pause', resumeAt: '07:00', stopPlaying: true })
  assert.equal(gl.mergeLimits([c, b]).onReach, 'pause')
  assert.equal(gl.mergeLimits([c, c]).onReach, undefined)
})

test('bedtime: the earlier start and later end, on every night either sets', () => {
  const a = st.cleanLimit({ bedtime: { from: '21:00', to: '07:00', days: [0, 1, 2, 3, 4] } })
  const b = st.cleanLimit({ bedtime: { from: '20:00', to: '06:00', days: [5, 6] } })
  assert.deepEqual(gl.mergeLimits([a, b]).bedtime, { from: '20:00', to: '07:00', days: [] })
  // One alone is kept as it is.
  assert.deepEqual(gl.mergeLimits([a, st.cleanLimit({ minutes: 30, days: [] })]).bedtime, a.bedtime)
  // Windows that don't touch can't be one: the longer stands.
  const nap = st.cleanLimit({ bedtime: { from: '13:00', to: '15:00', days: [] } })
  const night = st.cleanLimit({ bedtime: { from: '21:00', to: '07:00', days: [] } })
  assert.deepEqual(gl.mergeLimits([nap, night]).bedtime, night.bedtime)
})

test('age: the lowest rating, unrated blocked if either blocks it', () => {
  assert.deepEqual(gl.mergeAges([{ maxAge: 17 }, { maxAge: 13, blockUnrated: true }]), { maxAge: 13, blockUnrated: true })
  assert.deepEqual(gl.mergeAges([null, { maxAge: 10 }]), { maxAge: 10 })
  assert.equal(gl.mergeAges([null]), null)
})

test('applyGroupLimits: members get the stricter limits, others and the stored settings are untouched', () => {
  const cfg = {
    screenTime: { mia: { minutes: 150, days: [] } },
    ageLimits: { leo: { maxAge: 17 } },
    groupScreenTime: { kids: { minutes: 120, days: [] }, teens: { minutes: 90, days: [] } },
    groupAgeLimits: { kids: { maxAge: 13 } },
  }
  const groups = [group('kids', 'Kids', ['mia', 'leo']), group('teens', 'Teens', ['mia']), group('adults', 'Adults', ['kai'])]
  const eff = gl.applyGroupLimits(cfg, groups)
  assert.equal(eff.screenTime.mia.minutes, 90)
  assert.equal(eff.screenTime.leo.minutes, 120)
  assert.equal(eff.screenTime.kai, undefined)
  assert.equal(eff.ageLimits.mia.maxAge, 13)
  assert.equal(eff.ageLimits.leo.maxAge, 13)
  assert.equal(cfg.screenTime.mia.minutes, 150)
  assert.equal(gl.applyGroupLimits(cfg, []), cfg)
  assert.deepEqual(gl.fromGroupsFor(cfg, groups, 'mia').map((g) => g.name), ['Kids', 'Teens'])
  assert.equal(gl.fromGroupsFor(cfg, groups, 'kai').length, 0)
})

test('describeLimits puts a group’s limits in a line', () => {
  assert.equal(gl.describeLimits({ minutes: 120, days: [], bedtime: { from: '21:00', to: '07:00', days: [] } }, { maxAge: 13 }), '2 hours a day · bedtime 9 PM · nothing rated above PG-13')
  assert.equal(gl.describeLimits(null, null), null)
})

test('serverLevelFor matches the server’s own rating list by name', () => {
  const levels = [{ value: 5, label: 'G · TV-G' }, { value: 13, label: 'PG-13' }]
  assert.equal(gl.serverLevelFor(levels, 13), 13)
  assert.equal(gl.serverLevelFor(levels, 0), 5)
  assert.equal(gl.serverLevelFor(levels, 17), null)
})

// A small account: settings kept as a string, people, groups.
function world({ sync, users, groups, activity = [] }) {
  let cfg = { accountTimezone: TZ, ...sync }
  const notes = []
  const prisma = {
    appAccount: {
      findMany: async () => [{ id: 'acc', sync: JSON.stringify(cfg) }],
      findUnique: async () => ({ sync: JSON.stringify(cfg) }),
      update: async ({ data }) => { cfg = JSON.parse(data.sync) },
    },
    group: { findMany: async () => groups.map((g) => ({ id: g.id, name: g.name, userIds: JSON.stringify(g.userIds) })) },
    user: {
      findMany: async ({ where }) => users.filter((u) => where.id.in.includes(u.id)),
      findFirst: async ({ where }) => users.find((u) => u.id === where.id),
      updateMany: async ({ where, data }) => { users.filter((u) => where.id.in.includes(u.id)).forEach((u) => Object.assign(u, data)) },
    },
    watchActivity: {
      groupBy: async ({ where }) => {
        const sums = new Map()
        for (const a of activity) {
          if (!where.userId.in.includes(a.userId) || a.date < where.date.gte) continue
          sums.set(a.userId, (sums.get(a.userId) || 0) + a.watchTimeSeconds)
        }
        return [...sums].map(([userId, s]) => ({ userId, _sum: { watchTimeSeconds: s } }))
      },
    },
    notification: {
      findUnique: async ({ where }) => notes.find((n) => n.dedupeKey === where.accountId_dedupeKey.dedupeKey) || null,
      upsert: async ({ create }) => (notes.push(create), create),
      create: async ({ data }) => (notes.push(data), data),
    },
  }
  return { prisma, notes, users, get cfg() { return cfg } }
}

test('a group’s limit alerts for each member, and for someone who joins later', async () => {
  const users = [{ id: 'mia', username: 'Mia' }, { id: 'leo', username: 'Leo' }]
  const groups = [group('kids', 'Kids', ['mia'])]
  const when = (u, m) => ({ userId: u, watchTimeSeconds: m * 60, date: new Date(getAccountDateString(MON_NOON_LA, TZ)) })
  const w = world({ sync: { groupScreenTime: { kids: { minutes: 60, days: [] } } }, users, groups, activity: [when('mia', 70), when('leo', 70)] })
  const emit = async () => {}
  assert.equal(await st.checkScreenTime(w.prisma, { now: MON_NOON_LA, emit }), 1)
  assert.match(w.notes[0].title, /Mia reached today's 60-minute limit/)
  groups[0].userIds.push('leo')
  assert.equal(await st.checkScreenTime(w.prisma, { now: new Date(MON_NOON_LA.getTime() + 60000), emit }), 1)
  assert.match(w.notes[1].title, /Leo reached/)
})

test('the stricter of own and group limits is the one that counts', async () => {
  const users = [{ id: 'mia', username: 'Mia' }]
  const w = world({
    sync: { screenTime: { mia: { minutes: 150, days: [] } }, groupScreenTime: { kids: { minutes: 60, days: [] } } },
    users, groups: [group('kids', 'Kids', ['mia'])],
    activity: [{ userId: 'mia', watchTimeSeconds: 70 * 60, date: new Date(getAccountDateString(MON_NOON_LA, TZ)) }],
  })
  assert.equal(await st.checkScreenTime(w.prisma, { now: MON_NOON_LA, emit: async () => {} }), 1)
  const view = await st.getLimit(w.prisma, 'acc', 'mia', {})
  assert.equal(view.limit.minutes, 150)
  assert.equal(view.effective.minutes, 60)
  assert.deepEqual(view.fromGroups.map((g) => g.name), ['Kids'])
})

test('switch everyone off: remembers who it switched off, takes joiners off, restores only those', async () => {
  const users = [{ id: 'a', isActive: true }, { id: 'b', isActive: false }, { id: 'c', isActive: true }]
  const groups = [group('kids', 'Kids', ['a', 'b'])]
  const w = world({ sync: {}, users, groups })
  await gl.setSwitchOff(w.prisma, 'acc', 'kids', true)
  assert.deepEqual(users.map((u) => u.isActive), [false, false, true])
  assert.deepEqual(w.cfg.groupSwitchOff.kids.ids, ['a'])
  // Someone joins while it is on: the next check takes them off.
  groups[0].userIds.push('c')
  await st.checkScreenTime(w.prisma, { now: MON_NOON_LA, emit: async () => {} })
  assert.equal(users[2].isActive, false)
  assert.deepEqual(w.cfg.groupSwitchOff.kids.ids.sort(), ['a', 'c'])
  // Someone leaves: back on at the next check.
  groups[0].userIds = ['a', 'b']
  await st.checkScreenTime(w.prisma, { now: MON_NOON_LA, emit: async () => {} })
  assert.equal(users[2].isActive, true)
  // Off: b was already off, so it stays off.
  await gl.setSwitchOff(w.prisma, 'acc', 'kids', false)
  assert.deepEqual(users.map((u) => u.isActive), [true, false, true])
  assert.equal(w.cfg.groupSwitchOff?.kids, undefined)
})

test('switch everyone off takes addons off the people it switched off, and syncs them back', async () => {
  const users = [{ id: 'a', isActive: true }, { id: 'b', isActive: false }]
  const groups = [group('kids', 'Kids', ['a', 'b'])]
  const w = world({ sync: {}, users, groups })
  const calls = []
  gl.useSwitchAddonHooks({
    clear: async (acc, id) => { calls.push(['clear', acc, id]) },
    restore: async (acc, id, name) => { calls.push(['restore', acc, id, name]) },
  })
  try {
    await gl.setSwitchOff(w.prisma, 'acc', 'kids', true)
    await new Promise((r) => setImmediate(r))
    // b was already off: its addons are not this switch's to touch.
    assert.deepEqual(calls, [['clear', 'acc', 'a']])
    await gl.setSwitchOff(w.prisma, 'acc', 'kids', false)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(calls[1], ['restore', 'acc', 'a', 'Kids'])
    assert.equal(calls.length, 2)
  } finally {
    gl.useSwitchAddonHooks(null)
  }
})

test('deleting a group takes its limits and brings its switched-off people back', async () => {
  const users = [{ id: 'a', isActive: true }]
  const groups = [group('kids', 'Kids', ['a'])]
  const w = world({ sync: { groupScreenTime: { kids: { minutes: 30, days: [] } }, groupAgeLimits: { kids: { maxAge: 7 } } }, users, groups })
  await gl.setSwitchOff(w.prisma, 'acc', 'kids', true)
  assert.equal(users[0].isActive, false)
  await gl.forgetGroup(w.prisma, 'acc', 'kids')
  assert.equal(users[0].isActive, true)
  assert.equal(w.cfg.groupScreenTime.kids, undefined)
  assert.equal(w.cfg.groupAgeLimits.kids, undefined)
  assert.equal(w.cfg.groupSwitchOff.kids, undefined)
})

test('after a person’s own age limit is changed by hand, the group’s is looked at again at the next check', async () => {
  gl.forgetForTests()
  let server = { current: null, blockUnrated: false }
  const parental = {
    getAgeLimit: async () => ({ available: true, levels: [{ value: 7, label: 'PG' }, { value: 13, label: 'PG-13' }], current: server.current, blockUnrated: server.blockUnrated }),
    setAgeLimit: async (_p, _d, _a, _id, { value, blockUnrated }) => { server = { current: value, blockUnrated } },
  }
  const w = world({ sync: {}, users: [], groups: [] })
  const person = { id: 'mia', providerType: 'jellyfin', jellyfinServerKind: 'jellyfin' }
  const sync = () => gl.syncJellyfinAge(w.prisma, 'acc', person, { maxAge: 13 }, w.cfg.groupJellyfinAge?.mia, { parental })
  await sync()
  assert.equal(server.current, 13)
  // Their own stricter PG, set in their Limits popup: theirs stands.
  server = { current: 7, blockUnrated: false }
  gl.recheckJellyfinAge('mia')
  await sync()
  await sync()
  assert.equal(server.current, 7)
  assert.equal(w.cfg.groupJellyfinAge?.mia, undefined)
  // Their own taken off again: the group’s PG-13 is back at the next check.
  server = { current: null, blockUnrated: false }
  assert.equal(await sync(), 'unchanged')
  gl.recheckJellyfinAge('mia')
  await sync()
  assert.equal(server.current, 13)
})

test('a real Jellyfin server’s age limit is held at the group’s, then put back', async () => {
  gl.forgetForTests()
  const calls = []
  let server = { current: 17, blockUnrated: false }
  const parental = {
    getAgeLimit: async () => ({ available: true, levels: [{ value: 13, label: 'PG-13' }, { value: 17, label: 'R' }], current: server.current, blockUnrated: server.blockUnrated }),
    setAgeLimit: async (_p, _d, _a, _id, { value, blockUnrated }) => { calls.push([value, blockUnrated]); server = { current: value, blockUnrated } },
  }
  const w = world({ sync: {}, users: [], groups: [] })
  const person = { id: 'mia', providerType: 'jellyfin', jellyfinServerKind: 'jellyfin' }
  await gl.syncJellyfinAge(w.prisma, 'acc', person, { maxAge: 13 }, undefined, { parental })
  assert.deepEqual(calls, [[13, false]])
  assert.deepEqual(w.cfg.groupJellyfinAge.mia.before, { current: 17, blockUnrated: false })
  gl.forgetForTests()
  await gl.syncJellyfinAge(w.prisma, 'acc', person, null, w.cfg.groupJellyfinAge.mia, { parental })
  assert.deepEqual(calls[1], [17, false])
  assert.equal(w.cfg.groupJellyfinAge?.mia, undefined)
})
