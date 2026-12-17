// AIOMetadata configuration history (server/utils/aiometadataConfig.js and
// aioConfigHistory.js): versions kept and compared, outside changes told in the
// bell and by push, SlickSync's own writes not reported, and a version put back
// without bringing back old household users, sign-ins or API keys.
const test = require('node:test')
const assert = require('node:assert/strict')

const dns = require('node:dns').promises
const realLookup = dns.lookup
dns.lookup = async () => [{ address: '203.0.113.10', family: 4 }]
test.after(() => { dns.lookup = realLookup })

const history = require('../server/utils/aioConfigHistory')
const aiom = require('../server/utils/aiometadataConfig')
const household = require('../server/utils/aiometadataHousehold')

const person = { id: 'p1', username: 'Lee', accountId: 'acc', jellyfinServerKind: 'aiometadata', jellyfinServerUrl: 'https://meta.example.invalid/jellyfin/cfg-1', aioConfigId: 'cfg-1', aioConfigPassword: 'enc' }

function store() {
  const rows = []
  let n = 0
  const state = { json: null }
  return {
    rows,
    state,
    aioConfigSnapshot: {
      findFirst: async ({ where, orderBy }) => {
        const hits = rows.filter((r) => r.accountId === where.accountId && r.configKey === where.configKey && (!where.id || r.id === where.id))
        return (orderBy ? hits.slice().reverse() : hits)[0] || null
      },
      findMany: async ({ where, skip = 0 }) => rows.filter((r) => r.accountId === where.accountId && r.configKey === where.configKey).slice().reverse().slice(skip),
      create: async ({ data }) => { rows.push({ id: `s${++n}`, createdAt: new Date(Date.now() + n * 1000), ...data }); return data },
      deleteMany: async ({ where }) => { for (const id of where.id.in) rows.splice(rows.findIndex((r) => r.id === id), 1) },
    },
    user: {
      findFirst: async () => person,
      findUnique: async () => ({ aioConfigStateJson: state.json }),
      update: async ({ data }) => { if (data.aioConfigStateJson) state.json = data.aioConfigStateJson },
      updateMany: async ({ data }) => { if (data.aioConfigStateJson) state.json = data.aioConfigStateJson },
    },
  }
}

const cat = (id, name, extra = {}) => ({ id, type: 'movie', name, enabled: true, ...extra })
const cfg = (extra = {}) => ({
  language: 'en-US',
  catalogs: [cat('trending', 'Trending Movies'), cat('popular', 'Popular Movies')],
  apiKeys: { tmdb: 'OLDTMDB' },
  jellyfinUserName: 'Lee',
  jellyfinUsers: [{ id: 'gran', name: 'Grandma', pin: 'hash1', tags: [] }],
  ...extra,
})

test('what changed is said in plain words, in both voices', () => {
  const before = aiom.summarize(cfg())
  const after = aiom.summarize(cfg({ language: 'es-ES', catalogs: [cat('popular', 'Popular Movies')] }))
  const changes = aiom.describe(before, after)
  assert.deepEqual(changes.map((c) => c.did), ['removed Trending Movies', 'changed the language to Spanish'])
  assert.deepEqual(changes.map((c) => c.passive), ['Trending Movies removed', 'language changed to Spanish'])
  const more = aiom.describeChanges(aiom.summarize(cfg()), aiom.summarize(cfg({ jellyfinUsers: [], apiKeys: { tmdb: 'NEW' } })))
  assert.deepEqual(more, ['removed Grandma as a household user', 'changed the API keys'])
  assert.deepEqual(aiom.describeChanges(before, aiom.summarize(cfg({ catalogs: cfg().catalogs.slice().reverse() }))), ['changed the catalog order'])
  assert.deepEqual(aiom.describeChanges(before, aiom.summarize(cfg({ somethingElse: 1 }))), ['changed other settings'])
  assert.equal(aiom.isSameVersion(before.hash, cfg({ jellyfinUsers: [{ id: 'gran', name: 'Grandma', pin: 'rehashed', tags: [] }] })), true, 'a PIN AIOMetadata hashes again is not a change')
})

test('versions are kept once, encrypted, listed newest first with their changes', async () => {
  const db = store()
  assert.equal(await history.remember(db, person, cfg(), 'seen'), true)
  assert.equal(await history.remember(db, person, cfg(), 'seen'), false)
  assert.equal(db.rows[0].configKey.startsWith('aiom|'), true, 'kept apart from AIOStreams configurations')
  assert.equal(db.rows[0].config.includes('OLDTMDB'), false, 'the keys are never stored readable')
  assert.equal(db.rows[0].summary.includes('OLDTMDB'), false)
  await history.remember(db, person, cfg({ catalogs: [cat('popular', 'Popular Movies')] }), 'seen')
  const h = await history.historyFor(db, 'acc', 'p1')
  assert.equal(h.available, true)
  assert.equal(h.kind, 'aiometadata')
  assert.deepEqual(h.versions[0].changes, ['removed Trending Movies'])
  assert.equal(h.versions[0].catalogs, 1)
  assert.equal(h.versions[1].catalogs, 2)
  assert.equal(h.versions[1].users, 1)
  assert.equal(h.versions[0].current, true)
})

test('an AIOMetadata person without the configuration password has no history', async () => {
  const db = store()
  db.user.findFirst = async () => ({ ...person, aioConfigPassword: null })
  assert.deepEqual(await history.historyFor(db, 'acc', 'p1'), { available: false, versions: [] })
})

test('an outside change reaches the bell and the push, each worded as drawn; the same look twice does not repeat', async () => {
  const db = store()
  const sent = []
  const notify = async (_p, accountId, a) => { sent.push({ accountId, ...a }) }
  await aiom.noteOutsideChanges(db, person, cfg(), null, notify)
  assert.equal(sent.length, 0, 'the first look is only a baseline')
  await aiom.noteOutsideChanges(db, person, cfg(), null, notify)
  assert.equal(sent.length, 0, 'nothing changed')
  await aiom.noteOutsideChanges(db, person, cfg({ language: 'es-ES', catalogs: [cat('popular', 'Popular Movies')] }), null, notify)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].title, "Lee's AIOMetadata configuration was changed outside SlickSync")
  assert.equal(sent[0].body, 'Someone removed Trending Movies and changed the language to Spanish.')
  assert.equal(sent[0].push.title, 'Lee’s AIOMetadata configuration was changed')
  assert.equal(sent[0].push.body, 'Outside SlickSync: Trending Movies removed, language changed to Spanish.')
  assert.equal(sent[0].url, '/users/p1?aioHistory=1')
  assert.equal(db.rows.length, 2, 'the new version is kept for the history')
})

test('SlickSync\'s own write is kept as its own change, not reported', async () => {
  const db = store()
  const sent = []
  const notify = async (_p, _a, a) => { sent.push(a) }
  await aiom.noteOutsideChanges(db, person, cfg(), null, notify)
  await new Promise((r) => setTimeout(r, 5))
  aiom.noteOwnWrite('https://meta.example.invalid', 'cfg-1')
  await aiom.noteOutsideChanges(db, person, cfg({ jellyfinUsers: [] }), null, notify)
  assert.equal(sent.length, 0)
  assert.equal(db.rows[db.rows.length - 1].reason, 'slicksync')
  // ...and the mark is spent: the next outside change is told.
  await aiom.noteOutsideChanges(db, person, cfg({ jellyfinUsers: [], language: 'fr-FR' }), null, notify)
  assert.equal(sent.length, 1)
})

test('household writes mark themselves', async () => {
  const original = global.fetch
  global.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' })
  try {
    const db = store()
    const sent = []
    await aiom.noteOutsideChanges(db, person, cfg(), null, async () => {})
    await new Promise((r) => setTimeout(r, 5))
    await household.writeConfig({ base: 'https://meta.example.invalid', uuid: 'cfg-1', password: 'x' }, cfg())
    await aiom.noteOutsideChanges(db, person, cfg({ language: 'de-DE' }), null, async (_p, _a, a) => { sent.push(a) })
    assert.equal(sent.length, 0)
  } finally {
    global.fetch = original
  }
})

test('putting a version back keeps today\'s household users, sign-ins and API keys by default', () => {
  const old = cfg({ language: 'en-US', catalogs: [cat('old', 'Old Catalog')], apiKeys: { tmdb: 'OLD' }, jellyfinUsers: [{ id: 'gone', name: 'Gone', pin: 'p' }], jellyfinAppPassword: 'oldclient', password: 'oldpw' })
  const now = cfg({ language: 'es-ES', apiKeys: { tmdb: 'NEW' }, jellyfinUsers: [{ id: 'mia', name: 'Mia' }], jellyfinAppPassword: 'newclient', password: 'nowpw' })
  const merged = aiom.merge(old, now)
  assert.deepEqual(merged.catalogs, old.catalogs, 'the old catalogs come back')
  assert.equal(merged.language, 'en-US', 'and the old language')
  assert.deepEqual(merged.jellyfinUsers, now.jellyfinUsers)
  assert.equal(merged.jellyfinAppPassword, 'newclient')
  // The main user's PIN stays with the household (AIOMetadata's jellyfinUserPin).
  assert.equal(require('../server/utils/aiometadataConfig').merge({ jellyfinUserPin: 'old' }, { jellyfinUserPin: 'now' }).jellyfinUserPin, 'now')
  assert.deepEqual(merged.apiKeys, { tmdb: 'NEW' })
  assert.equal(merged.password, 'nowpw')
  const all = aiom.merge(old, now, { keepUsers: false, keepSignins: false, keepApiKeys: false })
  assert.deepEqual(all.jellyfinUsers, old.jellyfinUsers)
  assert.equal(all.jellyfinAppPassword, 'oldclient')
  assert.deepEqual(all.apiKeys, { tmdb: 'OLD' })
  // A pause SlickSync has on is not lifted by an old version.
  const paused = aiom.merge(cfg(), cfg({ jellyfinStreamUrl: 'https://s.example.invalid/trax/paused/manifest.json' }))
  assert.match(paused.jellyfinStreamUrl, /\/trax\/paused\//)
})

test('restore: writes the merged version through the configuration API, reports first, and rebaselines', async () => {
  const db = store()
  await history.remember(db, person, cfg({ catalogs: [cat('old', 'Old Catalog')], apiKeys: { tmdb: 'OLD' } }), 'seen')
  await history.remember(db, person, cfg(), 'seen')
  const calls = []
  const original = global.fetch
  global.fetch = async (url, init) => {
    const u = new URL(url)
    calls.push({ method: init?.method, path: u.pathname, body: init?.body ? JSON.parse(init.body) : null })
    const body = u.pathname.startsWith('/api/config/load/') ? { config: cfg() } : {}
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) }
  }
  try {
    const real = require('../server/utils/encryption').decrypt
    const decrypt = (t, req) => (t === 'enc' ? 'secret' : real(t, req))
    await assert.rejects(history.restore(db, decrypt, 'acc', 'p1', 'nope'), /no longer kept/)
    const oldest = db.rows.find((r) => r.summary.includes('Old Catalog'))
    assert.deepEqual(await history.restore(db, decrypt, 'acc', 'p1', oldest.id, { keepApiKeys: true }), { restored: true })
    const put = calls.find((c) => c.method === 'PUT')
    assert.equal(put.path, '/api/config/update/cfg-1')
    assert.equal(put.body.password, 'secret')
    assert.deepEqual(put.body.config.catalogs.map((c) => c.id), ['old'])
    assert.deepEqual(put.body.config.apiKeys, { tmdb: 'OLDTMDB' }, 'today\'s keys')
    assert.ok(JSON.parse(db.state.json).hash, 'the baseline is taken after the write')
  } finally {
    global.fetch = original
  }
})

test('checkConfigs looks once per configuration and keeps what it sees', async () => {
  const db = store()
  db.user.findMany = async () => [{ ...person, aioConfigStateJson: null }, { ...person, id: 'p2', aioConfigStateJson: null }]
  const original = global.fetch
  let loads = 0
  global.fetch = async () => {
    loads++
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ config: cfg() }), text: async () => JSON.stringify({ config: cfg() }) }
  }
  try {
    assert.equal(await aiom.checkConfigs(db, () => 'secret', async () => {}), 2)
    assert.equal(loads, 1, 'one configuration behind two people is read once')
    assert.equal(db.rows.length, 1)
  } finally {
    global.fetch = original
  }
})

test('SlickSync\'s own write is still its own after a restart before the next look', async () => {
  const db = store()
  const sent = []
  const notify = async (_p, _a, a) => { sent.push(a) }
  await aiom.noteOutsideChanges(db, person, cfg(), null, notify)
  await new Promise((r) => setTimeout(r, 5))
  // What SlickSync sends, and what AIOMetadata keeps (it hashes PINs).
  const written = cfg({ jellyfinUsers: [{ id: 'gran', name: 'Grandma', pin: 'hash1' }, { id: 'kid', name: 'Kid', pin: '1234' }] })
  const saved = cfg({ jellyfinUsers: [{ id: 'gran', name: 'Grandma', pin: 'hash1' }, { id: 'kid', name: 'Kid', pin: 'hash2' }] })
  const original = global.fetch
  global.fetch = async (url) => {
    const body = String(url).includes('/api/config/load/') ? { config: saved } : {}
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) }
  }
  const key = require.resolve('../server/utils/aiometadataConfig')
  const before = require.cache[key]
  try {
    await household.writeConfig({ base: 'https://meta.example.invalid', uuid: 'cfg-1', password: 'x' }, written, { prisma: db, owner: person })
    // A restart: the in-memory note of SlickSync's write is gone.
    delete require.cache[key]
    const fresh = require('../server/utils/aiometadataConfig')
    await fresh.noteOutsideChanges(db, person, saved, null, notify)
    assert.equal(sent.length, 0, 'not reported as an outside change')
    assert.equal(db.rows[db.rows.length - 1].reason, 'slicksync')
  } finally {
    global.fetch = original
    require.cache[key] = before
  }
})
