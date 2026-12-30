const test = require('node:test')
const assert = require('node:assert')

// A paused session keeps the time its pause was first seen, however often the list is renewed.
test('a paused Jellyfin viewing says when the pause began, not when it was last checked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const live = require('../server/utils/jellyfinLive')
  const v = (paused) => ({ itemId: 'tt1', itemType: 'movie', itemName: 'A film', positionMs: 60000, durationMs: 6000000, paused })
  live.recordLive('person-pa', [v(false)], 's')
  assert.equal(live.liveViewings(['person-pa'])[0].pausedAt, undefined)
  t.mock.timers.tick(60_000)
  live.recordLive('person-pa', [v(true)], 's')
  const pausedAt = Date.now()
  t.mock.timers.tick(60_000)
  live.recordLive('person-pa', [v(true)], 's')
  t.mock.timers.tick(60_000)
  live.recordLive('person-pa', [v(true)], 's')
  const row = live.liveViewings(['person-pa'])[0]
  assert.equal(row.paused, true)
  assert.equal(row.pausedAt, pausedAt)
  assert.equal(row.observedAt, Date.now())
  // Playing again, then paused again: a new pause.
  live.recordLive('person-pa', [v(false)], 's')
  t.mock.timers.tick(60_000)
  live.recordLive('person-pa', [v(true)], 's')
  assert.equal(live.liveViewings(['person-pa'])[0].pausedAt, Date.now())
})
