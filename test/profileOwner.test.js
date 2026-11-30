const test = require('node:test')
const assert = require('node:assert/strict')
const { isProfilePerson, profileMainOf, loadProfileMain } = require('../server/utils/nuvioProfiles')

// A Stremio account with its main person and one separated profile, plus a
// second account whose main person must never be picked for the first.
const sam = { id: 'sam', username: 'Sam', providerType: 'stremio', stremioAccountId: 'acc1', stremioProfileId: null, createdAt: '2026-01-01' }
const maya = { id: 'maya', username: 'Maya', providerType: 'stremio', stremioAccountId: 'acc1', stremioProfileId: 'p2', nuvioProfileId: 2, createdAt: '2026-02-01' }
const other = { id: 'other', username: 'Other', providerType: 'stremio', stremioAccountId: 'acc2', stremioProfileId: null, createdAt: '2025-01-01' }

// A Nuvio sign-in: profile 1 is the main person, profile 2 separated.
const alex = { id: 'alex', username: 'Alexandra Whitmore', providerType: 'nuvio', nuvioUserId: 'nu1', nuvioProfileId: 1, createdAt: '2026-01-01' }
const kid = { id: 'kid', username: 'Kid', providerType: 'nuvio', nuvioUserId: 'nu1', nuvioProfileId: 2, createdAt: '2026-03-01' }

test('isProfilePerson: only a separated profile counts, never the main person', () => {
  assert.equal(isProfilePerson(sam), false)
  assert.equal(isProfilePerson(maya), true)
  assert.equal(isProfilePerson(alex), false)
  assert.equal(isProfilePerson(kid), true)
  assert.equal(isProfilePerson({ id: 'x', providerType: 'nuvio', nuvioUserId: 'nu1' }), false, 'no profile number = the main profile')
  assert.equal(isProfilePerson({ id: 'j', providerType: 'jellyfin' }), false)
})

test('profileMainOf: a separated profile names the main person on its own sign-in', () => {
  const people = [other, sam, maya, alex, kid]
  assert.equal(profileMainOf(maya, people)?.id, 'sam')
  assert.equal(profileMainOf(kid, people)?.id, 'alex')
})

test('profileMainOf: a main person, or a profile whose main is gone, has none', () => {
  const people = [other, sam, maya, alex, kid]
  assert.equal(profileMainOf(sam, people), null)
  assert.equal(profileMainOf(alex, people), null)
  assert.equal(profileMainOf(maya, [maya, other]), null)
  assert.equal(profileMainOf(kid, [kid, maya]), null, 'another separated profile is never the main')
})

test('profileMainOf: two main people on one sign-in picks the first one made', () => {
  const later = { ...sam, id: 'sam2', username: 'Sam again', createdAt: '2026-06-01' }
  assert.equal(profileMainOf(maya, [later, maya, sam])?.id, 'sam')
})

test('loadProfileMain: looks up only that sign-in on this account', async () => {
  const calls = []
  const prisma = {
    user: {
      findMany: async (args) => {
        calls.push(args.where)
        return [sam, maya, other].filter((u) => u.stremioAccountId === args.where.stremioAccountId)
      },
    },
  }
  assert.equal((await loadProfileMain(prisma, 'A1', maya))?.id, 'sam')
  assert.deepEqual(calls[0], { accountId: 'A1', providerType: 'stremio', stremioAccountId: 'acc1' })
  assert.equal(await loadProfileMain(prisma, 'A1', sam), null)
  assert.equal(calls.length, 1, 'a main person needs no lookup')
})
