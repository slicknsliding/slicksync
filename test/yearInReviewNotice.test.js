const test = require('node:test')
const assert = require('node:assert/strict')
const { checkYearInReviewNotice, noticeText } = require('../server/utils/yearInReviewNotice')

// Just enough of Prisma: the account settings (read and written back), the
// people, the three watch tables the recap reads, and the bell.
function fakePrisma(sync = {}, { movies = [], episodes = [], activity = [] } = {}) {
  const state = { sync: JSON.stringify({ accountTimezone: 'UTC', ...sync }) }
  const rows = []
  const find = (k) => rows.find((r) => r.accountId === k.accountId && r.dedupeKey === k.dedupeKey)
  return {
    rows,
    state,
    appAccount: {
      findUnique: async () => ({ sync: state.sync }),
      findFirst: async () => ({ sync: state.sync }),
      update: async ({ data }) => { state.sync = typeof data.sync === 'string' ? data.sync : JSON.stringify(data.sync) },
    },
    user: { findMany: async ({ where }) => (where.excludeFromHouseholdStats ? [] : [{ id: 'u1', username: 'Sam' }, { id: 'u2', username: 'Ana' }]) },
    watchActivity: { findMany: async () => activity },
    movieWatchHistory: { findMany: async () => movies },
    episodeWatchHistory: { findMany: async () => episodes },
    notificationDigestEntry: { create: async () => ({}) },
    notification: {
      upsert: async ({ where, create }) => find(where.accountId_dedupeKey) || (rows.push(create), create),
      create: async ({ data }) => (rows.push(data), data),
    },
  }
}

const watched = {
  movies: [
    { userId: 'u1', itemId: 'tt1', itemName: 'A', watchedAt: new Date('2026-03-04T20:00:00Z'), completed: true },
    { userId: 'u2', itemId: 'tt2', itemName: 'B', watchedAt: new Date('2026-07-04T20:00:00Z'), completed: true },
  ],
  episodes: [{ userId: 'u2', showId: 'tt9', showName: 'Show', watchedAt: new Date('2026-11-01T20:00:00Z') }],
}

test('on January 1 last year is announced once, linking to that year', async () => {
  const p = fakePrisma({}, watched)
  const jan1 = new Date('2027-01-01T03:00:00Z')
  assert.equal(await checkYearInReviewNotice(p, 'acc', jan1), 'sent')
  assert.equal(p.rows.length, 1)
  assert.equal(p.rows[0].title, 'Your 2026 Year in Review is ready')
  assert.equal(p.rows[0].body, '3 titles across 2 people. Open it to share the picture.')
  assert.equal(p.rows[0].url, '/metrics?year=2026')
  assert.equal(p.rows[0].type, 'recap')
  // The six-hour check runs again: nothing more.
  assert.equal(await checkYearInReviewNotice(p, 'acc', new Date('2027-01-01T09:00:00Z')), 'already')
  assert.equal(p.rows.length, 1)
})

test('outside January nothing is sent', async () => {
  const p = fakePrisma({}, watched)
  assert.equal(await checkYearInReviewNotice(p, 'acc', new Date('2026-12-31T12:00:00Z')), 'not-january')
  assert.equal(await checkYearInReviewNotice(p, 'acc', new Date('2027-02-01T12:00:00Z')), 'not-january')
  assert.equal(p.rows.length, 0)
})

test('the account timezone decides when January starts', async () => {
  // 03:00 UTC on Jan 1 is still Dec 31 in New York.
  const p = fakePrisma({ accountTimezone: 'America/New_York' }, watched)
  assert.equal(await checkYearInReviewNotice(p, 'acc-ny', new Date('2027-01-01T03:00:00Z')), 'not-january')
  assert.equal(p.rows.length, 0)
})

test('the switch is on unless turned off', async () => {
  const p = fakePrisma({ notifyOnYearInReview: false }, watched)
  assert.equal(await checkYearInReviewNotice(p, 'acc', new Date('2027-01-01T03:00:00Z')), 'off')
  assert.equal(p.rows.length, 0)
})

test('a year with nothing watched is marked done without a notice', async () => {
  const p = fakePrisma()
  assert.equal(await checkYearInReviewNotice(p, 'acc', new Date('2027-01-02T03:00:00Z')), 'empty')
  assert.equal(p.rows.length, 0)
  assert.equal(JSON.parse(p.state.sync).lastYearInReviewYear, 2026)
})

test('the wording counts one title and one person in the singular', () => {
  assert.equal(noticeText(2026, 1, 1).body, '1 title across 1 person. Open it to share the picture.')
})
