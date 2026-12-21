// A Nuvio sign-in that Nuvio has said is gone is not asked for again and again.
//
// Each operation builds a fresh provider, and every one of them tried the
// same dead refresh token: about a thousand refused calls in three days on
// one instance with five such people. Worse, once the server had refreshed a
// sign-in at least once, the token it kept in memory won over the one in the
// database, so a person who reconnected stayed "expired" until a restart.
const test = require('node:test')
const assert = require('node:assert/strict')
const nuvio = require('../server/providers/nuvio')
const { createNuvioProvider } = nuvio

const realFetch = global.fetch
const jwt = (secondsFromNow) => ['h', Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString('base64'), 's'].join('.')
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const GONE = { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' }

// A stand-in for Nuvio: `tokens` maps a refresh token to what the sign-in
// endpoint answers for it (a function), and every addons read succeeds.
function backend(t, tokens) {
  const state = { asked: [] }
  global.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.pathname === '/auth/v1/token') {
      const { refresh_token: token } = JSON.parse(init.body)
      state.asked.push(token)
      const answer = tokens[token]
      return answer ? answer() : json(GONE, 400)
    }
    if (u.pathname === '/rest/v1/addons') return json([])
    return json({}, 404)
  }
  t.after(() => { global.fetch = realFetch })
  return state
}

const provider = (userId, refreshToken, saved = []) => createNuvioProvider({
  userId, refreshToken, profileId: 1,
  onTokenRefresh: async (token) => { saved.push(token) },
})
const expired = (promise) => assert.rejects(promise, (e) => e.code === 'PROVIDER_AUTH_EXPIRED')

test('a sign-in Nuvio says is gone is asked for once, not on every operation', async (t) => {
  const state = backend(t, {})
  for (let i = 0; i < 5; i++) await expired(provider('dead-1', 'gone-token').getAddons())
  assert.deepEqual(state.asked, ['gone-token'])
})

test('reconnecting works at once, even after the server had refreshed the old sign-in', async (t) => {
  const state = backend(t, {
    // Works once, and hands back an access token that has already run out,
    // so the next operation has to refresh again with the rotated token.
    'first-token': () => json({ access_token: jwt(-10), refresh_token: 'rotated-token' }),
    'new-token': () => json({ access_token: jwt(3600), refresh_token: 'new-rotated' }),
  })
  await provider('reconnect-1', 'first-token').getAddons()
  // The person signed out elsewhere: the rotated token is gone.
  await expired(provider('reconnect-1', 'rotated-token').getAddons())
  // They reconnect, and the database now holds a new token.
  const saved = []
  await provider('reconnect-1', 'new-token', saved).getAddons()
  assert.deepEqual(state.asked, ['first-token', 'rotated-token', 'new-token'])
  assert.deepEqual(saved, ['new-rotated'])
  // And the working sign-in is used from memory afterwards.
  await provider('reconnect-1', 'new-token').getAddons()
  assert.equal(state.asked.length, 3)
})

test('a failure that is not "gone" is asked for again', async (t) => {
  let busy = true
  const state = backend(t, {
    'fine-token': () => (busy ? json({ message: 'rate limited' }, 429) : json({ access_token: jwt(3600), refresh_token: 'fine-rotated' })),
  })
  await expired(provider('busy-1', 'fine-token').getAddons())
  busy = false
  await provider('busy-1', 'fine-token').getAddons()
  assert.deepEqual(state.asked, ['fine-token', 'fine-token'])
})

test('a gone sign-in is checked again after a few hours', async (t) => {
  const state = backend(t, {})
  await expired(provider('later-1', 'gone-token').getAddons())
  await expired(provider('later-1', 'gone-token').getAddons())
  assert.equal(state.asked.length, 1)
  const realNow = Date.now
  t.after(() => { Date.now = realNow })
  Date.now = () => realNow() + nuvio._test.DEAD_SIGN_IN_RECHECK_MS + 1000
  await expired(provider('later-1', 'gone-token').getAddons())
  assert.equal(state.asked.length, 2)
})

test('two rows of one Nuvio account: the working one is not held back by the other', async (t) => {
  const state = backend(t, {
    'good-token': () => json({ access_token: jwt(3600), refresh_token: 'good-rotated' }),
  })
  await expired(provider('shared-1', 'stale-copy').getAddons())
  await provider('shared-1', 'good-token').getAddons()
  // The row holding the stale copy now rides on the working sign-in.
  await provider('shared-1', 'stale-copy').getAddons()
  assert.deepEqual(state.asked, ['stale-copy', 'good-token'])
})
