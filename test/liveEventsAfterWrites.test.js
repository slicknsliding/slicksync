const test = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('events')

const liveEvents = require('../server/utils/liveEvents')
const sync = require('../server/utils/sync')

// Runs one request through the middleware and returns the live events it sent.
function run(method, statusCode) {
  const sent = []
  const emitLive = liveEvents.emitLive
  const req = { method, appAccountId: 'acct-1' }
  const res = new EventEmitter()
  res.statusCode = statusCode
  let passedOn = false
  liveEvents.emitSyncAfterWrites((r) => r.appAccountId)(req, res, () => { passedOn = true })
  const origInvalidate = sync.invalidateSyncStatus
  sync.invalidateSyncStatus = (accountId) => sent.push(accountId)
  try { res.emit('finish') } finally { sync.invalidateSyncStatus = origInvalidate }
  assert.equal(liveEvents.emitLive, emitLive)
  assert.equal(passedOn, true)
  return sent
}

test('a change to a group or an addon drops the remembered sync status for that account', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.deepEqual(run(method, 200), ['acct-1'], method)
})

test('reading, or a change that was refused, leaves the remembered sync status alone', () => {
  assert.deepEqual(run('GET', 200), [])
  assert.deepEqual(run('HEAD', 200), [])
  assert.deepEqual(run('POST', 400), [])
  assert.deepEqual(run('DELETE', 404), [])
  assert.deepEqual(run('PUT', 500), [])
})
