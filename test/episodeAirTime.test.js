'use strict'

// When an episode counts as out (server/utils/dateUtils.js airedAt): its air
// time when the date has one, the start of that day where the account is when
// it has none. New-episode alerts, Coming up and Continue Watching's Up next
// all go by it.

const test = require('node:test')
const assert = require('node:assert/strict')
const { airedAt } = require('../server/utils/dateUtils')
const { hasAired } = require('../server/utils/continueWatching')

const { latestReleasedEpisode, nextUpcomingEpisode } = require('../server/utils/episodeAlerts')

const at = (iso) => Date.parse(iso)
const label = (ep) => (ep ? `S${ep.season}E${ep.episode}` : null)
const ZONES = ['America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Tokyo', 'Australia/Sydney']

test('a date with a time of day is that moment, wherever the account is', () => {
  for (const tz of ZONES) {
    assert.equal(airedAt('2026-12-27T15:30:00.000Z', tz), at('2026-12-27T15:30:00Z'), tz)
    assert.equal(airedAt('2026-12-27T00:01:00.000Z', tz), at('2026-12-27T00:01:00Z'), tz)
    assert.equal(airedAt(new Date('2026-12-28T01:00:00Z'), tz), at('2026-12-28T01:00:00Z'), tz)
  }
})

test('a date with no time is out when that day starts where the account is', () => {
  const starts = {
    'America/Los_Angeles': '2026-12-24T08:00:00Z',
    'America/New_York': '2026-12-24T05:00:00Z',
    'Europe/London': '2026-12-24T00:00:00Z',
    'Asia/Tokyo': '2026-12-23T15:00:00Z',
    'Australia/Sydney': '2026-12-23T13:00:00Z',
  }
  for (const [tz, start] of Object.entries(starts)) {
    for (const iso of ['2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00Z', '2026-12-24']) assert.equal(airedAt(iso, tz), at(start), `${iso} ${tz}`)
  }
  // Summer time: the same rule an hour earlier.
  assert.equal(airedAt('2026-07-30T00:00:00.000Z', 'America/Los_Angeles'), at('2026-07-30T07:00:00Z'))
  assert.equal(airedAt('2026-07-30T00:00:00.000Z', 'Europe/London'), at('2026-07-29T23:00:00Z'))
})

test('the day still starts at midnight on the days the clocks change', () => {
  // Sydney: clocks go forward at 2am on Oct 4 2026 and back at 3am on Apr 5 2026.
  assert.equal(airedAt('2026-10-04T00:00:00.000Z', 'Australia/Sydney'), at('2026-10-03T14:00:00Z'))
  assert.equal(airedAt('2026-10-05T00:00:00.000Z', 'Australia/Sydney'), at('2026-10-04T13:00:00Z'))
  assert.equal(airedAt('2026-04-05T00:00:00.000Z', 'Australia/Sydney'), at('2026-04-04T13:00:00Z'))
  assert.equal(airedAt('2026-04-06T00:00:00.000Z', 'Australia/Sydney'), at('2026-04-05T14:00:00Z'))
  // Los Angeles: forward on Mar 8 2026, back on Nov 1 2026.
  assert.equal(airedAt('2026-03-08T00:00:00.000Z', 'America/Los_Angeles'), at('2026-03-08T08:00:00Z'))
  assert.equal(airedAt('2026-03-09T00:00:00.000Z', 'America/Los_Angeles'), at('2026-03-09T07:00:00Z'))
  assert.equal(airedAt('2026-11-01T00:00:00.000Z', 'America/Los_Angeles'), at('2026-11-01T07:00:00Z'))
  assert.equal(airedAt('2026-11-02T00:00:00.000Z', 'America/Los_Angeles'), at('2026-11-02T08:00:00Z'))
  // London: forward on Mar 29 2026, back on Oct 25 2026.
  assert.equal(airedAt('2026-03-29T00:00:00.000Z', 'Europe/London'), at('2026-03-29T00:00:00Z'))
  assert.equal(airedAt('2026-03-30T00:00:00.000Z', 'Europe/London'), at('2026-03-29T23:00:00Z'))
  assert.equal(airedAt('2026-10-25T00:00:00.000Z', 'Europe/London'), at('2026-10-24T23:00:00Z'))
  assert.equal(airedAt('2026-10-26T00:00:00.000Z', 'Europe/London'), at('2026-10-26T00:00:00Z'))
  // Havana: midnight itself is skipped on Mar 8 2026 (the day starts at 1am)
  // and comes round twice on Nov 1 2026 (the day starts at the first one).
  assert.equal(airedAt('2026-03-08T00:00:00.000Z', 'America/Havana'), at('2026-03-08T05:00:00Z'))
  assert.equal(airedAt('2026-11-01T00:00:00.000Z', 'America/Havana'), at('2026-11-01T04:00:00Z'))
  assert.equal(airedAt('2026-11-02T00:00:00.000Z', 'America/Havana'), at('2026-11-02T05:00:00Z'))
})

test('episodes that came out together carry a few seconds past midnight and are still a day', () => {
  // A season dropped on one day: 00:00:00, 00:00:01, 00:00:02 ... keeps the order.
  for (const iso of ['2026-06-25T00:00:01.000Z', '2026-06-25T00:00:07.000Z', '2026-06-25T00:00:59.000Z']) {
    assert.equal(airedAt(iso, 'America/Los_Angeles'), at('2026-06-25T07:00:00Z'), iso)
    assert.equal(airedAt(iso, 'Australia/Sydney'), at('2026-06-24T14:00:00Z'), iso)
  }
  const season = [1, 2, 3].map((n) => ({ season: 5, episode: n, released: `2026-06-25T00:00:0${n - 1}.000Z` }))
  // 5pm on June 24 in Los Angeles: nothing is out yet, all three are still to come.
  assert.equal(latestReleasedEpisode(season, at('2026-06-25T00:30:00Z'), 'America/Los_Angeles'), null)
  assert.equal(label(nextUpcomingEpisode(season, at('2026-06-25T00:30:00Z'), 'America/Los_Angeles')), 'S5E1')
  assert.equal(hasAired(season[2], at('2026-06-25T00:30:00Z'), 'America/Los_Angeles'), false)
  // June 25 has started there: the whole season is out.
  assert.equal(label(latestReleasedEpisode(season, at('2026-06-25T07:00:00Z'), 'America/Los_Angeles')), 'S5E3')
  assert.equal(nextUpcomingEpisode(season, at('2026-06-25T07:00:00Z'), 'America/Los_Angeles'), null)
})

test('an unreadable date has no air time; an unknown time zone falls back instead of throwing', () => {
  for (const bad of [null, undefined, '', 'not a date']) assert.equal(airedAt(bad, 'America/New_York'), null)
  assert.equal(airedAt('2026-12-24T00:00:00.000Z', 'Not/AZone'), airedAt('2026-12-24T00:00:00.000Z'))
  assert.equal(airedAt('2026-12-24T15:30:00.000Z', 'Not/AZone'), at('2026-12-24T15:30:00Z'))
})

test('Up next holds a dated episode back until its own day, not the evening before', () => {
  const ep = { released: '2026-07-30T00:00:00.000Z' }
  // 5pm on July 29 in Los Angeles is already July 30 in UTC.
  assert.equal(hasAired(ep, at('2026-07-30T00:30:00Z'), 'America/Los_Angeles'), false)
  assert.equal(hasAired(ep, at('2026-07-30T06:59:00Z'), 'America/Los_Angeles'), false)
  assert.equal(hasAired(ep, at('2026-07-30T07:00:00Z'), 'America/Los_Angeles'), true)
  // An episode with an air time is offered from that time on, in every zone.
  const timed = { released: '2026-12-27T15:30:00.000Z' }
  for (const tz of ZONES) {
    assert.equal(hasAired(timed, at('2026-12-27T15:29:00Z'), tz), false, tz)
    assert.equal(hasAired(timed, at('2026-12-27T15:30:00Z'), tz), true, tz)
  }
})

test('an episode airing later today is still to come; one that aired last night is out', () => {
  // Sunday 15:30 UTC: 10:30 in the morning in New York.
  const anime = [
    { season: 1, episode: 11, released: '2026-12-20T15:30:00.000Z' },
    { season: 1, episode: 12, released: '2026-12-27T15:30:00.000Z' },
    { season: 1, episode: 13, released: '2027-01-03T15:30:00.000Z' },
  ]
  const justAfterMidnight = at('2026-12-27T05:10:00Z') // 00:10 Sunday in New York
  assert.equal(label(latestReleasedEpisode(anime, justAfterMidnight, 'America/New_York')), 'S1E11')
  assert.equal(label(nextUpcomingEpisode(anime, justAfterMidnight, 'America/New_York')), 'S1E12')
  const afterItAired = at('2026-12-27T15:31:00Z')
  assert.equal(label(latestReleasedEpisode(anime, afterItAired, 'America/New_York')), 'S1E12')
  assert.equal(label(nextUpcomingEpisode(anime, afterItAired, 'America/New_York')), 'S1E13')

  // Monday 01:00 UTC: 8 in the evening on Sunday in New York.
  const primeTime = [
    { season: 5, episode: 3, released: '2026-12-21T01:00:00.000Z' },
    { season: 5, episode: 4, released: '2026-12-28T01:00:00.000Z' },
  ]
  assert.equal(label(latestReleasedEpisode(primeTime, at('2026-12-28T00:59:00Z'), 'America/New_York')), 'S5E3')
  assert.equal(label(latestReleasedEpisode(primeTime, at('2026-12-28T01:05:00Z'), 'America/New_York')), 'S5E4')
  assert.equal(nextUpcomingEpisode(primeTime, at('2026-12-28T01:05:00Z'), 'America/New_York'), null)
})

test('an episode with only a date is out on that day where the account is; undated ones are left out', () => {
  const dated = [
    { season: 2, episode: 1, released: '2026-12-17T00:00:00.000Z' },
    { season: 2, episode: 2, released: '2026-12-24T00:00:00.000Z' },
    { season: 2, episode: 3, released: null },
    { season: 2, episode: 4 },
  ]
  // 4pm on Dec 23 in Los Angeles: Dec 24 has started in UTC, not there.
  assert.equal(label(latestReleasedEpisode(dated, at('2026-12-24T00:00:00Z'), 'America/Los_Angeles')), 'S2E1')
  assert.equal(label(nextUpcomingEpisode(dated, at('2026-12-24T00:00:00Z'), 'America/Los_Angeles')), 'S2E2')
  assert.equal(label(latestReleasedEpisode(dated, at('2026-12-24T08:00:00Z'), 'America/Los_Angeles')), 'S2E2')
  // Sydney is already on Dec 24 while UTC is still on Dec 23.
  assert.equal(label(latestReleasedEpisode(dated, at('2026-12-23T13:00:00Z'), 'Australia/Sydney')), 'S2E2')
  assert.equal(nextUpcomingEpisode(dated, at('2026-12-24T08:00:00Z'), 'America/Los_Angeles'), null)
})

// ---- the whole check, against a stand-in database ----

const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('in' in v) return v.in.includes(row[k])
    if ('gte' in v) return row[k] != null && row[k] >= v.gte
    if ('not' in v) return (row[k] ?? null) !== v.not
    return matches(row, v) // a compound unique key
  }
  return (row[k] ?? null) === (v ?? null)
})
function table(rows = []) {
  const t = {
    rows,
    findMany: async ({ where, orderBy } = {}) => {
      const out = rows.filter((r) => matches(r, where))
      const key = orderBy && Object.keys(orderBy)[0]
      if (key) out.sort((a, b) => (orderBy[key] === 'desc' ? -1 : 1) * (a[key] - b[key]))
      return out.map((r) => ({ ...r }))
    },
    findFirst: async (q = {}) => (await t.findMany(q))[0] || null,
    findUnique: async ({ where }) => { const r = rows.find((x) => matches(x, where)); return r ? { ...r } : null },
    create: async ({ data }) => { rows.push({ ...data }); return data },
    update: async ({ where, data }) => { const r = rows.find((x) => matches(x, where)); if (!r) throw new Error('not found'); Object.assign(r, data); return r },
  }
  return t
}

test('the alert waits for the air time, fires once after it, and Coming up keeps the episode until then', async (t) => {
  const prisma = {}
  for (const name of ['user', 'appAccount', 'episodeWatchHistory', 'showEpisodeAlertState', 'mutedShow', 'episodeAlert']) prisma[name] = table()
  // An id of its own: the account's time zone is remembered for a minute.
  prisma.appAccount.rows.push({ id: 'air-time', sync: { accountTimezone: 'America/New_York' } })
  prisma.episodeWatchHistory.rows.push({ accountId: 'air-time', userId: 'maya', showId: 'tt0000001', showName: 'Sunday Show', poster: null, season: 1, episode: 11, videoId: 'tt0000001:1:11', watchedAt: new Date('2026-12-21T02:00:00Z') })
  prisma.showEpisodeAlertState.rows.push({ accountId: 'air-time', showId: 'tt0000001', lastSeason: 1, lastEpisode: 11 })

  const notify = require('../server/utils/notify')
  const pushMod = require('../server/utils/pushNotifications')
  const realFetch = notify.fetchMetadata
  const realAccount = pushMod.sendPushToAccount
  const sent = []
  notify.fetchMetadata = async () => ({
    title: 'Sunday Show', poster: null,
    allEpisodes: [
      { season: 1, episode: 11, released: '2026-12-20T15:30:00.000Z' },
      { season: 1, episode: 12, released: '2026-12-27T15:30:00.000Z', title: 'Twelve' },
      { season: 1, episode: 13, released: '2027-01-03T15:30:00.000Z' },
    ],
  })
  pushMod.sendPushToAccount = async (_p, _a, payload) => { sent.push(payload.body) }
  delete require.cache[require.resolve('../server/utils/episodeAlerts')]
  t.mock.timers.enable({ apis: ['Date'], now: at('2026-12-27T05:10:00Z') })
  try {
    const { checkForNewEpisodes } = require('../server/utils/episodeAlerts')
    const state = () => prisma.showEpisodeAlertState.rows[0]

    // 00:10 on Sunday in New York: the episode's day has begun, the episode has not.
    assert.equal(await checkForNewEpisodes(prisma), 0)
    assert.deepEqual(sent, [])
    assert.equal(prisma.episodeAlert.rows.length, 0)
    assert.deepEqual([state().lastEpisode, state().nextEpisode, state().nextAirDate.toISOString()], [11, 12, '2026-12-27T15:30:00.000Z'])

    // Half an hour after it aired.
    t.mock.timers.setTime(at('2026-12-27T16:00:00Z'))
    assert.equal(await checkForNewEpisodes(prisma), 1)
    assert.deepEqual(sent, ['S01E12 · Twelve is out'])
    assert.deepEqual(prisma.episodeAlert.rows.map((r) => [r.season, r.episode]), [[1, 12]])
    assert.deepEqual([state().lastEpisode, state().nextEpisode], [12, 13])

    // The next check says nothing more.
    t.mock.timers.setTime(at('2026-12-27T22:00:00Z'))
    assert.equal(await checkForNewEpisodes(prisma), 0)
    assert.equal(sent.length, 1)
  } finally {
    notify.fetchMetadata = realFetch
    pushMod.sendPushToAccount = realAccount
    delete require.cache[require.resolve('../server/utils/episodeAlerts')]
  }
})
