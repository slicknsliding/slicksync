const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const crypto = require('crypto')
const { createJellyfinProvider, encodePackedId } = require('../server/providers/jellyfin')
const jellyfinLive = require('../server/utils/jellyfinLive')
const jellyfinSocket = require('../server/utils/jellyfinSocket')
const { limitsOf } = require('../server/utils/watchCopy')

function fakeServer(routes) {
  const calls = []
  const original = global.fetch
  global.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url)
    calls.push(pathname + (searchParams.toString() ? '?' + searchParams : ''))
    const key = Object.keys(routes).find((k) => (pathname + '?' + searchParams).includes(k))
    if (!key) return { ok: true, status: 200, text: async () => JSON.stringify({ Items: [] }) }
    const body = routes[key](searchParams, init)
    if (body instanceof Error) return { ok: false, status: 500, text: async () => body.message }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  return { calls, restore: () => { global.fetch = original } }
}

// --- The live-viewing store: one list per sign-in ---------------------------

test('live store: a merged person\'s two logins each keep their own list, and a title playing on both shows once', () => {
  jellyfinLive.drainStarts()
  const matrix = { itemId: 'tt0133093', itemType: 'movie', videoId: null, itemName: 'The Matrix', positionMs: 1000, durationMs: 6000000 }
  const walle = { itemId: 'tt0910970', itemType: 'movie', videoId: null, itemName: 'WALL-E', positionMs: 5000, durationMs: 5880000 }
  jellyfinLive.recordLive('merged-1', [matrix], 'jf-a|u1')
  jellyfinLive.recordLive('merged-1', [walle], 'jf-b|u2')
  // The second login's read no longer wipes the first's viewing.
  assert.deepEqual(jellyfinLive.liveViewings(['merged-1']).map((v) => v.itemName).sort(), ['The Matrix', 'WALL-E'])
  // The same film appearing on the other login too is not a second start, and shows once.
  jellyfinLive.recordLive('merged-1', [walle, { ...matrix, positionMs: 2000 }], 'jf-b|u2')
  assert.equal(jellyfinLive.liveViewings(['merged-1']).filter((v) => v.itemName === 'The Matrix').length, 1)
  assert.deepEqual(jellyfinLive.drainStarts().filter((s) => s.userId === 'merged-1').map((s) => s.viewing.itemName).sort(), ['The Matrix', 'WALL-E'])
  // Each list empties only its own.
  jellyfinLive.recordLive('merged-1', [], 'jf-a|u1')
  assert.deepEqual(jellyfinLive.liveViewings(['merged-1']).map((v) => v.itemName).sort(), ['The Matrix', 'WALL-E'])
  jellyfinLive.recordLive('merged-1', [], 'jf-b|u2')
  assert.deepEqual(jellyfinLive.liveViewings(['merged-1']), [])
  jellyfinLive.forgetUser('merged-1')
})

// --- The provider: where to follow, and the live-only read ------------------

test('liveSocket: a real Jellyfin and AIOMetadata 4.3+ give the socket address and the same device\'s sign-in; AIOStreams and older AIOMetadata none', async () => {
  const info = (tag) => () => ({ ServerName: 'AIOMetadata', Version: '12.1.0', aiostreams: tag ? { version: { tag } } : {} })
  for (const [tag, pushes] of [['v4.2.3', false], [null, false], ['v4.3.0', true], ['v4.3.1', true]]) {
    const server = fakeServer({ '/System/Info/Public': info(tag) })
    try {
      const provider = createJellyfinProvider({ serverUrl: `https://aiom-${tag}.test/jellyfin/abc`, token: 'tok', userId: 'u1', serverKind: 'aiometadata' })
      const feed = await provider.liveSocket()
      if (!pushes) { assert.equal(feed, null, String(tag)); continue }
      const url = new URL(feed.url)
      assert.equal(url.protocol, 'wss:')
      assert.equal(url.pathname, '/jellyfin/abc/socket')
      assert.match(url.searchParams.get('deviceId'), /^slicksync-/)
      // The same device every request uses, so the server sees one SlickSync session.
      assert.match(feed.headers.Authorization, new RegExp(`DeviceId="${url.searchParams.get('deviceId')}"`))
      assert.match(feed.headers.Authorization, /Token="tok"/)
      assert.equal(feed.userDataHints, true, 'AIOMetadata hints at sockets-less players through UserDataChanged')
    } finally {
      server.restore()
    }
  }
  const jf = fakeServer({})
  try {
    const feed = await createJellyfinProvider({ serverUrl: 'http://192.168.1.5:8096', token: 'tok', userId: 'u1', serverKind: 'jellyfin' }).liveSocket()
    assert.equal(new URL(feed.url).protocol, 'ws:')
    assert.equal(new URL(feed.url).pathname, '/socket')
    assert.equal(feed.userDataHints, false, 'a real Jellyfin lists every playing device itself')
    assert.deepEqual(jf.calls, [], 'a real Jellyfin needs no version check')
    assert.equal(await createJellyfinProvider({ serverUrl: 'https://aio.test/jellyfin', token: 'tok', userId: 'u1', serverKind: 'aiostreams' }).liveSocket(), null)
  } finally {
    jf.restore()
  }
})

test('declareWatchOnly: SlickSync tells the server it plays nothing and takes no commands', async () => {
  let sent = null
  const server = fakeServer({ '/Sessions/Capabilities/Full': (q, init) => { sent = { method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body }; return {} } })
  try {
    await createJellyfinProvider({ serverUrl: 'https://aiom.test/jellyfin/abc', token: 't', userId: 'u1', serverKind: 'aiometadata' }).declareWatchOnly()
    assert.equal(sent.method, 'POST')
    assert.deepEqual(sent.body, { PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false })
  } finally {
    server.restore()
  }
})

test('keepsPlayedDates: AIOMetadata from 4.0 keeps the date a title is marked watched with; older ones and an unknown version do not', async () => {
  for (const [tag, keeps] of [['v3.9.0', false], [null, false], ['v4.0.0', true], ['v4.3.1', true]]) {
    const server = fakeServer({ '/System/Info/Public': () => ({ ServerName: 'AIOMetadata', aiostreams: tag ? { version: { tag } } : {} }) })
    try {
      const provider = createJellyfinProvider({ serverUrl: `https://dates-${tag}.test/jellyfin/x`, token: 't', userId: 'u1', serverKind: 'aiometadata' })
      assert.equal(await provider.keepsPlayedDates(), keeps, String(tag))
    } finally {
      server.restore()
    }
  }
  assert.equal(await createJellyfinProvider({ serverUrl: 'https://jf.test', token: 't', userId: 'u1', serverKind: 'jellyfin' }).keepsPlayedDates(), true)
})

test('copy limits: the AIOMetadata date warning shows only for one older than 4.0', () => {
  assert.deepEqual(limitsOf('aiometadata', { keepsDates: true }), [])
  assert.deepEqual(limitsOf('aiometadata', { keepsDates: false }), ['This AIOMetadata is older than 4.0, so it shows today as the watch date'])
  assert.equal(limitsOf('stremio').length, 2)
})

test('readLive: only what is playing, on their own sign-in and their profiles, recorded under this sign-in; a failed read records nothing', async () => {
  const own = 'e12717014ac041118066c21a15cba9a0'
  const kid = '2fc8a50e4ce2fa7e5834fe55ac1f8e08'
  const film = encodePackedId({ kind: 'movie', base: 'tt0133093' })
  const cartoon = encodePackedId({ kind: 'movie', base: 'tt0910970' })
  let failKid = false
  const server = fakeServer({
    '/AIOStreams/Activity': () => ({ users: [], sessions: [
      { UserId: own, DeviceName: 'Living room TV', PlayState: { PositionTicks: 15000000000 }, NowPlayingItem: { Type: 'Movie', Id: film, Name: 'The Matrix', RunTimeTicks: 81600000000 } },
      { UserId: kid, DeviceName: 'Kid tablet', PlayState: { PositionTicks: 600000000, IsPaused: true }, NowPlayingItem: { Type: 'Movie', Id: cartoon, Name: 'WALL-E', RunTimeTicks: 58800000000 } },
    ] }),
    '/Items?': () => (failKid ? new Error('boom') : { Items: [] }),
    '/UserItems/Resume': () => ({ Items: [] }),
  })
  try {
    jellyfinLive.drainStarts()
    const provider = createJellyfinProvider({
      serverUrl: 'https://live.test/jellyfin/x', token: 't', userId: own, serverKind: 'aiometadata', slicksyncUserId: 'person-live',
      resolveProfiles: async () => [{ id: 'p1', jellyfinUserId: kid, token: 'kid-token', name: 'Kid' }],
    })
    const n = await provider.readLive()
    assert.equal(n, 2)
    // Nothing but the sessions list was asked: no library read for a live update.
    assert.ok(server.calls.every((c) => c.includes('/AIOStreams/Activity')), server.calls.join(' '))
    const live = jellyfinLive.liveViewings(['person-live'])
    assert.deepEqual(live.map((v) => [v.itemName, v.paused]).sort(), [['The Matrix', false], ['WALL-E', true]])

    // The sessions list can't be read: the last list stands.
    const failing = fakeServer({ '/AIOStreams/Activity': () => new Error('down'), '/Sessions': () => new Error('down') })
    try {
      await assert.rejects(provider.readLive())
    } finally {
      failing.restore()
    }
    assert.equal(jellyfinLive.liveViewings(['person-live']).length, 2)
  } finally {
    server.restore()
    jellyfinLive.forgetUser('person-live')
  }
})

// --- The socket: a real WebSocket against a minimal Jellyfin-style server ----

function wsServer(onConnect) {
  const server = http.createServer((req, res) => { res.writeHead(404); res.end() })
  const clients = []
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const client = { req, socket, received: [], send(type, data) {
      const body = Buffer.from(JSON.stringify({ MessageType: type, Data: data }))
      const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff])
      socket.write(Buffer.concat([head, body]))
    } }
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 2) {
        let len = pending[1] & 0x7f
        let off = 2
        if (len === 126) { len = pending.readUInt16BE(2); off = 4 }
        if (pending.length < off + 4 + len) break
        const mask = pending.subarray(off, off + 4)
        const payload = Buffer.from(pending.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4])
        const opcode = pending[0] & 0x0f
        pending = pending.subarray(off + 4 + len)
        if (opcode === 0x8) { socket.end(); return }
        if (opcode === 0x1) client.received.push(JSON.parse(payload.toString('utf8')))
      }
    })
    socket.on('error', () => {})
    clients.push(client)
    onConnect(client)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, clients, port: server.address().port })))
}

const waitFor = async (check, ms = 4000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

const playing = (paused, positionTicks = 10000000) => [
  { Id: 's-self', UserId: 'u1', DeviceId: 'slicksync-x' },
  { Id: 's-tv', UserId: 'u1', DeviceId: 'tv', PlayState: { IsPaused: paused, PositionTicks: positionTicks }, NowPlayingItem: { Id: 'item-1', Name: 'The Matrix' } },
]

test('socket: follows the sessions list with the sign-in, and reads again only when what plays changes', async () => {
  const { server, clients, port } = await wsServer((client) => client.send('ForceKeepAlive', 60))
  const reads = []
  const events = []
  const liveEvents = require('../server/utils/liveEvents')
  const emitLive = liveEvents.emitLive
  liveEvents.emitLive = (accountId, type) => events.push([accountId, type])
  let onServer = []
  const provider = {
    liveSocket: async () => ({ url: `ws://127.0.0.1:${port}/socket?deviceId=slicksync-x`, headers: { Authorization: 'MediaBrowser Client="SlickSync", DeviceId="slicksync-x", Token="tok"' } }),
    readLive: async () => { reads.push(Date.now()); jellyfinLive.recordLive('sock-1', onServer, 'stub'); return onServer.length },
    declareWatchOnly: async () => { declared++ },
  }
  let declared = 0
  const matrix = (paused) => [{ itemId: 'tt0133093', itemType: 'movie', videoId: null, itemName: 'The Matrix', positionMs: 1000, durationMs: 6000000, paused }]
  const user = { id: 'sock-1', providerType: 'jellyfin', jellyfinServerUrl: `http://127.0.0.1:${port}`, jellyfinUserId: 'u1', jellyfinToken: 'enc', jellyfinServerKind: 'jellyfin' }
  try {
    jellyfinSocket.ensure({}, 'acc-1', [user], () => provider)
    assert.ok(await waitFor(() => clients[0]?.received.some((m) => m.MessageType === 'SessionsStart')), 'asks for the sessions list')
    const client = clients[0]
    assert.match(client.req.headers.authorization || '', /Token="tok"/, 'signed in as the person, by header')
    assert.equal(client.received.find((m) => m.MessageType === 'SessionsStart').Data, `0,${jellyfinSocket.PUSH_GAP_MS}`)
    assert.ok(client.received.some((m) => m.MessageType === 'KeepAlive'), 'answers ForceKeepAlive')
    assert.ok(await waitFor(() => declared === 1), 'keeps itself out of the cast menus')

    onServer = matrix(false)
    client.send('Sessions', playing(false))
    assert.ok(await waitFor(() => reads.length === 1), 'a start is read at once')
    assert.deepEqual(events, [['acc-1', 'nowplaying']])

    // Not AIOMetadata: its UserDataChanged is not a reason to read.
    client.send('UserDataChanged', { UserDataList: [] })
    await new Promise((r) => setTimeout(r, jellyfinSocket.SETTLE_MS + 300))
    assert.equal(reads.length, 1)

    // Only the position moved: nothing to read.
    client.send('Sessions', playing(false, 90000000))
    await new Promise((r) => setTimeout(r, jellyfinSocket.SETTLE_MS + 300))
    assert.equal(reads.length, 1)

    // A pause, then a stop: each read once.
    onServer = matrix(true)
    client.send('Sessions', playing(true, 90000000))
    assert.ok(await waitFor(() => reads.length === 2), 'a pause is read')
    assert.equal(events.length, 2, 'and pages are told')
    onServer = []
    client.send('Sessions', playing(true).slice(0, 1))
    assert.ok(await waitFor(() => reads.length === 3), 'a stop is read')
    assert.ok(await waitFor(() => events.length === 3), 'and pages are told')

    // The same pass again keeps the socket (and doesn't repeat itself); a new sign-in opens a new one.
    jellyfinSocket.ensure({}, 'acc-1', [user], () => provider)
    assert.equal(clients.length, 1)
    assert.equal(declared, 1)
    jellyfinSocket.ensure({}, 'acc-1', [{ ...user, jellyfinToken: 'enc-2' }], () => provider)
    assert.ok(await waitFor(() => clients.length === 2), 'reconnected sign-in gets its own socket')

    // Signed out (or someone else's pass for one person only): closed vs kept.
    jellyfinSocket.ensure({}, 'acc-1', [], () => provider, { partial: true })
    assert.equal(jellyfinSocket.status().length, 1)
    jellyfinSocket.ensure({}, 'acc-1', [], () => provider)
    assert.equal(jellyfinSocket.status().length, 0)
  } finally {
    liveEvents.emitLive = emitLive
    jellyfinLive.forgetUser('sock-1')
    jellyfinSocket.closeAll()
    for (const c of clients) c.socket.destroy()
    server.close()
  }
})

test('socket on AIOMetadata: a player without its own socket is caught by UserDataChanged; pages are told only when what shows changed', async () => {
  const { server, clients, port } = await wsServer((client) => client.send('ForceKeepAlive', 60))
  const reads = []
  const events = []
  const liveEvents = require('../server/utils/liveEvents')
  const emitLive = liveEvents.emitLive
  liveEvents.emitLive = (accountId, type) => events.push([accountId, type])
  let onServer = []
  const provider = {
    liveSocket: async () => ({ url: `ws://127.0.0.1:${port}/jellyfin/abc/socket?deviceId=slicksync-y`, headers: { Authorization: 'MediaBrowser Token="tok"' }, userDataHints: true }),
    readLive: async () => { reads.push(Date.now()); jellyfinLive.recordLive('sock-2', onServer, 'stub'); return onServer.length },
  }
  const user = { id: 'sock-2', providerType: 'jellyfin', jellyfinServerUrl: `http://127.0.0.1:${port}/jellyfin/abc`, jellyfinUserId: 'u1', jellyfinToken: 'enc', jellyfinServerKind: 'aiometadata' }
  try {
    jellyfinSocket.ensure({}, 'acc-3', [user], () => provider)
    assert.ok(await waitFor(() => clients[0]?.received.some((m) => m.MessageType === 'SessionsStart')))
    const client = clients[0]
    // Its sessions list only ever shows SlickSync itself: the player keeps no
    // socket. The first list is read once to catch up; nothing shows, nobody told.
    client.send('Sessions', playing(false).slice(0, 1))
    assert.ok(await waitFor(() => reads.length === 1))
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(events.length, 0)

    // Started: AIOMetadata says the watch state changed.
    onServer = [{ itemId: 'tt0245429', itemType: 'movie', videoId: null, itemName: 'Spirited Away', positionMs: 1000, durationMs: 7500000 }]
    client.send('UserDataChanged', { UserDataList: [{ ItemId: 'x' }] })
    assert.ok(await waitFor(() => reads.length === 2), 'read on UserDataChanged')
    assert.ok(await waitFor(() => events.length === 1), 'Now Playing told')
    assert.deepEqual(jellyfinLive.liveViewings(['sock-2']).map((v) => v.itemName), ['Spirited Away'])

    // Another change that leaves Now Playing as it was (marked watched elsewhere): read, pages not told.
    client.send('UserDataChanged', { UserDataList: [{ ItemId: 'y' }] })
    assert.ok(await waitFor(() => reads.length === 3))
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(events.length, 1)

    // Stopped.
    onServer = []
    client.send('UserDataChanged', { UserDataList: [{ ItemId: 'x' }] })
    assert.ok(await waitFor(() => events.length === 2), 'stop told')
    assert.deepEqual(jellyfinLive.liveViewings(['sock-2']), [])
  } finally {
    liveEvents.emitLive = emitLive
    jellyfinLive.forgetUser('sock-2')
    jellyfinSocket.closeAll()
    for (const c of clients) c.socket.destroy()
    server.close()
  }
})

test('socket: AIOStreams and a server that pushes nothing get no socket', async () => {
  let asked = 0
  const quiet = { liveSocket: async () => { asked++; return null }, readLive: async () => 0 }
  try {
    jellyfinSocket.ensure({}, 'acc-2', [{ id: 'aio-1', providerType: 'jellyfin', jellyfinServerUrl: 'https://aio.test/jellyfin', jellyfinUserId: 'u', jellyfinToken: 'e', jellyfinServerKind: 'aiostreams' }], () => quiet)
    assert.equal(jellyfinSocket.status().length, 0)
    jellyfinSocket.ensure({}, 'acc-2', [{ id: 'old-1', providerType: 'jellyfin', jellyfinServerUrl: 'https://old.test/jellyfin/x', jellyfinUserId: 'u', jellyfinToken: 'e', jellyfinServerKind: 'aiometadata' }], () => quiet)
    assert.ok(await waitFor(() => asked === 1))
    assert.deepEqual(jellyfinSocket.status().map((s) => s.open), [false])
  } finally {
    jellyfinSocket.closeAll()
  }
})
