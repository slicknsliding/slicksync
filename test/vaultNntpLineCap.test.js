'use strict'
// The NNTP line reader gives up on a server that never ends a line or floods blank ones.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { nntpLineConnection } = require('../server/utils/vaultCheckers')

function fakeSocket() {
  const s = new EventEmitter()
  s.setEncoding = () => {}
  s.destroyed = false
  s.destroy = () => { s.destroyed = true }
  s.write = (_t, cb) => cb && cb()
  return s
}

test('a stream with no newline is cut off instead of buffered', async () => {
  const socket = fakeSocket()
  const conn = nntpLineConnection(socket, 5000)
  const read = conn.readLine()
  for (let i = 0; i < 10; i++) socket.emit('data', 'x'.repeat(32 * 1024))
  await assert.rejects(read, /too much data/)
  assert.equal(socket.destroyed, true)
  conn.done()
})

test('a flood of blank lines is cut off', async () => {
  const socket = fakeSocket()
  const conn = nntpLineConnection(socket, 5000)
  for (let i = 0; i < 20; i++) socket.emit('data', '\n'.repeat(1000))
  await assert.rejects(conn.readLine(), /too much data/)
  assert.equal(socket.destroyed, true)
  conn.done()
})

test('ordinary lines still arrive', async () => {
  const socket = fakeSocket()
  const conn = nntpLineConnection(socket, 5000)
  socket.emit('data', '200 Welcome\r\n381 Pass')
  socket.emit('data', 'word\r\n')
  assert.equal(await conn.readLine(), '200 Welcome')
  assert.equal(await conn.readLine(), '381 Password')
  conn.done()
})
