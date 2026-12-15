// Follow alerts for a person (server/utils/followWatch.js): only work that is
// already out counts - a title listed for later or a talk-show spot no longer
// becomes the remembered credit and swallows the real release's alert.
const test = require('node:test')
const assert = require('node:assert/strict')
const { checkPerson, releasedWork } = require('../server/utils/followWatch')

const NOW = new Date('2026-12-15T12:00:00Z')
const film = (id, title, date, extra = {}) => ({ id, title, release_date: date, media_type: 'movie', character: 'Lead', ...extra })
const show = (id, name, date, extra = {}) => ({ id, name, first_air_date: date, media_type: 'tv', character: 'Lead', ...extra })

function withCredits(credits, fn) {
  const before = global.fetch
  global.fetch = async (url) => {
    assert.match(String(url), /\/person\/123\/combined_credits/)
    return { ok: true, json: async () => credits }
  }
  return fn().finally(() => { global.fetch = before })
}
const row = (lastSeen) => ({ subjectId: '123', name: 'Ana Actor', lastSeen })

test('a title listed for later and guest spots do not count', () => {
  const work = releasedWork({
    cast: [
      film(1, 'Out Last Year', '2025-06-01'),
      film(2, 'Out This Month', '2026-12-01'),
      film(3, 'Coming 2027', '2027-03-01'),
      show(4, 'Late Night', '2026-12-10', { genre_ids: [10767] }),
      show(5, 'The Awards', '2026-12-11', { genre_ids: [10764] }),
      film(6, 'A Documentary', '2026-12-12', { character: 'Self' }),
      film(7, 'A Retrospective', '2026-12-13', { character: 'Herself (archive footage)' }),
      film(8, 'No Date Yet', ''),
    ],
    crew: [film(9, 'Thanked In', '2026-12-14', { job: 'Thanks' }), film(10, 'Directed', '2026-11-01', { job: 'Director' })],
  }, '2026-12-15')
  assert.deepEqual(work.map((c) => c.id), [2, 10, 1])
})

test('the same date picks the same credit every time', () => {
  const a = releasedWork({ cast: [film(11, 'A', '2026-12-01'), film(12, 'B', '2026-12-01')] }, '2026-12-15')
  const b = releasedWork({ cast: [film(12, 'B', '2026-12-01'), film(11, 'A', '2026-12-01')] }, '2026-12-15')
  assert.equal(a[0].id, 12)
  assert.equal(b[0].id, 12)
})

test('a new release after the remembered one is announced', async () => {
  const credits = { cast: [film(1, 'Older', '2026-05-01'), film(2, 'New One', '2026-12-10'), film(3, 'Coming 2027', '2027-03-01')] }
  const r = await withCredits(credits, () => checkPerson(null, 'a', row('1'), 'key', NOW))
  assert.equal(r.signature, '2')
  assert.equal(r.silent, undefined)
  assert.equal(r.body, 'New One (2026) is out.')
})

test('nothing new: no alert, and a listed-for-later title does not alert', async () => {
  const credits = { cast: [film(2, 'New One', '2026-12-10'), film(3, 'Coming 2027', '2027-03-01'), show(4, 'Late Night', '2026-12-14', { genre_ids: [10767] })] }
  assert.equal(await withCredits(credits, () => checkPerson(null, 'a', row('2'), 'key', NOW)), null)
})

test('first check after following only records, without an alert', async () => {
  const r = await withCredits({ cast: [film(2, 'New One', '2026-12-10')] }, () => checkPerson(null, 'a', row(null), 'key', NOW))
  assert.deepEqual(r, { signature: '2', silent: true })
})

test('a listing remembered before this fix is replaced quietly, then real releases alert', async () => {
  // Remembered: the 2027 listing. The newest real release is older than the
  // day it was remembered, so announcing it would call an old title new.
  const credits = { cast: [film(1, 'Older', '2026-05-01'), film(3, 'Coming 2027', '2027-03-01')] }
  const r = await withCredits(credits, () => checkPerson(null, 'a', row('3'), 'key', NOW))
  assert.deepEqual(r, { signature: '1', silent: true })
  // When the listed title comes out, it is announced.
  const later = new Date('2027-03-02T12:00:00Z')
  const r2 = await withCredits(credits, () => checkPerson(null, 'a', row('1'), 'key', later))
  assert.equal(r2.signature, '3')
  assert.equal(r2.body, 'Coming 2027 (2027) is out.')
})

test('TMDb unreachable or no released work: nothing changes', async () => {
  assert.equal(await withCredits(null, () => checkPerson(null, 'a', row('1'), 'key', NOW)), null)
  assert.equal(await withCredits({ cast: [film(3, 'Coming 2027', '2027-03-01')] }, () => checkPerson(null, 'a', row('1'), 'key', NOW)), null)
})
