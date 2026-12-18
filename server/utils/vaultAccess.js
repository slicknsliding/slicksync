// A Vault key's History (the VaultAccessLog table): each time it was shown,
// copied, tested, changed or added, saved in a recovery kit, sent to a new
// server, or given another address to be checked at, from which device and
// address. Read by GET /api/vault/:id/history for the clock button on the
// Vault card.
//
// Only what a person did is kept. SlickSync using a key itself - its checks,
// putting it into addons, the nightly backup - happens all day and would
// bury the lines worth reading. (A Test a person runs is kept, with its result.)
//
// Also here: the limit on showing, copying and testing keys. More than REVEAL_LIMIT in
// REVEAL_WINDOW_MS for one account and the next one is refused for a few
// minutes - normal use never gets near it, but a stolen session cannot empty
// the Vault in one go. Giving a key another check address counts too: the next
// check sends the key there. A recovery kit and a move code hold every key, so
// they have their own, smaller limit.

const KEEP_DAYS = 365
const LIST_LIMIT = 100
const REVEAL_LIMIT = 30
const REVEAL_WINDOW_MS = 10 * 60 * 1000
const LIMIT_MESSAGE = 'You’ve shown keys a lot in a short time. Wait a few minutes, then try again.'
const ADDRESS_LIMIT_MESSAGE = 'Too many key changes in a short time. Wait a few minutes, then try again.'
const WHOLE_VAULT_LIMIT = 3
const WHOLE_VAULT_WINDOW_MS = 60 * 60 * 1000
const KIT_LIMIT_MESSAGE = `You’ve saved ${WHOLE_VAULT_LIMIT} recovery kits in the last hour. Wait a while, then try again.`
const MOVE_LIMIT_MESSAGE = `You’ve used ${WHOLE_VAULT_LIMIT} move codes in the last hour. Wait a while, then try again.`

// swapped: SlickSync traded it with its backup key (failover, and back).
// address: the address its check sends it to was changed (result = the new host).
// kit: saved in a recovery kit. sent: taken by a new server with a move code.
const ACTIONS = new Set(['shown', 'copied', 'moved', 'changed', 'added', 'swapped', 'tested', 'address', 'kit', 'sent'])

/** "Chrome on Windows", from the browser's own description. */
function deviceFromUserAgent(ua) {
  const s = String(ua || '')
  if (!s) return null
  const browser = /Edg(e|A|iOS)?\//.test(s) ? 'Edge'
    : /OPR\/|Opera/.test(s) ? 'Opera'
    : /SamsungBrowser/.test(s) ? 'Samsung Internet'
    : /Firefox|FxiOS/.test(s) ? 'Firefox'
    : /Chrome|CriOS|Chromium/.test(s) ? 'Chrome'
    : /Safari/.test(s) ? 'Safari'
    : /curl|wget|python|node|bun|axios|okhttp/i.test(s) ? 'A script'
    : 'A browser'
  const os = /iPhone|iPod/.test(s) ? 'iPhone'
    : /iPad/.test(s) ? 'iPad'
    : /Android/.test(s) ? 'Android'
    : /CrOS/.test(s) ? 'ChromeOS'
    : /Macintosh|Mac OS X/.test(s) ? 'Mac'
    : /Windows/.test(s) ? 'Windows'
    : /Linux/.test(s) ? 'Linux'
    : null
  return os ? `${browser} on ${os}` : browser
}

/** The address the request came from (trust proxy is set to one hop). */
function clientAddress(req) {
  const ip = String(req?.ip || req?.socket?.remoteAddress || '')
  return ip.replace(/^::ffff:/, '') || null
}

/** What a Test came back with, as stored: "ok", "rejected:403", "rejected" or "unknown". */
function testResultCode(result) {
  if (result?.ok === true) return 'ok'
  if (result?.ok === false) {
    const code = String(result.message || '').match(/\b([1-5]\d\d)\b/)
    return code ? `rejected:${code[1]}` : 'rejected'
  }
  return 'unknown'
}

async function recordVaultAccess(prisma, { accountId, entryId, action, req, device, result }) {
  try {
    if (!prisma?.vaultAccessLog || !entryId || !ACTIONS.has(action)) return
    const now = new Date()
    await prisma.vaultAccessLog.create({
      data: {
        accountId: accountId || 'default',
        entryId,
        action,
        device: device || deviceFromUserAgent(req?.headers?.['user-agent']),
        ip: req ? clientAddress(req) : null,
        ...(result ? { result } : {}),
      },
    })
    const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400000)
    await prisma.vaultAccessLog.deleteMany({ where: { entryId, at: { lt: cutoff } } })
  } catch (e) {
    console.warn('[VaultAccess] Could not record:', e?.message)
  }
}

// The fields a check can take its address from (utils/vaultCheckers.js).
function addressesIn(testConfig) {
  let cfg = testConfig
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = null } }
  if (!cfg || typeof cfg !== 'object') return []
  const text = (v) => (typeof v === 'string' ? v.trim().replace(/\/+$/, '') : '')
  const host = text(cfg.host)
  return [text(cfg.url), text(cfg.baseUrl), host && (cfg.port ? `${host}:${cfg.port}` : host)].filter(Boolean)
}

/** Only the host (and port): the rest of an address can hold a login or a key. */
function hostOf(address) {
  for (const candidate of [address, `http://${address}`]) {
    try { const { host } = new URL(candidate); if (host) return host.slice(0, 120) } catch { /* try the next */ }
  }
  return null
}

/**
 * The address a saved key would go to that it did not go to before, or null.
 * { host } is what History shows; it is null for text that is no address.
 */
function newCheckAddress(before, after) {
  const known = new Set(addressesIn(before))
  const fresh = addressesIn(after).find((a) => !known.has(a))
  return fresh ? { host: hostOf(fresh) } : null
}

/**
 * Every key left at once: a line in each one's History, then the notice (bell,
 * push and Discord, as the Vault alerts are set). kind: 'kit' or 'sent'.
 */
async function wholeVaultLeft(prisma, { accountId, kind, req }) {
  const account = accountId || 'default'
  const ip = clientAddress(req)
  // A move code is read by the new server, not by a browser.
  const device = kind === 'kit' ? deviceFromUserAgent(req?.headers?.['user-agent']) : null
  let keys = 0
  try {
    const entries = await prisma.vaultEntry.findMany({ where: { accountId: account }, select: { id: true } })
    keys = entries.length
    if (!keys) return
    await prisma.vaultAccessLog.createMany({ data: entries.map((e) => ({ accountId: account, entryId: e.id, action: kind, device, ip })) })
    await prisma.vaultAccessLog.deleteMany({ where: { accountId: account, at: { lt: new Date(Date.now() - KEEP_DAYS * 86400000) } } })
  } catch (e) {
    console.warn('[VaultAccess] Could not record:', e?.message)
  }
  if (!keys) return
  const from = [device, ip].filter(Boolean).join(', ')
  const notice = kind === 'kit'
    ? { title: 'Recovery kit saved', message: `Every Vault key is in it.${from ? ` ${from}` : ''}` }
    : { title: 'Vault sent to a new server', message: `Every key in it, with a move code${ip ? `, to ${ip}` : ''}` }
  // Not waited for: a slow webhook must not hold up the download.
  require('./vaultMonitor').sendVaultNotice(prisma, account, notice).catch((e) => console.warn('[VaultAccess] Could not send the notice:', e?.message))
}

async function listVaultHistory(prisma, { accountId, entryId }) {
  const rows = await prisma.vaultAccessLog.findMany({
    where: { accountId: accountId || 'default', entryId },
    orderBy: { at: 'desc' },
    take: LIST_LIMIT,
  })
  return rows.map((r) => ({ id: r.id, at: r.at, action: r.action, device: r.device, ip: r.ip, result: r.result || null }))
}

// One sliding window per account and kind, in memory: a restart clears it,
// which is fine for limits this short.
const windows = new Map()

function takeSlot(kind, accountId, limit, windowMs, now, { only = false } = {}) {
  const key = `${kind}:${accountId || 'default'}`
  const recent = (windows.get(key) || []).filter((t) => now - t < windowMs)
  const free = recent.length < limit
  if (free && !only) recent.push(now)
  windows.set(key, recent)
  return free
}
const giveBack = (kind, accountId) => { windows.get(`${kind}:${accountId || 'default'}`)?.pop() }

/** True when this account may show, copy, test or re-address one more key right now. */
const takeRevealSlot = (accountId, now = Date.now()) => takeSlot('key', accountId, REVEAL_LIMIT, REVEAL_WINDOW_MS, now)
/** True when this account may save one more recovery kit right now. */
const takeKitSlot = (accountId, now = Date.now()) => takeSlot('kit', accountId, WHOLE_VAULT_LIMIT, WHOLE_VAULT_WINDOW_MS, now)
/** A kit that could not be built was not saved: it does not count. */
const giveBackKitSlot = (accountId) => giveBack('kit', accountId)
/**
 * Move codes count when a new server uses one, not when they are made: a code
 * that never worked (the new server could not reach this one) took nothing.
 */
const takeMoveSlot = (accountId, now = Date.now()) => takeSlot('move', accountId, WHOLE_VAULT_LIMIT, WHOLE_VAULT_WINDOW_MS, now)
const giveBackMoveSlot = (accountId) => giveBack('move', accountId)
/** True when a code made now could still be used. Uses nothing up. */
const moveSlotFree = (accountId, now = Date.now()) => takeSlot('move', accountId, WHOLE_VAULT_LIMIT, WHOLE_VAULT_WINDOW_MS, now, { only: true })

function resetRevealSlots() {
  windows.clear()
}

module.exports = {
  deviceFromUserAgent,
  clientAddress,
  recordVaultAccess,
  wholeVaultLeft,
  newCheckAddress,
  testResultCode,
  listVaultHistory,
  takeRevealSlot,
  takeKitSlot,
  giveBackKitSlot,
  takeMoveSlot,
  giveBackMoveSlot,
  moveSlotFree,
  resetRevealSlots,
  LIMIT_MESSAGE,
  ADDRESS_LIMIT_MESSAGE,
  KIT_LIMIT_MESSAGE,
  MOVE_LIMIT_MESSAGE,
  WHOLE_VAULT_LIMIT,
  WHOLE_VAULT_WINDOW_MS,
  REVEAL_LIMIT,
  REVEAL_WINDOW_MS,
}
