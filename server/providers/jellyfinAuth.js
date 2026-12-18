/**
 * Jellyfin-compatible servers - reaching one, telling which kind it is, and
 * signing in to it. Three kinds speak the same API: a real Jellyfin, the
 * media server every AIOStreams configuration runs, and AIOMetadata's.
 *
 * Used at connection time (Add User, sign-in, invitations) and by the
 * provider in ./jellyfin.js for every later request.
 */

const crypto = require('crypto')

const CLIENT_NAME = 'SlickSync'
const REQUEST_TIMEOUT_MS = 15000

// What utils/safeUrl.js throws when an address (or a redirect) is not one this
// instance may reach, as opposed to a network failure on the way.
const ADDRESS_REFUSALS = new Set(['invalid url', 'unsupported protocol', 'blocked host', 'unresolvable host', 'too many redirects'])

let appVersion = '1.0.0'
try { appVersion = require('../../package.json').version || appVersion } catch {}

// On an instance that serves strangers, a server address is something anyone
// with an account typed in, so it may not point this server at its own
// network. A household instance has its Jellyfin on the LAN as a rule.
function restrictsPrivateAddresses() {
  try { return require('../utils/config').INSTANCE_TYPE === 'public' } catch { return false }
}

/**
 * fetch for a request to a stored or typed server address. Where the address
 * has to be a public one it goes through safeFetch, which checks the address
 * and every redirect; a household install keeps its LAN, but still refuses
 * link-local (where a cloud host keeps its credentials).
 * An address that is refused throws an Error with `.status` 400.
 */
async function guardedFetch(url, init) {
  const strict = restrictsPrivateAddresses()
  try {
    return strict
      ? await require('../utils/safeUrl').safeFetch(url, init, { allowPrivate: false })
      : await householdFetch(url, init)
  } catch (e) {
    if (ADDRESS_REFUSALS.has(e?.message)) throw refusalError(e, strict)
    throw e
  }
}

// fetch for a household install: its LAN stays reachable, but link-local (where
// a cloud host keeps its credentials) is refused, for the address and for every
// redirect it answers with. A name that does not resolve is left for the
// request itself to fail on, as it always did there.
async function householdFetch(url, init = {}) {
  const { assertSafeUrl } = require('../utils/safeUrl')
  let current = String(url)
  let options = { ...init, redirect: 'manual' }
  for (let hop = 0; ; hop++) {
    try { await assertSafeUrl(current, { allowPrivate: true }) } catch (e) { if (e?.message !== 'unresolvable host') throw e }
    const res = await fetch(current, options)
    const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers?.get?.('location') : null
    if (!location) return res
    if (hop >= 5) throw new Error('too many redirects')
    try { await res.body?.cancel() } catch {}
    const next = new URL(location, current)
    const method = String(options.method || 'GET').toUpperCase()
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      const { body: _body, ...rest } = options
      options = { ...rest, method: 'GET' }
    }
    // Credentials meant for the first host do not travel to another one.
    if (next.origin !== new URL(current).origin && options.headers) {
      const headers = new Headers(options.headers)
      for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name)
      options = { ...options, headers }
    }
    current = next.toString()
  }
}

function refusalError(e, strict) {
  const message = e.message === 'blocked host'
    ? (strict ? 'That address is on a private network, which this instance cannot reach' : 'Server address not usable: blocked host')
    : `Server address not usable: ${e.message}`
  return Object.assign(new Error(message), { status: 400 })
}

/**
 * The address as a base every API path can be appended to. People paste what
 * their browser shows - the web client's own pages, a trailing slash, the
 * hash route - and AIOStreams hands out addresses with a path of their own
 * (`/jellyfin`, `/jellyfin/u/<alias>`), which have to be kept.
 */
function normalizeServerUrl(raw) {
  let value = String(raw || '').trim()
  if (!value) return ''
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`
  let url
  try { url = new URL(value) } catch { return '' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  url.hash = ''
  url.search = ''
  let path = url.pathname.replace(/\/+$/, '')
  path = path.replace(/\/web(\/index\.html)?$/i, '').replace(/\/index\.html$/i, '')
  return `${url.origin}${path}`
}

/**
 * The code of an AIOStreams personal sign-in address
 * (`<instance>/jellyfin/p/<code>`, one per household user that is kept
 * separate), or null for any other address. Such an address names a person,
 * not a configuration, and it dies when its code is renewed.
 */
function personalAddressCode(serverUrl) {
  try {
    const m = /\/jellyfin\/p\/([a-z0-9]{10,32})\/?$/i.exec(new URL(serverUrl).pathname)
    return m ? m[1] : null
  } catch {
    return null
  }
}

/**
 * The address one AIOStreams configuration's sign-ins share - its plain
 * `<instance>/jellyfin` - for each of the addresses AIOStreams hands out for
 * it: the plain one, the sign-in picker (`/jellyfin/<uuid>/<encrypted
 * password>`, a new encryption each time it is shown), the alias picker
 * (`/jellyfin/u/<alias>`) and personal ones (`/jellyfin/p/<code>`).
 * AIOStreams numbers a person the same on all of them, and the number is made
 * from the configuration's UUID, so a user id at this address is one person
 * whichever of them they used. Null for any other address (an AIOMetadata
 * address names its configuration in one part and is its own).
 */
const AIO_SIGN_IN_PATH = /^(.*?\/jellyfin)(?:\/u\/[^/]+|\/p\/[a-z0-9]{10,32}|\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/eyJ[^/]*)?\/?$/i
function aioConfigAddress(serverUrl) {
  try {
    const url = new URL(serverUrl)
    const m = AIO_SIGN_IN_PATH.exec(url.pathname)
    return m ? `${url.origin}${m[1]}` : null
  } catch {
    return null
  }
}

/**
 * Which address to keep for someone who just signed in at `usedUrl` while
 * `storedUrl` is what they were added with. A household address is never
 * swapped for a personal one (it would die with the next new code) and a
 * personal one is never swapped for a household one; any other difference
 * (scheme, spelling) still follows what was just used.
 */
function addressToKeep(storedUrl, usedUrl) {
  if (!storedUrl) return usedUrl
  if (!!personalAddressCode(storedUrl) !== !!personalAddressCode(usedUrl)) return storedUrl
  return usedUrl
}

/** A device id that stays the same for one person, so a reconnect replaces their old sign-in instead of piling up new ones. */
function deviceIdFor(...parts) {
  return 'slicksync-' + crypto.createHash('sha256').update(parts.map((p) => String(p || '').toLowerCase()).join('|')).digest('hex').slice(0, 24)
}

/**
 * The device a name-and-password sign-in presents: one per server address and
 * user name, on every kind of install. A server retires a user's previous
 * token for a device the moment that device signs in again, so everyone who
 * holds that token has to be handed the new one (jellyfinConnect.rememberSignIn)
 * - and keeping the device the same is what leaves every token stored before
 * an update working.
 */
function signInDeviceId(serverUrl, username) {
  return deviceIdFor(serverUrl, username)
}

// deviceName is what the server's device list calls this sign-in - SlickSync
// unless a caller signs something else in (the sign-in made for Nuvio).
function authorizationHeader({ token, deviceId, deviceName } = {}) {
  const device = String(deviceName || CLIENT_NAME).replace(/"/g, '')
  let value = `MediaBrowser Client="${CLIENT_NAME}", Device="${device}", DeviceId="${deviceId || deviceIdFor('anonymous')}", Version="${appVersion}"`
  if (token) value += `, Token="${token}"`
  return value
}

/**
 * One request to a server. Throws an Error carrying `.status` on an HTTP
 * failure, so callers can tell a rejected sign-in from a server that is down.
 * `landed`, when given, is told the address that answered, redirects followed.
 */
async function jfRequest(baseUrl, path, { method = 'GET', token, deviceId, deviceName, body, timeoutMs = REQUEST_TIMEOUT_MS, checkAddress = restrictsPrivateAddresses(), landed } = {}) {
  if (!baseUrl) throw Object.assign(new Error('No server address'), { status: 400 })
  const headers = { Authorization: authorizationHeader({ token, deviceId, deviceName }), Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const init = {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  }
  let res
  try {
    // Where the address has to be a public one, so does every place the
    // server sends the request on to: a public address can answer with a
    // redirect to the network behind this one.
    // A household install still reaches its own LAN, but never link-local
    // (the cloud metadata address): allowPrivate keeps only that refusal.
    res = checkAddress
      ? await require('../utils/safeUrl').safeFetch(`${baseUrl}${path}`, init, { allowPrivate: false })
      : await householdFetch(`${baseUrl}${path}`, init)
  } catch (e) {
    if (ADDRESS_REFUSALS.has(e?.message)) throw refusalError(e, checkAddress)
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    throw Object.assign(new Error(timedOut ? 'The server did not answer in time' : `Could not reach the server: ${e?.cause?.code || e?.message || 'network error'}`), { status: 502, unreachable: true })
  }
  landed?.(res.url)
  const text = await res.text().catch(() => '')
  let data = null
  if (text) {
    try { data = JSON.parse(text) } catch { data = text }
  }
  if (!res.ok) {
    const message = (data && typeof data === 'object' && (data.Message || data.message)) || (typeof data === 'string' && data.length < 200 ? data : '') || `HTTP ${res.status}`
    throw Object.assign(new Error(message), { status: res.status })
  }
  return data
}

/**
 * Which kind of server answers here, before anyone signs in. AIOStreams and
 * AIOMetadata both carry the `aiostreams` extension block (AIOMetadata offers
 * it so the AIOStreams apps work against it). AIOMetadata names itself; when
 * a setup is named after its owner instead - AIOStreams already does that,
 * AIOMetadata may follow - where its settings page lives still tells them
 * apart: AIOStreams' is part of its Stremio addon (`…/stremio/…/configure`),
 * AIOMetadata's sits at the root (`…/configure`). Still a guess; signing in
 * settles it (signedInKind).
 */
function serverKindOf(info) {
  if (!info || typeof info !== 'object') return 'jellyfin'
  if (String(info.ServerName || '').toLowerCase() === 'aiometadata') return 'aiometadata'
  const ext = info.aiostreams
  if (!ext || typeof ext !== 'object') return 'jellyfin'
  const configure = String(ext.configureUrl || '')
  if (configure && !/\/stremio\//i.test(configure) && /\/configure\/?$/i.test(configure)) return 'aiometadata'
  return 'aiostreams'
}

/**
 * Which software answers, once signed in. AIOStreams and AIOMetadata each put
 * their own name in /System/Info's PackageName, which - unlike ServerName -
 * no configuration renames, and any signed-in user may read it there. A real
 * Jellyfin (12.x) answers it with no PackageName, and an older one may refuse
 * the page to someone who isn't an administrator; null means "go by the
 * public answer".
 */
async function signedInKind(baseUrl, token, { deviceId } = {}) {
  try {
    const info = await jfRequest(baseUrl, '/System/Info', { token, deviceId })
    const pkg = String(info?.PackageName || '').toLowerCase()
    return pkg === 'aiostreams' || pkg === 'aiometadata' ? pkg : null
  } catch {
    return null
  }
}

const KIND_LABELS = { jellyfin: 'Jellyfin', aiostreams: 'AIOStreams', aiometadata: 'AIOMetadata' }
function serverKindLabel(kind) {
  return KIND_LABELS[kind] || 'Jellyfin'
}

/**
 * Reach the address and describe the server: its id, name and kind, who can
 * sign in from its public user list, and whether Quick Connect is on. An
 * address typed without a scheme is tried over https first, then http, since
 * a server on the LAN often has no certificate.
 */
/**
 * The server address a probe of `asked` ended up at. Someone types
 * http://jellyfin.example.com and the server sends them on to https (or to the
 * path it lives under): reading follows that, but a sign-in is posted, and a
 * redirected post arrives as a get with nothing in it - "Wrong user name or
 * password". So the address that answered is the one used from there on.
 * Never from https down to http: the password would travel in the open.
 */
const PROBE_PATH = '/System/Info/Public'
function landedAddress(asked, landed) {
  let url
  try { url = new URL(String(landed || '')) } catch { return asked }
  if (!url.pathname.toLowerCase().endsWith(PROBE_PATH.toLowerCase())) return asked
  const at = normalizeServerUrl(`${url.origin}${url.pathname.slice(0, -PROBE_PATH.length)}`)
  if (!at || (asked.startsWith('https://') && !at.startsWith('https://'))) return asked
  return at
}

async function probeServer(rawUrl) {
  const normalized = normalizeServerUrl(rawUrl)
  if (!normalized) throw Object.assign(new Error('That is not a server address'), { status: 400 })
  const candidates = [normalized]
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(String(rawUrl).trim()) && normalized.startsWith('https://')) {
    candidates.push(`http://${normalized.slice('https://'.length)}`)
  }
  let info = null
  let baseUrl = null
  let askedUrl = null
  let lastError = null
  for (const candidate of candidates) {
    try {
      let landed = null
      info = await jfRequest(candidate, PROBE_PATH, { landed: (url) => { landed = url } })
      if (info && typeof info === 'object' && (info.Id || info.ProductName)) { askedUrl = candidate; baseUrl = landedAddress(candidate, landed); break }
      lastError = Object.assign(new Error('That address answers, but not as a Jellyfin server'), { status: 400 })
    } catch (e) {
      lastError = e
      // A server that answered with an error is the right address; only a
      // failure to connect is worth another scheme.
      if (!e.unreachable) break
    }
  }
  if (!baseUrl) {
    if (lastError?.status === 404) throw Object.assign(new Error('That address answers, but not as a Jellyfin server'), { status: 400 })
    throw lastError || new Error('Could not reach the server')
  }

  const kind = serverKindOf(info)
  let users = []
  try {
    const list = await jfRequest(baseUrl, '/Users/Public')
    if (Array.isArray(list)) {
      users = list.map((u) => ({ id: u.Id, name: u.Name, hasPassword: u.HasPassword !== false })).filter((u) => u.id && u.name)
    }
  } catch { /* a server may hide its users */ }
  let quickConnect = false
  try { quickConnect = (await jfRequest(baseUrl, '/QuickConnect/Enabled')) === true } catch {}

  return {
    serverUrl: baseUrl,
    // What was typed, when the server sent it on somewhere else.
    ...(askedUrl !== baseUrl ? { askedUrl } : {}),
    serverId: info.Id || null,
    serverName: info.ServerName || serverKindLabel(kind),
    version: info.Version || null,
    kind,
    kindLabel: serverKindLabel(kind),
    users,
    quickConnect,
    // AIOStreams only: lets a household user sign in with a PIN alone.
    pinSignIn: kind !== 'jellyfin' && info.aiostreams?.pinSignIn === true,
  }
}

function signInResult(baseUrl, data) {
  const token = data?.AccessToken
  const user = data?.User
  if (!token || !user?.Id) throw Object.assign(new Error('The server accepted the sign-in but sent no session'), { status: 502 })
  return {
    serverUrl: baseUrl,
    serverId: user.ServerId || data?.ServerId || null,
    token,
    userId: String(user.Id).replace(/-/g, '').toLowerCase(),
    userName: user.Name || '',
    isAdmin: user.Policy?.IsAdministrator === true,
  }
}

/** Sign in with a name and password. AIOStreams takes a PIN after the password as `password/1234`. */
async function authenticateByName(baseUrl, username, password, { deviceId } = {}) {
  try {
    const data = await jfRequest(baseUrl, '/Users/AuthenticateByName', {
      method: 'POST',
      deviceId: deviceId || deviceIdFor(baseUrl, username),
      body: { Username: String(username || ''), Pw: String(password || '') },
    })
    return signInResult(baseUrl, data)
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      const pinNeeded = /pin required/i.test(e.message || '')
      throw Object.assign(new Error(pinNeeded ? 'This user has a PIN. Add it after the password, like password/1234.' : 'Wrong user name or password'), { status: 401, pinNeeded })
    }
    throw e
  }
}

/** Start Quick Connect: the code to approve on another signed-in device, and the secret to finish with. */
async function quickConnectInitiate(baseUrl, { deviceId, deviceName } = {}) {
  const device = deviceId || deviceIdFor(baseUrl, 'quickconnect', crypto.randomBytes(6).toString('hex'))
  let data
  try {
    data = await jfRequest(baseUrl, '/QuickConnect/Initiate', { method: 'POST', deviceId: device, deviceName })
  } catch (e) {
    if (e.status === 401 || e.status === 403 || e.status === 404) {
      throw Object.assign(new Error('Quick Connect is turned off on this server'), { status: 400 })
    }
    throw e
  }
  if (!data?.Code || !data?.Secret) throw Object.assign(new Error('The server did not start Quick Connect'), { status: 502 })
  return { code: String(data.Code), secret: String(data.Secret), deviceId: device }
}

/** Whether the code has been approved yet. */
async function quickConnectStatus(baseUrl, secret, { deviceId } = {}) {
  const data = await jfRequest(baseUrl, `/QuickConnect/Connect?Secret=${encodeURIComponent(secret)}`, { deviceId })
  return { authenticated: data?.Authenticated === true }
}

/** Trade an approved code for a sign-in. */
async function quickConnectAuthenticate(baseUrl, secret, { deviceId, deviceName } = {}) {
  try {
    const data = await jfRequest(baseUrl, '/Users/AuthenticateWithQuickConnect', {
      method: 'POST',
      deviceId,
      deviceName,
      body: { Secret: String(secret || '') },
    })
    return signInResult(baseUrl, data)
  } catch (e) {
    if (e.status === 401 || e.status === 403 || e.status === 400) {
      throw Object.assign(new Error('That code has not been approved yet'), { status: 401 })
    }
    throw e
  }
}

/** Whether a stored sign-in still works, and who it belongs to. */
async function currentUser(baseUrl, token, { deviceId, timeoutMs, checkAddress } = {}) {
  const me = await jfRequest(baseUrl, '/Users/Me', { token, deviceId, timeoutMs, checkAddress })
  if (!me?.Id) throw Object.assign(new Error('Signed out'), { status: 401 })
  return { userId: String(me.Id).replace(/-/g, '').toLowerCase(), userName: me.Name || '' }
}

/**
 * Which of `others` ([{ url, token }], the same user's sign-ins at other
 * addresses) live on the server at `url`. A random note is saved in the user's
 * own settings there and looked for through each of the others: only the same
 * server has it. Every sign-in goes to its own address and nowhere else, and
 * Jellyfin shows a person's settings to nobody but them (and an admin).
 */
async function sameServerAs({ url, token, userId }, others, { timeoutMs = 5000 } = {}) {
  const path = `/DisplayPreferences/slicksync?userId=${encodeURIComponent(userId)}&client=slicksync`
  const note = crypto.randomBytes(24).toString('hex')
  const save = (CustomPrefs) => jfRequest(url, path, { method: 'POST', token, timeoutMs, body: { Id: 'slicksync', Client: 'slicksync', CustomPrefs } })
  try { await save({ slicksyncNote: note }) } catch { return others.map(() => false) }
  const found = await Promise.all(others.map(async (o) => {
    try { return (await jfRequest(o.url, path, { token: o.token, timeoutMs }))?.CustomPrefs?.slicksyncNote === note } catch { return false }
  }))
  await save({}).catch(() => {})
  return found
}

/**
 * Everyone a signed-in user can see on their server. On AIOStreams and
 * AIOMetadata that is the configuration's household: its main user (marked
 * administrator) and each user added under it. A user whose sign-in needs a
 * PIN is the one that cannot sign in automatically (EnableAutoLogin false).
 */
async function listServerUsers(baseUrl, token, { deviceId } = {}) {
  const list = await jfRequest(baseUrl, '/Users', { token, deviceId })
  if (!Array.isArray(list)) return []
  return list.filter((u) => u?.Id && u?.Name).map((u) => ({
    id: String(u.Id).replace(/-/g, '').toLowerCase(),
    name: String(u.Name),
    isMain: u.Policy?.IsAdministrator === true,
    needsPin: u.Configuration?.EnableAutoLogin === false || u.EnableAutoLogin === false,
  }))
}

/** Sign a stored session out of the server, when a person is removed. Best-effort. */
async function signOut(baseUrl, token, { deviceId } = {}) {
  try { await jfRequest(baseUrl, '/Sessions/Logout', { method: 'POST', token, deviceId, timeoutMs: 5000 }) } catch {}
}

/**
 * The address shown for a server - host, plus the path for AIOStreams and
 * AIOMetadata, where it names the configuration. Never the full address of an
 * AIOStreams picker that carries an encrypted password in its path.
 */
function displayServer(serverUrl) {
  try {
    const url = new URL(serverUrl)
    // A personal sign-in address is its code; the code stays out of sight.
    const parts = url.pathname.split('/').filter(Boolean).filter((p, i, all) => !(i === 2 && all[1]?.toLowerCase() === 'p' && personalAddressCode(serverUrl)))
    const safe = parts.filter((p) => p.length <= 40).slice(0, 3)
    return `${url.host}${safe.length ? '/' + safe.join('/') : ''}`
  } catch {
    return String(serverUrl || '')
  }
}

/**
 * The identity a server login is stored under: SlickSync keys people by an
 * email, and a server user has none, so one is made from the user's id on
 * the server - unique, and the same every time they reconnect.
 *
 * A server answering on another port or under another path is another server,
 * so those are part of the identity - but only when they are not the default,
 * which keeps the identity of every server at a plain address as it always
 * was. A path is kept as a short hash: it can name a configuration. Every
 * sign-in address of one AIOStreams configuration counts as its plain one
 * (aioConfigAddress), so a person is the same whichever they used.
 */
function identityEmail(serverUrl, userId) {
  return exactIdentityEmail(aioConfigAddress(serverUrl) || serverUrl, userId)
}

/**
 * The identity of exactly the address given. Before AIOStreams' addresses
 * counted as one, an account made at a picker or alias address was keyed by
 * this; public sign-in still finds those (routes/publicAuth.js).
 */
function exactIdentityEmail(serverUrl, userId) {
  let host = 'jellyfin'
  let extra = ''
  try {
    const url = new URL(serverUrl)
    host = url.hostname.toLowerCase()
    if (url.port) extra += `:${url.port}`
    const path = url.pathname.replace(/\/+$/, '')
    if (path) extra += `~${require('crypto').createHash('sha256').update(path).digest('hex').slice(0, 10)}`
  } catch {}
  return `${String(userId || '').toLowerCase()}@${host}${extra}`
}

/** The identity as it was stored before port and path counted (host only). */
function legacyIdentityEmail(serverUrl, userId) {
  let host = 'jellyfin'
  try { host = new URL(serverUrl).hostname.toLowerCase() } catch {}
  return `${String(userId || '').toLowerCase()}@${host}`
}

module.exports = {
  CLIENT_NAME,
  normalizeServerUrl,
  personalAddressCode,
  addressToKeep,
  deviceIdFor,
  signInDeviceId,
  authorizationHeader,
  jfRequest,
  serverKindOf,
  signedInKind,
  serverKindLabel,
  probeServer,
  authenticateByName,
  quickConnectInitiate,
  quickConnectStatus,
  quickConnectAuthenticate,
  currentUser,
  sameServerAs,
  listServerUsers,
  signOut,
  displayServer,
  identityEmail,
  exactIdentityEmail,
  aioConfigAddress,
  legacyIdentityEmail,
  restrictsPrivateAddresses,
  guardedFetch,
}
