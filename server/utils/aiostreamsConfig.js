// Watching AIOStreams configurations for outside changes (reads only; the
// one write, for profile variants, is writeConfig below - see its callers).
//
// Someone who watches in AIOStreams' own apps has no Stremio or Nuvio account
// for Account Guard to watch; their AIOStreams configuration is their setup.
// When they were added with the configuration's password, SlickSync keeps it
// (encrypted - AIOStreams' configuration API takes nothing else) and reads the
// configuration now and then. If it changed since the last look, the
// household hears about it: which addons came or went, which debrid services,
// which household users, or that some other setting moved.
//
// What SlickSync ever writes to a configuration - each through writeConfig
// below, each preceded by noteOutsideChanges and followed by rebaseline, so
// none is ever reported as an outside change:
// - its own profile variants, when the household gives a profile collections
//   of its own (utils/aioProfileVariants.js);
// - debrid keys that match a rotated Vault key, for people opted in
//   (utils/aioServiceKeys.js);
// - the SlickTrax link, added (or switched back on) when AIOStreams watch
//   history is turned on for someone (utils/aioSlickTrax.js);
// - household users added from the household card, and their PINs changed
//   or removed (utils/aioHousehold.js);
// - an earlier version of the configuration, put back from its history
//   (utils/aioConfigHistory.js), keeping today's debrid services, household
//   users and API keys unless asked otherwise.
// Every version seen is kept (encrypted) for that history.
// Nothing else in a configuration is touched.

const crypto = require('crypto')
const { personalAddressCode } = require('../providers/jellyfinAuth')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHECK_INTERVAL_MS = 30 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20000

// Values that change without anyone touching the configuration.
const VOLATILE_KEYS = new Set(['encryptedPassword', 'ip', 'uuid', 'healthResults', 'trusted', 'showChanges'])

function restrictsPrivateAddresses() {
  try { return require('./config').INSTANCE_TYPE === 'public' } catch { return false }
}

// The address check at the top of readConfig and writeConfig vouches for the
// first address only. On an instance serving strangers the fetch itself holds
// every redirect to the same rule; a household install fetches as it always did.
function guardedFetch(url, init) {
  return restrictsPrivateAddresses()
    ? require('./safeUrl').safeFetch(url, init, { allowPrivate: false })
    : fetch(url, init)
}

function unreachableMessage(e) {
  if (/^(blocked host|unsupported protocol|invalid url|too many redirects)$/.test(e?.message || '')) {
    return 'AIOStreams sent this server to an address it does not connect to'
  }
  return `Could not reach AIOStreams: ${e?.cause?.code || e?.message || 'network error'}`
}

/** The AIOStreams instance behind a Jellyfin address: everything before /jellyfin. */
function instanceBase(serverUrl) {
  try {
    const url = new URL(serverUrl)
    const i = url.pathname.toLowerCase().indexOf('/jellyfin')
    const prefix = i >= 0 ? url.pathname.slice(0, i) : ''
    return `${url.origin}${prefix.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

/**
 * Which configuration a sign-in was to. A sign-in picker address names it in
 * its path (/jellyfin/u/<alias>, or /jellyfin/<uuid>/<key>); on the plain
 * address it is the first part of the user name ("<uuid>" or "<uuid>/Sam").
 * A personal sign-in address (/jellyfin/p/<code>) names a person, not a
 * configuration: there a typed name is just the person's name, and only a
 * typed configuration UUID is an account.
 */
function configAccountFrom(serverUrl, typedLogin) {
  try {
    if (personalAddressCode(serverUrl)) {
      const typedAccount = String(typedLogin || '').trim()
      const first = typedAccount.includes('/') ? typedAccount.slice(0, typedAccount.indexOf('/')) : typedAccount
      return UUID_RE.test(first) ? first : null
    }
    const path = new URL(serverUrl).pathname
    const alias = /\/jellyfin\/u\/([^/]+)\/?$/i.exec(path)
    if (alias) return decodeURIComponent(alias[1])
    const picker = /\/jellyfin\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[^/]+\/?$/i.exec(path)
    if (picker) return picker[1]
  } catch {
    return null
  }
  const typed = String(typedLogin || '').trim()
  if (!typed) return null
  return typed.includes('/') ? typed.slice(0, typed.lastIndexOf('/')) : typed
}

async function readConfig({ serverUrl, account, password }) {
  const base = instanceBase(serverUrl)
  if (!base || !account) throw Object.assign(new Error('Not an AIOStreams configuration'), { status: 400 })
  if (restrictsPrivateAddresses()) {
    const { assertSafeUrl } = require('./safeUrl')
    await assertSafeUrl(base)
  }
  const auth = Buffer.from(`${account}:${password}`).toString('base64')
  let res
  try {
    res = await guardedFetch(`${base}/api/v1/user?raw=true`, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e) {
    throw Object.assign(new Error(unreachableMessage(e)), { status: 502 })
  }
  const body = await require('./boundedBody').readJsonBounded(res)
  if (!res.ok || !body?.success || !body?.data?.userData) {
    throw Object.assign(new Error(body?.error?.message || `AIOStreams answered ${res.status}`), { status: res.status })
  }
  return body.data.userData
}

/**
 * Save a configuration read with readConfig. AIOStreams replaces the whole
 * configuration on save, so callers change only their own parts of what they
 * just read and send all of it back.
 */
/**
 * The AIOStreams this install signs in to for Now Playing (AIOSTREAMS_URL and
 * its dashboard sign-in, utils/proxyStreamMonitor.js). A protected AIOStreams
 * only saves configuration changes from someone signed in there, and that
 * sign-in is one - so on a household's own install, adding household users
 * and the rest work with nothing more to enter. Never on an instance serving
 * strangers: the operator's sign-in must not open everyone's configurations.
 */
function ownInstanceLogin(base) {
  const url = process.env.AIOSTREAMS_URL
  const username = process.env.AIOSTREAMS_AUTH_USERNAME
  const password = process.env.AIOSTREAMS_AUTH_PASSWORD
  if (!url || !username || !password || !base || restrictsPrivateAddresses()) return null
  try {
    if (new URL(url).origin.toLowerCase() !== new URL(base).origin.toLowerCase()) return null
  } catch {
    return null
  }
  return { username, password }
}

const sessions = new Map()
async function ownInstanceSession(base, { fresh = false } = {}) {
  const login = ownInstanceLogin(base)
  if (!login) return null
  const hit = sessions.get(base)
  if (hit && !fresh && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.cookie
  try {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(login),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) { sessions.delete(base); return null }
    const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)
    const cookie = set.map((c) => String(c).split(';')[0]).join('; ')
    if (!cookie) return null
    sessions.set(base, { at: Date.now(), cookie })
    return cookie
  } catch {
    return null
  }
}

async function writeConfig({ serverUrl, account, password }, config) {
  const base = instanceBase(serverUrl)
  if (!base || !account) throw Object.assign(new Error('Not an AIOStreams configuration'), { status: 400 })
  if (restrictsPrivateAddresses()) {
    const { assertSafeUrl } = require('./safeUrl')
    await assertSafeUrl(base)
  }
  const auth = Buffer.from(`${account}:${password}`).toString('base64')
  const put = async (cookie) => {
    try {
      return await guardedFetch(`${base}/api/v1/user`, {
        method: 'PUT',
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify({ config }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (e) {
      throw Object.assign(new Error(unreachableMessage(e)), { status: 502 })
    }
  }
  const cookie = await ownInstanceSession(base)
  let res = await put(cookie)
  let body = await require('./boundedBody').readJsonBounded(res)
  // A session that ran out: sign in again once.
  if (cookie && (body?.error?.code === 'ADDON_PASSWORD_INVALID' || res.status === 401)) {
    const again = await ownInstanceSession(base, { fresh: true })
    if (again) { res = await put(again); body = await require('./boundedBody').readJsonBounded(res) }
  }
  if (!res.ok || !body?.success) {
    // A protected AIOStreams (its own sign-in page switched on) only saves
    // changes made while signed in there; it calls that an "addon password".
    if (body?.error?.code === 'ADDON_PASSWORD_INVALID' || /invalid addon password/i.test(body?.error?.message || '')) {
      throw Object.assign(new Error('Your AIOStreams only saves changes made while signed in on its own page - make this change there instead.'), { status: 409, protectedInstance: true })
    }
    throw Object.assign(new Error(body?.error?.message || `AIOStreams answered ${res.status}`), { status: res.status >= 500 ? 502 : 400 })
  }
}

/**
 * After SlickSync's own write: take the configuration as it is now as the
 * baseline for everyone it is watched through, so the next look finds no
 * outside change.
 */
async function rebaseline(prisma, person, config, reason = 'slicksync') {
  const state = JSON.stringify({ ...summarize(config), checkedAt: new Date().toISOString() })
  await prisma.user.updateMany({
    where: { accountId: person.accountId, aioConfigId: person.aioConfigId, jellyfinServerUrl: person.jellyfinServerUrl },
    data: { aioConfigStateJson: state },
  })
  // The version SlickSync's write left behind (utils/aioConfigHistory.js).
  await require('./aioConfigHistory').remember(prisma, person, config, reason)
}

/**
 * The password that opens the configuration's API: what was typed, or - for a
 * household user with a PIN, typed as password/1234 - the part before the PIN.
 */
async function findWorkingPassword({ serverUrl, account, password }) {
  const candidates = [password]
  const slash = String(password || '').lastIndexOf('/')
  if (slash > 0) candidates.push(password.slice(0, slash))
  for (const candidate of candidates) {
    try {
      const config = await readConfig({ serverUrl, account, password: candidate })
      return { password: candidate, config }
    } catch (e) {
      if (e.status !== 401 && e.status !== 403) throw e
    }
  }
  return null
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => !VOLATILE_KEYS.has(k)).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

const hashOf = (value) => crypto.createHash('sha256').update(stableJson(value)).digest('hex').slice(0, 16)

// The household in one shape, so an AIOStreams that moves it to
// config.profiles isn't reported as a change - nor is the empty household
// list or empty owner entry that move leaves behind or drops.
function inOneShape(config) {
  const out = require('./aioProfiles').inOldShape(config || {})
  const jellyfin = out.jellyfin
  if (!jellyfin || typeof jellyfin !== 'object' || Array.isArray(jellyfin)) return out
  const tidy = { ...jellyfin }
  if (tidy.primary && typeof tidy.primary === 'object' && stableJson(tidy.primary) === '{}') delete tidy.primary
  if (Array.isArray(tidy.personas) && !tidy.personas.length) delete tidy.personas
  const { jellyfin: _jellyfin, ...rest } = out
  return stableJson(tidy) === '{}' ? rest : { ...rest, jellyfin: tidy }
}

/**
 * Whether a stored fingerprint is this configuration. One stored before the
 * household was compared in one shape is the configuration exactly as read,
 * so an instance whose AIOStreams had already moved isn't told it changed.
 */
function isSameVersion(storedHash, config) {
  if (!storedHash) return false
  if (storedHash === hashOf(inOneShape(config)) || storedHash === hashOf(config || {})) return true
  // A look taken before AIOStreams renamed a service is the same version.
  const before = withOldServiceIds(config)
  return !!before && (storedHash === hashOf(inOneShape(before)) || storedHash === hashOf(before))
}

// Services AIOStreams has renamed: new id -> old id. AIOStreams rewrites the
// old id everywhere in a configuration it reads (its applyMigrations), so a
// configuration nobody touched reads back changed; it is not an outside change.
const RENAMED_SERVICES = { nntp: 'stremio_nntp' }
const RENAMED_SERVICE_ID = new RegExp(`\\b(?:${Object.keys(RENAMED_SERVICES).join('|')})\\b`, 'g')

/** The configuration with renamed services under their old ids, as AIOStreams' rename does it in reverse - or null when nothing was renamed. */
function withOldServiceIds(config) {
  if (!Array.isArray(config?.services) || !config.services.some((s) => RENAMED_SERVICES[s?.id])) return null
  const back = (value) => {
    if (typeof value === 'string') return value.replace(RENAMED_SERVICE_ID, (id) => RENAMED_SERVICES[id])
    if (Array.isArray(value)) return value.map(back)
    if (value && typeof value === 'object') {
      const out = {}
      // Like AIOStreams' own rename, credentials are left as they are.
      for (const [key, v] of Object.entries(value)) out[key] = key === 'credentials' ? v : back(v)
      return out
    }
    return value
  }
  return back(config)
}

/** What a person would recognise in a configuration, and a hash of all of it. */
function summarize(config) {
  const addons = (Array.isArray(config?.presets) ? config.presets : []).map((p) => ({
    id: String(p.instanceId || ''),
    name: String(p.options?.name || p.type || 'Addon'),
    enabled: p.enabled !== false,
  }))
  const services = (Array.isArray(config?.services) ? config.services : []).map((s) => ({
    id: String(s.id || ''),
    enabled: s.enabled !== false,
    // Whether its key changed, never the key itself.
    keyHash: crypto.createHash('sha256').update(stableJson(s.credentials || {})).digest('hex').slice(0, 12),
  }))
  const { othersOf } = require('./aioProfiles')
  const users = othersOf(config).map((p) => String(p.name || p.id || ''))
  // Which household users are kept separate, and a fingerprint of their
  // personal address (never the address itself).
  const apart = {}
  for (const p of othersOf(config)) {
    apart[String(p.name || p.id || '')] = p.hidden === true
      ? (p.address ? crypto.createHash('sha256').update(String(p.address)).digest('hex').slice(0, 8) : 'none')
      : null
  }
  // Which catalogs show, and in what order - the order also decides which make
  // AIOStreams' library limit.
  const catalogOrder = crypto.createHash('sha256')
    .update(stableJson((Array.isArray(config?.catalogModifications) ? config.catalogModifications : []).map((m) => [m?.id, m?.type, m?.enabled !== false])))
    .digest('hex').slice(0, 12)
  const hash = hashOf(inOneShape(config))
  return { addons, services, users, apart, catalogOrder, hash }
}

const SERVICE_NAMES = {
  realdebrid: 'Real-Debrid', alldebrid: 'AllDebrid', premiumize: 'Premiumize', debridlink: 'Debrid-Link',
  torbox: 'TorBox', easydebrid: 'EasyDebrid', offcloud: 'Offcloud', putio: 'put.io', pikpak: 'PikPak',
  seedr: 'Seedr', easynews: 'Easynews',
  // Named as AIOStreams' own services page names them.
  debrider: 'Debrider', nntp: 'NNTP', stremio_nntp: 'NNTP', nzbdav: 'NzbDAV', altmount: 'AltMount',
  stremthru_newz: 'StremThru Newz', aiostreams: 'AIOStreams', torrin: 'Torrin', qbittorrent: 'qBittorrent',
}
const serviceName = (id) => SERVICE_NAMES[id] || id
/** A service's id now, for comparing looks taken before and after AIOStreams renamed it. */
const OLD_TO_NEW_SERVICE = Object.fromEntries(Object.entries(RENAMED_SERVICES).map(([now, was]) => [was, now]))
const currentServiceId = (id) => OLD_TO_NEW_SERVICE[id] || id

/** The changes between two looks, in words. */
function describeChanges(before, after) {
  const out = []
  const beforeAddons = new Map((before.addons || []).map((a) => [a.id, a]))
  const afterAddons = new Map((after.addons || []).map((a) => [a.id, a]))
  for (const [id, a] of afterAddons) if (!beforeAddons.has(id)) out.push(`added ${a.name}`)
  for (const [id, a] of beforeAddons) if (!afterAddons.has(id)) out.push(`removed ${a.name}`)
  for (const [id, a] of afterAddons) {
    const was = beforeAddons.get(id)
    if (was && was.enabled !== a.enabled) out.push(`${a.enabled ? 'turned on' : 'turned off'} ${a.name}`)
  }
  const beforeServices = new Map((before.services || []).map((s) => [currentServiceId(s.id), s]))
  const afterServices = new Map((after.services || []).map((s) => [currentServiceId(s.id), s]))
  for (const [id] of afterServices) if (!beforeServices.has(id)) out.push(`added ${serviceName(id)}`)
  for (const [id] of beforeServices) if (!afterServices.has(id)) out.push(`removed ${serviceName(id)}`)
  for (const [id, s] of afterServices) {
    const was = beforeServices.get(id)
    if (!was) continue
    if (was.keyHash !== s.keyHash) out.push(`changed the ${serviceName(id)} key`)
    else if (was.enabled !== s.enabled) out.push(`${s.enabled ? 'turned on' : 'turned off'} ${serviceName(id)}`)
  }
  const beforeUsers = new Set(before.users || [])
  const afterUsers = new Set(after.users || [])
  for (const u of afterUsers) if (!beforeUsers.has(u)) out.push(`added profile ${u}`)
  for (const u of beforeUsers) if (!afterUsers.has(u)) out.push(`removed profile ${u}`)
  // Looks taken before this was recorded carry no `apart`; nothing to compare.
  if (before.apart && after.apart) {
    for (const u of afterUsers) {
      if (!beforeUsers.has(u)) continue
      const was = before.apart[u] ?? null
      const now = after.apart[u] ?? null
      if (was === null && now !== null) out.push(`kept profile ${u} separate`)
      else if (was !== null && now === null) out.push(`stopped keeping profile ${u} separate`)
      else if (was !== null && was !== now) out.push(`gave profile ${u} a new sign-in address`)
    }
  }
  // Looks taken before catalogOrder existed carry none; nothing to compare.
  if (before.catalogOrder && after.catalogOrder && before.catalogOrder !== after.catalogOrder) out.push('changed the catalog order')
  if (!out.length && before.hash !== after.hash) out.push('changed other settings')
  return out
}

/**
 * When an AIOStreams person was signed in with the configuration's password,
 * keep it so the configuration can be watched. Best-effort: a sign-in through
 * Quick Connect, or a password the API turns down, just leaves it unwatched.
 */
async function rememberConfigAccess(prisma, encrypt, person, { probe, typedLogin, password }) {
  if (probe?.kind !== 'aiostreams' || password == null || password === '') return false
  const account = configAccountFrom(probe.serverUrl, typedLogin)
  if (!account) return false
  try {
    const found = await findWorkingPassword({ serverUrl: probe.serverUrl, account, password })
    if (!found) return false
    const state = { ...summarize(found.config), checkedAt: new Date().toISOString() }
    await prisma.user.update({
      where: { id: person.id },
      data: {
        aioConfigId: account,
        aioConfigPassword: encrypt(found.password, { appAccountId: person.accountId || 'default' }),
        aioConfigStateJson: JSON.stringify(state),
      },
    })
    return true
  } catch (e) {
    console.warn('[AIOStreamsConfig] Could not keep configuration access:', e?.message)
    return false
  }
}

// `push`, when given, is the push's own title and body where they differ from the bell's.
async function alert(prisma, accountId, { title, body, url, dedupeKey, push }) {
  try {
    const { createNotification } = require('./notificationStore')
    await createNotification(prisma, accountId, { type: 'sync', title, body, url, dedupeKey })
  } catch (e) {
    console.warn('[AIOStreamsConfig] bell dispatch failed:', e?.message)
  }
  try {
    const { isPushEnabled, sendPushToAccount } = require('./pushNotifications')
    if (isPushEnabled()) await sendPushToAccount(prisma, accountId, { title: push?.title || title, body: push?.body || body, url })
  } catch (e) {
    console.warn('[AIOStreamsConfig] push dispatch failed:', e?.message)
  }
}

/** One look at every watched configuration; tells the household about any change. */
async function checkConfigs(prisma, decrypt) {
  const people = await prisma.user.findMany({
    // AIOStreams only: an AIOMetadata password kept for its household users isn't one of these.
    where: { providerType: 'jellyfin', jellyfinServerKind: 'aiostreams', aioConfigPassword: { not: null } },
    select: { id: true, username: true, accountId: true, jellyfinServerUrl: true, aioConfigId: true, aioConfigPassword: true, aioConfigStateJson: true },
    // Always the same order. When several people share one configuration the
    // first of them stands for it, and what is remembered about it (its Live
    // TV sources and their outages included) is kept under that person. With
    // no order the database could hand back a different first person on the
    // next pass, and the memory started over under them.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  // One configuration can be behind several people; look once per account.
  const seen = new Set()
  for (const person of people) {
    const accountId = person.accountId || 'default'
    const key = `${accountId}|${instanceBase(person.jellyfinServerUrl)}|${person.aioConfigId}`
    if (seen.has(key)) continue
    seen.add(key)
    let before = {}
    try { before = JSON.parse(person.aioConfigStateJson || '{}') || {} } catch { before = {} }
    let config
    try {
      const password = decrypt(person.aioConfigPassword, { appAccountId: accountId })
      config = await readConfig({ serverUrl: person.jellyfinServerUrl, account: person.aioConfigId, password })
    } catch (e) {
      if ((e.status === 401 || e.status === 403) && !before.passwordRejected) {
        await prisma.user.update({ where: { id: person.id }, data: { aioConfigStateJson: JSON.stringify({ ...before, passwordRejected: true }) } })
        await alert(prisma, accountId, {
          title: `SlickSync can no longer check ${person.username}'s AIOStreams configuration`,
          body: 'Its password changed. Reconnect them with the new password to keep watching it for changes.',
          url: `/users/${person.id}`,
          dedupeKey: `aioconfig-password:${person.id}`,
        })
      }
      continue
    }
    // One configuration that cannot be compared (a hostile or broken body)
    // must not end the pass for everyone after it.
    try {
      await noteOutsideChanges(prisma, person, config, before)
    } catch (e) {
      console.warn('[AIOStreamsConfig] could not compare a configuration:', e?.message)
      continue
    }
    // Live TV: the playlists and IPTV logins this setup carries are checked
    // by themselves, and the household hears when one stops, comes back or
    // is about to run out (utils/liveTvWatch.js). Never fatal to this pass.
    try {
      const { watchLiveTv, checkSource } = require('./liveTvWatch')
      const { alerts } = await watchLiveTv(prisma, person, config, { check: checkSource })
      for (const a of alerts) await alert(prisma, accountId, a)
    } catch (e) {
      console.warn('[AIOStreamsConfig] Live TV check failed:', e?.message)
    }
  }
}

/**
 * Compare a configuration as just read with the last look; tell the
 * household what changed, and remember this look. Also run right before
 * SlickSync's own write, so an outside change made since the last look is
 * reported rather than folded into the baseline that write leaves behind.
 */
async function noteOutsideChanges(prisma, person, config, before) {
  if (!before) {
    const row = await prisma.user.findUnique({ where: { id: person.id }, select: { aioConfigStateJson: true } })
    try { before = JSON.parse(row?.aioConfigStateJson || '{}') || {} } catch { before = {} }
  }
  const accountId = person.accountId || 'default'
  const after = { ...summarize(config), checkedAt: new Date().toISOString() }
  if (before.hash && !isSameVersion(before.hash, config)) {
    const changes = describeChanges(before, after)
    const shown = changes.slice(0, 4).join(', ') + (changes.length > 4 ? `, and ${changes.length - 4} more` : '')
    await alert(prisma, accountId, {
      title: `${person.username}'s AIOStreams configuration was changed outside SlickSync`,
      body: `Someone ${shown}.`,
      // Opens the configuration's history: what changed, and putting it back.
      url: `/users/${person.id}?aioHistory=1`,
      dedupeKey: `aioconfig:${person.id}:${after.hash}`,
    })
  }
  await prisma.user.update({ where: { id: person.id }, data: { aioConfigStateJson: JSON.stringify(after) } })
  // Every version seen is kept, so an outside change can be put back.
  await require('./aioConfigHistory').remember(prisma, person, config, 'seen')
}

let timer = null
let passRunning = false

// One pass at a time. Servers that do not answer can stretch a pass past the
// gap between two of them; the next one then waits for its own turn, where it
// used to start on top of the one still running and check everything twice.
async function onePassAtATime(pass) {
  if (passRunning) return false
  passRunning = true
  try { await pass() } finally { passRunning = false }
  return true
}

function scheduleConfigGuard(prisma, decrypt) {
  if (timer) clearInterval(timer)
  const run = () => onePassAtATime(async () => {
    let failed = null
    // Profile variants first: a write here re-baselines, so the look that
    // follows doesn't report SlickSync's own fix as an outside change.
    await require('./aioProfileVariants').healProfileVariants(prisma, decrypt).catch((e) => { failed = e?.message || 'profile check failed'; console.warn('[AIOStreamsConfig] profile variants check failed:', e?.message) })
    await checkConfigs(prisma, decrypt).catch((e) => { failed = e?.message || 'configuration check failed'; console.warn('[AIOStreamsConfig] check failed:', e?.message) })
    // AIOMetadata configurations, on the same rhythm (utils/aiometadataConfig.js).
    await require('./aiometadataConfig').checkConfigs(prisma, decrypt).catch((e) => { failed = e?.message || 'AIOMetadata configuration check failed'; console.warn('[AIOStreamsConfig] AIOMetadata check failed:', e?.message) })
    // Is their AIOStreams watch history still reaching SlickSync?
    await require('./aioSlickTrax').checkSlickTrax(prisma, decrypt).catch((e) => { failed = e?.message || 'watch history check failed'; console.warn('[AIOStreamsConfig] SlickTrax check failed:', e?.message) })
    require('./jobStatus').noteRun('aiostreams', { ok: !failed, message: failed })
  }).catch((e) => { console.warn('[AIOStreamsConfig] pass failed:', e?.message) })
  setTimeout(run, 2 * 60 * 1000)
  timer = setInterval(run, CHECK_INTERVAL_MS)
}

module.exports = { ownInstanceSession,
  onePassAtATime,
  alert,
  instanceBase,
  configAccountFrom,
  readConfig,
  writeConfig,
  rebaseline,
  noteOutsideChanges,
  summarize,
  isSameVersion,
  describeChanges,
  rememberConfigAccess,
  checkConfigs,
  scheduleConfigGuard,
}
