// Short notes for one person, shown as lines on their own home page
// (the member portal) and, for people who turned notifications on from their
// own Settings, sent as a push to their devices.
//
// Stored in the account's sync settings under `personMessages`, keyed by the
// person's id, like the screen-time limits beside it. Each person keeps at most
// MAX_PER_PERSON live notes; a note goes away by itself after its `until`, when
// the person dismisses it, or when the person is deleted.
const { readSync, patchEntry } = require('./screenTime')

const KEY = 'personMessages'
const MAX_PER_PERSON = 5
const MAX_TEXT = 300
const DEFAULT_DAYS = 7
// How many days before a membership ends the person and the admin are told.
// Shared by the nightly check (userExpiration.js) and the member home page.
const ACCESS_WARN_DAYS = 3

function clean(list, now = Date.now()) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => m && typeof m.text === 'string' && m.id && (!m.until || Date.parse(m.until) > now))
}

/** The person's live notes, newest first. */
async function listPersonMessages(prisma, accountId, userId) {
  const { cfg } = await readSync(prisma, accountId)
  return clean(cfg[KEY]?.[userId]).sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

/**
 * Add a note to the person's home page. A note with the same dedupeKey
 * replaces the old one instead of stacking up.
 */
async function addPersonMessage(prisma, accountId, userId, { text, kind = 'note', days = DEFAULT_DAYS, dedupeKey = null, now = new Date() } = {}) {
  const body = String(text || '').trim().slice(0, MAX_TEXT)
  if (!userId || !body) return null
  const { cfg } = await readSync(prisma, accountId)
  const at = now.toISOString()
  const until = new Date(now.getTime() + Math.max(1, Number(days) || DEFAULT_DAYS) * 86400000).toISOString()
  const id = `${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  const note = { id, text: body, kind, at, until, ...(dedupeKey ? { dedupeKey } : {}) }
  const kept = clean(cfg[KEY]?.[userId], now.getTime()).filter((m) => !dedupeKey || m.dedupeKey !== dedupeKey)
  const next = [note, ...kept].slice(0, MAX_PER_PERSON)
  await patchEntry(prisma, accountId, KEY, userId, next)
  return note
}

async function dismissPersonMessage(prisma, accountId, userId, messageId) {
  const { cfg } = await readSync(prisma, accountId)
  const list = clean(cfg[KEY]?.[userId])
  const next = list.filter((m) => m.id !== messageId)
  if (next.length === list.length) return false
  await patchEntry(prisma, accountId, KEY, userId, next.length ? next : null)
  return true
}

async function forgetPersonMessages(prisma, accountId, userId) {
  await patchEntry(prisma, accountId, KEY, userId, null)
}

/**
 * Reach the person: a line on their home page plus a push to any device they
 * turned notifications on for. `reached` is true when at least the home line
 * was written; `pushed` counts devices the push went to.
 */
async function messagePerson(prisma, accountId, userId, { title, text, url = '/user', kind = 'note', days, dedupeKey, push = true, homeLine = true } = {}) {
  let reached = false
  let pushed = 0
  if (homeLine) reached = !!(await addPersonMessage(prisma, accountId, userId, { text, kind, days, dedupeKey }))
  if (push) {
    try {
      const { sendPushToPerson } = require('./pushNotifications')
      const r = await sendPushToPerson(prisma, accountId, userId, { title: title || 'SlickSync', body: text, url })
      pushed = r?.sent || 0
    } catch {}
  }
  return { reached: reached || pushed > 0, pushed }
}

module.exports = {
  ACCESS_WARN_DAYS,
  listPersonMessages, addPersonMessage, dismissPersonMessage, forgetPersonMessages, messagePerson,
}
