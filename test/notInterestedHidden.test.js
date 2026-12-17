const test = require('node:test')
const assert = require('node:assert/strict')

const { markNotInterested, unmarkNotInterested, listNotInterested } = require('../server/utils/notInterested')

function fakePrisma() {
  const rows = []
  return {
    rows,
    notInterestedItem: {
      upsert: async ({ where, create, update }) => {
        const k = where.accountId_itemId
        const at = rows.find((r) => r.accountId === k.accountId && r.itemId === k.itemId)
        if (at) { Object.assign(at, update); return at }
        const row = { ...create, itemName: create.itemName ?? null, poster: create.poster ?? null, createdAt: new Date(Date.now() + rows.length) }
        rows.push(row)
        return row
      },
      deleteMany: async ({ where }) => {
        const before = rows.length
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].accountId === where.accountId && rows[i].itemId === where.itemId) rows.splice(i, 1)
        return { count: before - rows.length }
      },
      findMany: async ({ where }) => rows.filter((r) => r.accountId === where.accountId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(({ itemId, itemType, itemName, poster, createdAt }) => ({ itemId, itemType, itemName, poster, createdAt })),
    },
  }
}

const cinemeta = async (url) => ({
  ok: true,
  json: async () => ({ meta: { name: url.includes('tt0111161') ? 'The Shawshank Redemption' : null } }),
})

test('a hide keeps the name and poster it was given', async () => {
  const p = fakePrisma()
  await markNotInterested(p, 'acc', 'tt1234567', 'series', 'Dexter: Resurrection', 'https://img.example/p.jpg')
  const [row] = await listNotInterested(p, 'acc', { fetchImpl: cinemeta })
  assert.equal(row.itemName, 'Dexter: Resurrection')
  assert.equal(row.poster, 'https://img.example/p.jpg')
})

test('an older hide with no name gets one from Cinemeta and an IMDb poster', async () => {
  const p = fakePrisma()
  await markNotInterested(p, 'acc', 'tt0111161', 'movie')
  const [row] = await listNotInterested(p, 'acc', { fetchImpl: cinemeta })
  assert.equal(row.itemName, 'The Shawshank Redemption')
  assert.equal(row.poster, 'https://images.metahub.space/poster/small/tt0111161/img')
})

test('only web addresses are kept as posters', async () => {
  const p = fakePrisma()
  await markNotInterested(p, 'acc', 'kitsu:1', 'series', 'X', 'javascript:alert(1)')
  assert.equal(p.rows[0].poster, null)
})

test('hiding again fills in a missing name without losing one already kept', async () => {
  const p = fakePrisma()
  await markNotInterested(p, 'acc', 'tt7654321', 'movie')
  await markNotInterested(p, 'acc', 'tt7654321', 'movie', 'Wildwood')
  await markNotInterested(p, 'acc', 'tt7654321', 'movie')
  assert.equal(p.rows.length, 1)
  assert.equal(p.rows[0].itemName, 'Wildwood')
})

test('bring back removes it for the household and only for this account', async () => {
  const p = fakePrisma()
  await markNotInterested(p, 'acc', 'tt1', 'movie', 'A')
  await markNotInterested(p, 'other', 'tt1', 'movie', 'A')
  assert.equal(await unmarkNotInterested(p, 'acc', 'tt1'), true)
  assert.equal(await unmarkNotInterested(p, 'acc', 'tt1'), false)
  assert.deepEqual(p.rows.map((r) => r.accountId), ['other'])
})
