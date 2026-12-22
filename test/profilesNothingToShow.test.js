// The Profiles card asks for an account's profiles on every visit to the Users
// page, and the page waits for the answer before it shows. Someone who is not
// connected, or whose sign-in has expired, has none to show: that is answered
// as an empty list the browser can keep, not as a failure it asks about again.
// Changing a profile still says why it cannot.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const makeUsersRouter = require('../server/routes/users')

async function serve(t, users, provider) {
  const prisma = new Proxy({
    user: { findFirst: async ({ where }) => users.find((u) => u.id === where.id && u.accountId === where.accountId) || null },
  }, { get: (target, name) => target[name] || new Proxy({}, { get: () => async () => null }) })
  const app = express()
  app.use(express.json())
  const same = (v) => v
  app.use('/api/users', makeUsersRouter({
    prisma, getAccountId: () => 'acc', scopedWhere: (_req, w) => ({ ...w, accountId: 'acc' }), decrypt: same, encrypt: same,
    parseAddonIds: () => [], parseProtectedAddons: () => [], createProvider: () => provider,
  }))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }))
  return `http://127.0.0.1:${server.address().port}/api/users`
}

const nuvio = (id, extra = {}) => ({ id, accountId: 'acc', username: id, providerType: 'nuvio', nuvioUserId: `n-${id}`, nuvioRefreshToken: 'x', ...extra })
const EMPTY = { persons: [], profiles: [], misplaced: null }

test('an expired Nuvio sign-in reads as no profiles to show', async (t) => {
  const base = await serve(t, [nuvio('ann')], { getProfiles: async () => { throw new Error('Nuvio authentication expired - please reconnect') } })
  const res = await fetch(`${base}/ann/profiles`)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { provider: 'nuvio', ...EMPTY })
})

test('someone not connected reads as no profiles to show, Nuvio and Stremio', async (t) => {
  const base = await serve(t, [
    nuvio('never', { nuvioUserId: null }),
    { id: 'st', accountId: 'acc', username: 'st', providerType: 'stremio', stremioAuthKey: null },
  ], null)
  const a = await fetch(`${base}/never/profiles`)
  assert.equal(a.status, 200)
  assert.deepEqual(await a.json(), { provider: 'nuvio', ...EMPTY })
  const b = await fetch(`${base}/st/profiles`)
  assert.equal(b.status, 200)
  assert.deepEqual(await b.json(), { provider: 'stremio', ...EMPTY })
})

test('a read that failed for now is still a failure, and so is someone who does not exist', async (t) => {
  const base = await serve(t, [nuvio('ann')], { getProfiles: async () => { throw new Error('fetch failed') } })
  const res = await fetch(`${base}/ann/profiles`)
  assert.equal(res.status, 502)
  assert.match((await res.json()).message, /just now/)
  assert.equal((await fetch(`${base}/nobody/profiles`)).status, 404)
})

test('changing a profile on an expired sign-in still says why it cannot', async (t) => {
  const base = await serve(t, [nuvio('ann')], { getProfiles: async () => { throw new Error('Nuvio authentication expired - please reconnect') } })
  const res = await fetch(`${base}/ann/profiles/2`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: 'skip' }) })
  assert.equal(res.status, 502)
  assert.match((await res.json()).message, /sign-in has expired/)
})
