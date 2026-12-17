const test = require('node:test')
const assert = require('node:assert/strict')
const { recordRunHealth, checkRuleReferences, healthForDisplay, plainReason, readHealth, RECOVERED_SHOWN_MS } = require('../server/utils/automation/health')

// Enough of Prisma for rule health: rules (read and updated), the account
// settings, the bell, and the groups/people/addons a rule can point at.
function fakePrisma({ sync = {}, rules = [], groups = [], users = [], addons = [] } = {}) {
  const bell = []
  const byId = new Map(rules.map((r) => [r.id, r]))
  const ids = (list) => async ({ where }) => list.filter((x) => where.id.in.includes(x.id)).map((x) => ({ id: x.id }))
  return {
    bell,
    rule: (id) => byId.get(id),
    appAccount: { findUnique: async () => ({ sync: JSON.stringify(sync) }) },
    automationRule: {
      findMany: async () => [...byId.values()],
      update: async ({ where, data }) => Object.assign(byId.get(where.id), data),
    },
    group: { findMany: ids(groups) },
    user: { findMany: ids(users) },
    addon: { findMany: ids(addons) },
    notificationDigestEntry: { create: async () => ({}) },
    notification: {
      upsert: async ({ create }) => (bell.push(create), create),
      create: async ({ data }) => (bell.push(data), data),
    },
  }
}

const rule = (extra = {}) => ({ id: 'r1', name: 'Add new people to Family', health: null, actions: '[]', ...extra })
const failed = [{ type: 'user.add_to_group', ok: false, message: 'Group not found on this account' }]
const fine = [{ type: 'user.add_to_group', ok: true, message: 'Done' }]

test('the first failure marks the rule broken and tells once; later failures only count', async () => {
  const p = fakePrisma({ rules: [rule()] })
  const t0 = new Date('2026-12-15T10:00:00Z')
  await recordRunHealth(p, 'acc', p.rule('r1'), failed, t0)
  await recordRunHealth(p, 'acc', p.rule('r1'), failed, new Date('2026-12-15T11:00:00Z'))
  await recordRunHealth(p, 'acc', p.rule('r1'), failed, new Date('2026-12-15T12:00:00Z'))
  assert.equal(p.bell.length, 1)
  assert.equal(p.bell[0].title, 'Rule “Add new people to Family” needs a fix')
  assert.equal(p.bell[0].body, 'The group it points to was deleted. Edit the rule to pick another one.')
  assert.equal(p.bell[0].url, '/tasks?open=automation')
  const h = readHealth(p.rule('r1').health)
  assert.equal(h.state, 'broken')
  assert.equal(h.failures, 3)
  assert.equal(h.since, t0.toISOString())
})

test('the first clean run after breaking says it is working again, once', async () => {
  const p = fakePrisma({ rules: [rule()] })
  await recordRunHealth(p, 'acc', p.rule('r1'), failed, new Date('2026-12-14T10:00:00Z'))
  await recordRunHealth(p, 'acc', p.rule('r1'), failed, new Date('2026-12-14T11:00:00Z'))
  await recordRunHealth(p, 'acc', p.rule('r1'), fine, new Date('2026-12-15T09:02:00Z'))
  await recordRunHealth(p, 'acc', p.rule('r1'), fine, new Date('2026-12-15T10:00:00Z'))
  assert.equal(p.bell.length, 2)
  assert.equal(p.bell[1].title, 'Rule “Add new people to Family” is working again')
  const h = readHealth(p.rule('r1').health)
  assert.equal(h.state, 'recovered')
  assert.equal(h.failures, 2)
  assert.equal(h.lastFailAt, '2026-12-14T11:00:00.000Z')
})

test('"working again" shows for a day, then clears on the next run', async () => {
  const recoveredAt = '2026-12-15T09:00:00.000Z'
  const raw = JSON.stringify({ state: 'recovered', recoveredAt, failures: 1, lastFailAt: recoveredAt })
  const at = Date.parse(recoveredAt)
  assert.equal(healthForDisplay(raw, at + RECOVERED_SHOWN_MS - 1).state, 'recovered')
  assert.equal(healthForDisplay(raw, at + RECOVERED_SHOWN_MS + 1), null)
  const p = fakePrisma({ rules: [rule({ health: raw })] })
  await recordRunHealth(p, 'acc', p.rule('r1'), fine, new Date(at + RECOVERED_SHOWN_MS + 1))
  assert.equal(p.rule('r1').health, null)
  assert.equal(p.bell.length, 0)
})

test('a rule that never broke stays quiet when it works', async () => {
  const p = fakePrisma({ rules: [rule()] })
  await recordRunHealth(p, 'acc', p.rule('r1'), fine)
  assert.equal(p.rule('r1').health, null)
  assert.equal(p.bell.length, 0)
})

test('with Automation notifications off the card is still marked, with no notice', async () => {
  const p = fakePrisma({ sync: { notifyOnAutomation: false }, rules: [rule()] })
  await recordRunHealth(p, 'acc', p.rule('r1'), failed)
  assert.equal(readHealth(p.rule('r1').health).state, 'broken')
  assert.equal(p.bell.length, 0)
})

test('a deleted group, person or addon marks the rules pointing at it straight away', async () => {
  const actions = (list) => JSON.stringify(list)
  const p = fakePrisma({
    rules: [
      rule({ id: 'g', name: 'Family', actions: actions([{ type: 'user.add_to_group', config: { groupId: 'gone' } }]) }),
      rule({ id: 'u', name: 'Sync Sam', actions: actions([{ type: 'user.sync', config: { scope: 'user', userId: 'gone-user' } }]) }),
      rule({ id: 'a', name: 'Addon off', actions: actions([{ type: 'addon.disable', config: { addonId: 'gone-addon' } }]) }),
      rule({ id: 'ok', name: 'Fine', actions: actions([{ type: 'user.add_to_group', config: { groupId: 'here' } }]) }),
      // A person left over from another "Who to sync" choice is ignored by the action, so it is here too.
      rule({ id: 'scope', name: 'Everyone', actions: actions([{ type: 'user.sync', config: { scope: 'all', userId: 'gone-user' } }]) }),
    ],
    groups: [{ id: 'here' }],
  })
  const marked = await checkRuleReferences(p, 'acc')
  assert.deepEqual(marked.sort(), ['a', 'g', 'u'])
  assert.equal(readHealth(p.rule('u').health).reason, 'The person it points to was removed. Edit the rule to pick someone else.')
  assert.equal(readHealth(p.rule('a').health).reason, 'The addon it points to was removed. Edit the rule to pick another one.')
  assert.equal(p.bell.length, 3)
  // Checked again: already marked, so nothing new.
  assert.deepEqual(await checkRuleReferences(p, 'acc'), [])
  assert.equal(p.bell.length, 3)
})

test('saving a rule that still points at something deleted marks it without a notice', async () => {
  const p = fakePrisma({ rules: [rule({ actions: JSON.stringify([{ type: 'user.add_to_group', config: { groupId: 'gone' } }]) })] })
  await checkRuleReferences(p, 'acc', { notify: false })
  assert.equal(readHealth(p.rule('r1').health).state, 'broken')
  assert.equal(p.bell.length, 0)
})

test('other failures keep their own words, as a sentence', () => {
  assert.equal(plainReason('Webhook returned 500'), 'Webhook returned 500.')
  assert.equal(plainReason('That person is no longer here'), 'The person it points to was removed. Edit the rule to pick someone else.')
  assert.equal(plainReason(''), 'One of its actions failed.')
})
