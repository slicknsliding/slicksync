const test = require('node:test')
const assert = require('node:assert/strict')

const crashes = require('../server/utils/screenCrashes')
const { recordCrash, listCrashes, cleanKind, cleanPage, cleanVersion, browserFamily, pageName, noticeWords } = crashes

const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function fakePrisma(sync = {}) {
  const rows = []
  let n = 0
  const matches = (r, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'id' && v && typeof v === 'object' && 'in' in v) return v.in.includes(r.id)
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('lt' in v) return r[k] < v.lt
      if ('gte' in v) return r[k] >= v.gte
    }
    return r[k] === v
  })
  return {
    rows,
    appAccount: { findUnique: async () => ({ sync: JSON.stringify(sync) }) },
    screenCrash: {
      findUnique: async ({ where }) => {
        const k = where.accountId_kind_page_version
        return rows.find((r) => r.accountId === k.accountId && r.kind === k.kind && r.page === k.page && r.version === k.version) || null
      },
      create: async ({ data }) => { const row = { id: `c${++n}`, noticeSent: false, ...data }; rows.push(row); return row },
      update: async ({ where, data }) => {
        const row = rows.find((r) => r.id === where.id)
        for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v
        return { ...row }
      },
      findMany: async ({ where, orderBy, skip = 0, take }) => {
        const list = rows.filter((r) => matches(r, where)).sort((a, b) => (orderBy?.lastSeen === 'desc' ? b.lastSeen - a.lastSeen : 0))
        return list.slice(skip, take ? skip + take : undefined)
      },
      deleteMany: async ({ where }) => {
        const gone = rows.filter((r) => matches(r, where))
        for (const g of gone) rows.splice(rows.indexOf(g), 1)
        return { count: gone.length }
      },
    },
  }
}

const at = (min) => new Date(Date.UTC(2026, 11, 15, 8, 0) + min * 60000)

test.beforeEach(() => crashes._resetForTests())

test('only the four facts are kept, cleaned', () => {
  assert.equal(cleanKind('TypeError'), 'TypeError')
  assert.equal(cleanKind('Cannot read properties of undefined'), 'Error')
  assert.equal(cleanKind(''), 'Error')
  assert.equal(cleanPage('/users/cmabc123def?tab=1#x'), '/users/[id]')
  assert.equal(cleanPage('/invite/AbC12'), '/invite/[id]')
  assert.equal(cleanPage('/john-smith/secret'), '/[other]/[id]')
  assert.equal(cleanPage('/'), '/')
  assert.equal(cleanVersion('1.115.0'), 'v1.115.0')
  assert.equal(cleanVersion('v1.115.0-beta.2'), 'v1.115.0-beta.2')
  assert.equal(cleanVersion('<script>'), 'unknown')
  assert.equal(browserFamily(SAFARI), 'Safari')
  assert.equal(browserFamily(CHROME), 'Chrome')
  assert.equal(browserFamily('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox')
  assert.equal(browserFamily('Mozilla/5.0 (Linux; Android 12; SM-X200; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Safari/537.36'), 'Android WebView')
  assert.equal(pageName('/users/[id]'), 'Users')
  assert.equal(pageName('/'), 'Home')
  assert.equal(pageName('/watch-together'), 'Watch together')
})

test('the same crash from one person stays one person, and no notice goes out', async () => {
  const prisma = fakePrisma()
  const told = []
  const notify = async (_p, accountId, row) => { told.push(row) }
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: SAFARI, now: at(0), notify })
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: SAFARI, now: at(5), notify })
  assert.equal(prisma.rows.length, 1)
  assert.equal(prisma.rows[0].people, 1)
  assert.equal(prisma.rows[0].count, 2)
  assert.equal(told.length, 0)
  // Nothing that names anyone is stored.
  const stored = JSON.stringify(prisma.rows[0])
  assert.equal(stored.includes('browser-aaaa-1'), false)
})

test('a second person gets one notice, and later ones none', async () => {
  const prisma = fakePrisma()
  const told = []
  const notify = async (_p, accountId, row) => { told.push({ accountId, row }) }
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users/x1', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: SAFARI, now: at(0), notify })
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users/x2', version: '1.115.0', client: 'browser-bbbb-2' }, { ua: SAFARI, now: at(1), notify })
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users/x3', version: '1.115.0', client: 'browser-cccc-3' }, { ua: CHROME, now: at(2), notify })
  assert.equal(prisma.rows.length, 1, 'ids in the page do not split the crash')
  assert.equal(prisma.rows[0].people, 3)
  assert.equal(told.length, 1)
  assert.equal(told[0].accountId, 'acc')
  const words = noticeWords(prisma.rows[0])
  assert.equal(words.title, 'A screen is crashing for 3 people')
  assert.equal(words.line, 'Users, TypeError, v1.115.0, mostly Safari.')
})

test('the list shows what is kept, newest first, per account', async () => {
  const prisma = fakePrisma()
  const notify = async () => {}
  await recordCrash(prisma, 'acc', { kind: 'ChunkLoadError', page: '/discover', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: CHROME, now: at(0), notify })
  await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: SAFARI, now: at(10), notify })
  await recordCrash(prisma, 'other', { kind: 'RangeError', page: '/vault', version: '1.115.0', client: 'browser-aaaa-1' }, { ua: SAFARI, now: at(20), notify })
  const list = await listCrashes(prisma, 'acc', at(30))
  assert.deepEqual(list.map((c) => `${c.kind} on ${c.pageName}`), ['TypeError on Users', 'ChunkLoadError on Discover'])
  assert.deepEqual(Object.keys(list[0]).sort(), ['browsers', 'count', 'firstSeen', 'id', 'kind', 'lastSeen', 'page', 'pageName', 'people', 'peopleCapped', 'version'])
  assert.deepEqual(list[0].browsers, [{ name: 'Safari', count: 1 }])
})

test('the list stays short and old crashes drop off', async () => {
  const prisma = fakePrisma()
  const notify = async () => {}
  await recordCrash(prisma, 'acc', { kind: 'OldError', page: '/users', version: '1.100.0' }, { ua: CHROME, now: at(-40 * 24 * 60), notify })
  for (let i = 0; i < crashes.MAX_ROWS + 5; i++) {
    crashes._resetForTests()
    await recordCrash(prisma, 'acc', { kind: `Error${i}`, page: '/users', version: '1.115.0' }, { ua: CHROME, now: at(i), notify })
  }
  assert.equal(prisma.rows.length, crashes.MAX_ROWS)
  assert.equal(prisma.rows.some((r) => r.kind === 'OldError'), false)
  assert.equal(prisma.rows.some((r) => r.kind === 'Error0'), false, 'the least recent went first')
})

test('one account can send only so many reports an hour', async () => {
  const prisma = fakePrisma()
  const notify = async () => {}
  let capped = 0
  for (let i = 0; i < crashes.ACCOUNT_HOURLY_CAP + 3; i++) {
    const r = await recordCrash(prisma, 'acc', { kind: 'TypeError', page: '/users', version: '1.115.0', client: `browser-${String(i).padStart(4, '0')}` }, { ua: CHROME, now: at(1), notify })
    if (r === 'capped') capped++
  }
  assert.equal(capped, 3)
  assert.equal(prisma.rows[0].count, crashes.ACCOUNT_HOURLY_CAP)
})

test('the switch off sends no notice', async () => {
  const prisma = fakePrisma({ notifyOnCrashReports: false })
  const sent = []
  const store = require('../server/utils/notificationStore')
  const was = store.createNotification
  store.createNotification = async (...a) => { sent.push(a) }
  try {
    await crashes.sendCrashNotice(prisma, 'acc', { id: 'c1', kind: 'TypeError', page: '/users', version: 'v1.115.0', people: 2, browsers: '{"Safari":2}' })
  } finally { store.createNotification = was }
  assert.equal(sent.length, 0)
})
