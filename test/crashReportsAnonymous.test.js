const test = require('node:test')
const assert = require('node:assert/strict')
const { recordCrash, _resetForTests, MAX_ROWS } = require('../server/utils/screenCrashes')

function fakePrisma() {
  const rows = []
  let n = 0
  return {
    rows,
    appAccount: { findUnique: async () => ({ sync: '{}' }) },
    screenCrash: {
      findUnique: async ({ where }) => { const k = where.accountId_kind_page_version; return rows.find((r) => r.accountId === k.accountId && r.kind === k.kind && r.page === k.page && r.version === k.version) || null },
      create: async ({ data }) => { const row = { id: `c${++n}`, noticeSent: false, ...data }; rows.push(row); return row },
      update: async ({ where, data }) => { const row = rows.find((r) => r.id === where.id); for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v; return { ...row } },
      findMany: async ({ where }) => rows.filter((r) => r.accountId === where.accountId),
      deleteMany: async () => {},
    },
  }
}

test('anonymous reports never count as a second person or notify', async () => {
  _resetForTests()
  const prisma = fakePrisma()
  const sent = []
  const notify = async (_p, _a, row) => sent.push(row.id)
  await recordCrash(prisma, 'acc', { kind: 'E', page: '/users', version: '1.0.0', client: 'aaaaaaaa-1' }, { anonymous: true, notify })
  await recordCrash(prisma, 'acc', { kind: 'E', page: '/users', version: '1.0.0', client: 'bbbbbbbb-2' }, { anonymous: true, notify })
  assert.equal(sent.length, 0)
  assert.equal(prisma.rows[0].people, 1)
  assert.equal(prisma.rows[0].count, 2)
})

test('anonymous reports cannot fill the list or use the signed-in budget', async () => {
  _resetForTests()
  const prisma = fakePrisma()
  for (let i = 0; i < MAX_ROWS + 20; i++) await recordCrash(prisma, 'acc', { kind: 'K' + 'a'.repeat(i % 20) + (i % 7), page: '/users', version: `1.0.${i}` }, { anonymous: true })
  assert.ok(prisma.rows.length < MAX_ROWS)
  // anonymous cap is separate: a signed-in report still goes through
  assert.equal(await recordCrash(prisma, 'acc', { kind: 'Real', page: '/users', version: '1.0.0' }, {}), 'recorded')
})

test('signed-in reports still notify on a second person', async () => {
  _resetForTests()
  const prisma = fakePrisma()
  const sent = []
  const notify = async (_p, _a, row) => sent.push(row.id)
  await recordCrash(prisma, 'acc', { kind: 'E', page: '/users', version: '1.0.0', client: 'aaaaaaaa-1' }, { notify })
  await recordCrash(prisma, 'acc', { kind: 'E', page: '/users', version: '1.0.0', client: 'bbbbbbbb-2' }, { notify })
  assert.equal(sent.length, 1)
})
