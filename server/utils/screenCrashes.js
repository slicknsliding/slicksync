// Screen crashes: when a page breaks for someone, the browser reports it here
// and Metrics > Health lists it under "Screen crashes".
//
// Four facts are kept and nothing else: the kind of error (its class name),
// the page (the route, with every id taken out), the version and the browser
// family. Never the error text, names, titles, addresses or who it was. How
// many people it hit is counted with short hashes of a random id each browser
// makes for itself, salted per row, so they cannot be matched across rows or
// back to anyone.
//
// The report route is open to anyone who can reach the app (the sign-in page
// can break too), so everything is capped: a short list per account, old rows
// dropped, a ceiling on reports per hour, and an address limit on the route.
//
// One bell notice (and push) goes out when the same crash has hit more than
// one person, following the "Screen crash reports" switch
// (notifyOnCrashReports), on by default.

const crypto = require('crypto')

const KEEP_DAYS = 30
const MAX_ROWS = 50
const MAX_REPORTERS = 100
const ACCOUNT_HOURLY_CAP = 100
// Reports from nobody who is signed in (only possible when the gate is off or
// open to this route) get their own small budget, so they cannot use up the
// signed-in people's.
const ANON_HOURLY_CAP = 30

// The app's own top-level pages (client/app). Any other first segment is not
// one of ours, so it is not kept either.
const PAGES = new Set([
  'activity', 'addons', 'catalogs', 'changelog', 'discover', 'groups', 'guides', 'invitations', 'metrics',
  'settings', 'tasks', 'themes', 'users', 'vault', 'invite', 'login', 'register', 'superadmin', 'u', 'user',
])

const PAGE_NAMES = { u: 'Shared stats', user: 'Their own page', superadmin: 'Superadmin' }

function cleanKind(value) {
  const s = String(value || '').trim()
  return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(s) ? s : 'Error'
}

function cleanPage(value) {
  const path = String(value || '/').split(/[?#]/)[0]
  const parts = path.split('/').filter(Boolean).slice(0, 4)
  if (!parts.length) return '/'
  return '/' + parts.map((seg, i) => (i === 0 ? (PAGES.has(seg) ? seg : '[other]') : '[id]')).join('/')
}

function cleanVersion(value) {
  const m = String(value || '').trim().match(/^v?(\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?)$/)
  return m ? `v${m[1]}` : 'unknown'
}

function browserFamily(ua) {
  const s = String(ua || '')
  if (/Edg(e|A|iOS)?\//.test(s)) return 'Edge'
  if (/SamsungBrowser\//.test(s)) return 'Samsung Internet'
  if (/OPR\/|Opera/.test(s)) return 'Opera'
  if (/Firefox\/|FxiOS\//.test(s)) return 'Firefox'
  if (/; wv\)/.test(s)) return 'Android WebView'
  if (/CriOS\/|Chrome\/|Chromium\//.test(s)) return 'Chrome'
  if (/Safari\//.test(s) && /Version\//.test(s)) return 'Safari'
  return 'Other'
}

/** "Users" for /users/[id]; "Home" for the dashboard. */
function pageName(page) {
  const first = String(page || '/').split('/').filter(Boolean)[0]
  if (!first) return 'Home'
  if (first === '[other]') return 'Another page'
  if (PAGE_NAMES[first]) return PAGE_NAMES[first]
  const words = first.replace(/-/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const parse = (text, fallback) => {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' ? v : fallback
  } catch { return fallback }
}

// Browser families, most reports first.
function browserList(browsers) {
  return Object.entries(parse(browsers, {}))
    .filter(([, n]) => Number(n) > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }))
}

function browserWords(list) {
  if (!list.length) return 'an unknown browser'
  return list.length === 1 ? list[0].name : `mostly ${list[0].name}`
}

const hashOf = (salt, clientId) => {
  const id = /^[A-Za-z0-9-]{8,64}$/.test(String(clientId || '')) ? String(clientId) : 'someone'
  return crypto.createHash('sha256').update(`${salt}:${id}`).digest('hex').slice(0, 16)
}

// One account's reports are recorded one at a time, so two arriving together
// cannot lose each other's count.
const queues = new Map()
function oneAtATime(key, fn) {
  const before = queues.get(key) || Promise.resolve()
  const run = before.then(fn)
  const settled = run.then(() => {}, () => {})
  queues.set(key, settled)
  settled.then(() => { if (queues.get(key) === settled) queues.delete(key) })
  return run
}

// Reports per account in the current hour.
const hourly = new Map()
function overHourlyCap(accountId, now, cap = ACCOUNT_HOURLY_CAP) {
  const hour = Math.floor(now.getTime() / 3600000)
  const hit = hourly.get(accountId)
  if (!hit || hit.hour !== hour) {
    hourly.set(accountId, { hour, n: 1 })
    if (hourly.size > 5000) hourly.delete(hourly.keys().next().value)
    return false
  }
  hit.n += 1
  return hit.n > cap
}

async function prune(prisma, accountId, now) {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400000)
  await prisma.screenCrash.deleteMany({ where: { accountId, lastSeen: { lt: cutoff } } })
  const extra = await prisma.screenCrash.findMany({
    where: { accountId },
    orderBy: { lastSeen: 'desc' },
    skip: MAX_ROWS - 1,
    select: { id: true },
  })
  if (extra.length) await prisma.screenCrash.deleteMany({ where: { id: { in: extra.map((r) => r.id) } } })
}

async function noticesOn(prisma, accountId) {
  try {
    const account = await prisma.appAccount.findUnique({ where: { id: accountId }, select: { sync: true } })
    let cfg = account?.sync
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = {} } }
    return !(cfg && typeof cfg === 'object' && cfg.notifyOnCrashReports === false)
  } catch { return true }
}

function noticeWords(row) {
  const line = `${pageName(row.page)}, ${row.kind}, ${row.version}, ${browserWords(browserList(row.browsers))}.`
  return { title: `A screen is crashing for ${row.people} people`, line }
}

async function sendCrashNotice(prisma, accountId, row) {
  try {
    if (!(await noticesOn(prisma, accountId))) return
    const { title, line } = noticeWords(row)
    const body = `${line} See Metrics > Health.`
    const { queueIfDigest } = require('./notificationDigest')
    if (await queueIfDigest(prisma, accountId, { switchKey: 'notifyOnCrashReports', onByDefault: true, category: 'crash', summary: `${title} — ${body}` })) return
    const url = '/metrics?tab=health'
    const { createNotification } = require('./notificationStore')
    await createNotification(prisma, accountId, { type: 'task', title, body, url, dedupeKey: `crash-${row.id}` })
    const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')
    if (isPushEnabled()) await sendPushToAccount(prisma, accountId, { title, body: line, icon: '/android-chrome-192x192.png', url })
  } catch (e) {
    console.warn('[ScreenCrashes] Notice failed:', e?.message)
  }
}

/**
 * Record one report. Returns 'recorded', or 'capped' when this account has
 * already sent its share this hour. A notice goes out the first time the same
 * crash has hit more than one person.
 */
async function recordCrash(prisma, accountId, report = {}, { ua = '', now = new Date(), notify = sendCrashNotice, anonymous = false } = {}) {
  // An anonymous report picks its own client id, so it must never count as another
  // person, never push the admin, and never push real rows out of the list: it only
  // adds to a crash row that is already there, or starts one while there is room.
  if (anonymous ? overHourlyCap(`anon:${accountId}`, now, ANON_HOURLY_CAP) : overHourlyCap(accountId, now)) return 'capped'
  const kind = cleanKind(report.kind)
  const page = cleanPage(report.page)
  const version = cleanVersion(report.version)
  const browser = browserFamily(ua)
  return oneAtATime(accountId, async () => {
    const where = { accountId_kind_page_version: { accountId, kind, page, version } }
    let row = await prisma.screenCrash.findUnique({ where })
    if (!row) {
      if (anonymous) {
        const kept = await prisma.screenCrash.findMany({ where: { accountId }, select: { id: true }, take: MAX_ROWS })
        if (kept.length >= MAX_ROWS - 1) return 'capped'
      } else {
        await prune(prisma, accountId, now)
      }
      const salt = crypto.randomBytes(16).toString('hex')
      await prisma.screenCrash.create({
        data: {
          accountId, kind, page, version, salt,
          browsers: JSON.stringify({ [browser]: 1 }),
          reporters: JSON.stringify([hashOf(salt, report.client)]),
          people: 1, count: 1, firstSeen: now, lastSeen: now,
        },
      })
      return 'recorded'
    }
    const browsers = parse(row.browsers, {})
    browsers[browser] = (Number(browsers[browser]) || 0) + 1
    const reporters = Array.isArray(parse(row.reporters, [])) ? parse(row.reporters, []) : []
    const h = hashOf(row.salt, report.client)
    if (!anonymous && !reporters.includes(h) && reporters.length < MAX_REPORTERS) reporters.push(h)
    const people = Math.max(row.people, reporters.length)
    const tell = !anonymous && people > 1 && !row.noticeSent
    row = await prisma.screenCrash.update({
      where: { id: row.id },
      data: {
        browsers: JSON.stringify(browsers),
        reporters: JSON.stringify(reporters),
        people,
        count: { increment: 1 },
        lastSeen: now,
        ...(tell ? { noticeSent: true } : {}),
      },
    })
    if (tell) await notify(prisma, accountId, row)
    return 'recorded'
  })
}

/** The Health list: newest first, only what is kept. */
async function listCrashes(prisma, accountId, now = new Date()) {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400000)
  const rows = await prisma.screenCrash.findMany({
    where: { accountId, lastSeen: { gte: cutoff } },
    orderBy: { lastSeen: 'desc' },
    take: MAX_ROWS,
  })
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    page: r.page,
    pageName: pageName(r.page),
    version: r.version,
    browsers: browserList(r.browsers),
    people: r.people,
    peopleCapped: r.people >= MAX_REPORTERS,
    count: r.count,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
  }))
}

module.exports = {
  recordCrash,
  listCrashes,
  sendCrashNotice,
  noticeWords,
  cleanKind,
  cleanPage,
  cleanVersion,
  browserFamily,
  pageName,
  KEEP_DAYS,
  MAX_ROWS,
  MAX_REPORTERS,
  ACCOUNT_HOURLY_CAP,
  _resetForTests: () => { hourly.clear(); queues.clear() },
}
