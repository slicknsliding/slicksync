// When an automation rule breaks, say so once - and once more when it works
// again. A rule that fails on every sync must not ring every time.
//
// The state lives in AutomationRule.health as JSON:
//   { state: 'broken', since, reason, failures, lastFailAt }
//   { state: 'recovered', recoveredAt, failures, lastFailAt }
// null while the rule works. The Automation window shows "Needs a fix" with
// the reason while broken, and "Working again" for a day after it recovers.
//
// A broken rule keeps running every time its trigger fires, so it fixes itself
// the moment, say, the group it points to exists again.
//
// Only real runs change the state (emitAutomationEvent). Test runs go through
// runActions directly and never touch it, and never alert.
//
// The notice follows the "Automation notifications" switch, on by default
// (notifyOnAutomation !== false), like the rule's own "Send a notification".

const RECOVERED_SHOWN_MS = 24 * 60 * 60 * 1000

function readHealth(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

// Plain words for the failures that mean the rule itself needs editing.
const MISSING = {
  group: 'The group it points to was deleted. Edit the rule to pick another one.',
  user: 'The person it points to was removed. Edit the rule to pick someone else.',
  addon: 'The addon it points to was removed. Edit the rule to pick another one.',
}

function plainReason(message) {
  const text = String(message || '').trim()
  if (/^Group not found/i.test(text)) return MISSING.group
  if (/^User not found|^That person is no longer here/i.test(text)) return MISSING.user
  if (/^Addon not found/i.test(text)) return MISSING.addon
  if (!text) return 'One of its actions failed.'
  return /[.!?]$/.test(text) ? text : `${text}.`
}

async function sendHealthNotice(prisma, accountId, title, body, dedupeKey) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    if (cfg && typeof cfg === 'object' && cfg.notifyOnAutomation === false) return

    const { queueIfDigest } = require('../notificationDigest')
    if (await queueIfDigest(prisma, accountId, { switchKey: 'notifyOnAutomation', onByDefault: true, category: 'automation', summary: `${title} — ${body}` })) return

    const { createNotification } = require('../notificationStore')
    await createNotification(prisma, accountId, { type: 'automation', title, body, url: '/tasks?open=automation', dedupeKey })
    const { isPushEnabled, sendPushToAccount } = require('../pushNotifications')
    if (isPushEnabled()) await sendPushToAccount(prisma, accountId, { title, body, icon: '/android-chrome-192x192.png', url: '/tasks?open=automation' })
  } catch (e) {
    console.warn('[Automation] Rule health notice failed:', e?.message)
  }
}

async function saveHealth(prisma, ruleId, health) {
  await prisma.automationRule.update({ where: { id: ruleId }, data: { health: health ? JSON.stringify(health) : null } })
}

async function markBroken(prisma, accountId, rule, reason, now = new Date(), { notify = true } = {}) {
  const current = readHealth(rule.health)
  if (current?.state === 'broken') {
    await saveHealth(prisma, rule.id, { ...current, failures: (current.failures || 1) + 1, lastFailAt: now.toISOString() })
    return false
  }
  const since = now.toISOString()
  await saveHealth(prisma, rule.id, { state: 'broken', since, reason, failures: 1, lastFailAt: since })
  if (notify) await sendHealthNotice(prisma, accountId, `Rule “${rule.name}” needs a fix`, reason, `automation-broken:${rule.id}:${since}`)
  return true
}

/**
 * After a real run: the first failure marks the rule broken and sends one
 * notice; later failures only count; the first clean run after that marks it
 * recovered and sends one more. Never throws.
 */
async function recordRunHealth(prisma, accountId, rule, results, now = new Date()) {
  try {
    const failed = (results || []).find((r) => !r.ok)
    if (failed) {
      await markBroken(prisma, accountId, rule, plainReason(failed.message), now)
      return
    }
    const current = readHealth(rule.health)
    if (current?.state === 'broken') {
      const recoveredAt = now.toISOString()
      await saveHealth(prisma, rule.id, { state: 'recovered', recoveredAt, failures: current.failures || 1, lastFailAt: current.lastFailAt || current.since })
      await sendHealthNotice(prisma, accountId, `Rule “${rule.name}” is working again`, 'It ran fine this time.', `automation-recovered:${rule.id}:${recoveredAt}`)
    } else if (current?.state === 'recovered' && now - new Date(current.recoveredAt) > RECOVERED_SHOWN_MS) {
      await saveHealth(prisma, rule.id, null)
    }
  } catch (e) {
    console.warn('[Automation] Recording rule health failed:', e?.message)
  }
}

/**
 * Rules whose actions point at a group, person or addon that no longer
 * exists. Run right after one is deleted, and whenever the rule list is
 * read, so the card is marked straight away instead of at the next run.
 * Returns the ids it marked.
 */
// notify: false when the person just saved the rule themselves.
async function checkRuleReferences(prisma, accountId, { notify = true } = {}) {
  const marked = []
  try {
    if (!accountId) return marked
    const rules = await prisma.automationRule.findMany({ where: { accountId } })
    if (rules.length === 0) return marked
    const wanted = { group: new Set(), user: new Set(), addon: new Set() }
    const refsOf = (rule) => {
      let actions = []
      try { actions = JSON.parse(rule.actions || '[]') } catch { actions = [] }
      const refs = []
      for (const a of Array.isArray(actions) ? actions : []) {
        const c = a?.config && typeof a.config === 'object' ? a.config : {}
        // A person picked only for "A specific user" counts; one left from
        // another target mode is ignored by the action, so it is here too.
        if (c.groupId && (a.type !== 'user.sync' || c.scope === 'group')) refs.push(['group', c.groupId])
        if (c.userId && (a.type !== 'user.sync' || c.scope === 'user')) refs.push(['user', c.userId])
        if (c.addonId) refs.push(['addon', c.addonId])
      }
      return refs
    }
    const perRule = rules.map((rule) => [rule, refsOf(rule)])
    for (const [, refs] of perRule) for (const [kind, id] of refs) wanted[kind].add(String(id))
    if (!wanted.group.size && !wanted.user.size && !wanted.addon.size) return marked

    const [groups, users, addons] = await Promise.all([
      wanted.group.size ? prisma.group.findMany({ where: { accountId, id: { in: [...wanted.group] } }, select: { id: true } }) : [],
      wanted.user.size ? prisma.user.findMany({ where: { accountId, id: { in: [...wanted.user] } }, select: { id: true } }) : [],
      wanted.addon.size ? prisma.addon.findMany({ where: { accountId, id: { in: [...wanted.addon] } }, select: { id: true } }) : [],
    ])
    const exists = { group: new Set(groups.map((g) => g.id)), user: new Set(users.map((u) => u.id)), addon: new Set(addons.map((a) => a.id)) }

    for (const [rule, refs] of perRule) {
      const gone = refs.find(([kind, id]) => !exists[kind].has(String(id)))
      if (!gone) continue
      if (readHealth(rule.health)?.state === 'broken') continue
      await markBroken(prisma, accountId, rule, MISSING[gone[0]], new Date(), { notify })
      marked.push(rule.id)
    }
  } catch (e) {
    console.warn('[Automation] Checking rule references failed:', e?.message)
  }
  return marked
}

/** What the Automation window shows: broken, recently recovered, or nothing. */
function healthForDisplay(raw, now = Date.now()) {
  const h = readHealth(raw)
  if (!h) return null
  if (h.state === 'broken') return h
  if (h.state === 'recovered' && now - new Date(h.recoveredAt).getTime() <= RECOVERED_SHOWN_MS) return h
  return null
}

module.exports = { recordRunHealth, checkRuleReferences, healthForDisplay, plainReason, readHealth, RECOVERED_SHOWN_MS }
