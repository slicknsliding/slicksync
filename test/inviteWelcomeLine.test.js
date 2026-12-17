const test = require('node:test')
const assert = require('node:assert/strict')

const { joinedAppOf, cleanWelcomeLine } = require('../server/routes/invitations')

test('the app a person joined with names the next step', () => {
  assert.equal(joinedAppOf({ providerType: 'stremio' }), 'stremio')
  assert.equal(joinedAppOf({}), 'stremio')
  assert.equal(joinedAppOf({ providerType: 'nuvio' }), 'nuvio')
  assert.equal(joinedAppOf({ providerType: 'jellyfin', jellyfinServerKind: 'jellyfin' }), 'jellyfin')
  assert.equal(joinedAppOf({ providerType: 'jellyfin' }), 'jellyfin')
  assert.equal(joinedAppOf({ providerType: 'jellyfin', jellyfinServerKind: 'aiostreams' }), 'aiostreams')
})

test('a sign-in with no step to name gets none', () => {
  assert.equal(joinedAppOf({ providerType: 'jellyfin', jellyfinServerKind: 'aiometadata' }), null)
  assert.equal(joinedAppOf({ providerType: 'something-new' }), null)
})

test('a welcome line is plain text on one line, 200 characters at most', () => {
  assert.equal(cleanWelcomeLine('  Welcome, Sam.\n\nMovie night is Fridays.  '), 'Welcome, Sam. Movie night is Fridays.')
  assert.equal(cleanWelcomeLine('a\u0000b\tc'), 'a b c')
  assert.equal(cleanWelcomeLine('x'.repeat(250)).length, 200)
  // Counted in characters, so an emoji at the edge is not cut in half.
  const line = cleanWelcomeLine('y'.repeat(199) + '🎬🎬')
  assert.equal(Array.from(line).length, 200)
  assert.equal(line.endsWith('🎬'), true)
})

test('an empty or missing welcome line is none', () => {
  assert.equal(cleanWelcomeLine(''), null)
  assert.equal(cleanWelcomeLine('   \n '), null)
  assert.equal(cleanWelcomeLine(null), null)
  assert.equal(cleanWelcomeLine(undefined), null)
  assert.equal(cleanWelcomeLine(42), null)
})
