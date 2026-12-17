// Watching AIOMetadata configurations for outside changes, and the pieces its
// version history needs (utils/aioConfigHistory.js does the keeping and the
// putting back, for AIOStreams and AIOMetadata alike).
//
// Someone added through AIOMetadata's Jellyfin sign-in with the configuration's
// password has that password kept (encrypted - aiometadataHousehold.rememberAccess).
// With it SlickSync reads the configuration every 30 minutes, like AIOStreams'
// (aiostreamsConfig.scheduleConfigGuard calls checkConfigs below). A version it
// hasn't seen is kept for the history; when it changed outside SlickSync the
// household hears, in the bell and by push, what changed.
//
// Reads and writes go through the same two calls the household card uses
// (aiometadataHousehold.readConfig / writeConfig: POST /api/config/load/<id>,
// PUT /api/config/update/<id>). Every SlickSync write marks itself
// (noteOwnWrite), so the next look takes the change as SlickSync's own rather
// than reporting it - AIOMetadata hashes PINs and may fill in defaults on save,
// so a configuration can't be compared with what was sent.

const crypto = require('crypto')
const { configOf, readConfig } = require('./aiometadataHousehold')

const CHECK_INTERVAL_MS = 30 * 60 * 1000

// Values that change without anyone touching the configuration.
const VOLATILE_KEYS = new Set(['password', 'updatedAt', 'lastUpdated'])
// How other apps sign in to the configuration (AIOMetadata's own config type,
// configure/src/contexts/config.ts): the password a Jellyfin app signs in with,
// and the secret in the link a Plex, Jellyfin or Emby server posts plays to.
// Today's values stay after a put back, when asked.
const SIGNIN_KEYS = ['jellyfinAppPassword', 'mediaServerWebhookKey']

const sha = (text, n) => crypto.createHash('sha256').update(text).digest('hex').slice(0, n)

function stableJson(value, top = false) {
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => !(top && VOLATILE_KEYS.has(k))).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

// A PIN is kept as a hash that AIOMetadata may recompute; whether one is set
// is all that matters here.
function forHash(config) {
  const out = { ...(config || {}) }
  if (Array.isArray(out.jellyfinUsers)) {
    out.jellyfinUsers = out.jellyfinUsers.map((u) => {
      if (!u || typeof u !== 'object') return u
      const { pin, ...rest } = u
      return pin ? { ...rest, hasPin: true } : rest
    })
  }
  return out
}

const hashOf = (config) => sha(stableJson(forHash(config), true), 16)

const catalogsOf = (config) => (Array.isArray(config?.catalogs) ? config.catalogs : []).filter((c) => c && typeof c === 'object')

/** What a person would recognise in a configuration, and a hash of all of it. */
function summarize(config) {
  const catalogs = catalogsOf(config).map((c) => ({
    key: `${c.id ?? ''}|${c.type ?? ''}`,
    name: String(c.name || c.id || 'Catalog'),
    enabled: c.enabled !== false,
  }))
  const users = (Array.isArray(config?.jellyfinUsers) ? config.jellyfinUsers : []).map((u) => String(u?.name || u?.id || '')).filter(Boolean)
  return {
    catalogs,
    users,
    language: config?.language ? String(config.language) : null,
    // Whether the keys changed, never the keys.
    keysHash: sha(stableJson(config?.apiKeys || {}), 12),
    order: catalogs.map((c) => c.key),
    hash: hashOf(config),
  }
}

function isSameVersion(storedHash, config) {
  return !!storedHash && storedHash === hashOf(config)
}

function languageName(code) {
  const base = String(code || '').split(/[-_]/)[0]
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(base) || String(code)
  } catch {
    return String(code)
  }
}

/**
 * The changes between two looks. Each is { did, passive }: "removed Trending
 * Movies" for the history and the bell, "Trending Movies removed" for the push.
 */
function describe(before, after) {
  const out = []
  const both = (did, passive) => out.push({ did, passive })
  const was = new Map((before.catalogs || []).map((c) => [c.key, c]))
  const now = new Map((after.catalogs || []).map((c) => [c.key, c]))
  for (const [k, c] of now) if (!was.has(k)) both(`added ${c.name}`, `${c.name} added`)
  for (const [k, c] of was) if (!now.has(k)) both(`removed ${c.name}`, `${c.name} removed`)
  for (const [k, c] of now) {
    const old = was.get(k)
    if (old && old.enabled !== c.enabled) both(`${c.enabled ? 'turned on' : 'turned off'} ${c.name}`, `${c.name} ${c.enabled ? 'turned on' : 'turned off'}`)
  }
  const oldUsers = new Set(before.users || [])
  const newUsers = new Set(after.users || [])
  for (const u of newUsers) if (!oldUsers.has(u)) both(`added ${u} as a household user`, `${u} added as a household user`)
  for (const u of oldUsers) if (!newUsers.has(u)) both(`removed ${u} as a household user`, `${u} removed as a household user`)
  if ((before.language || null) !== (after.language || null) && after.language) {
    const name = languageName(after.language)
    both(`changed the language to ${name}`, `language changed to ${name}`)
  }
  if (before.keysHash && after.keysHash && before.keysHash !== after.keysHash) both('changed the API keys', 'API keys changed')
  // Only catalogs that stayed: one added or removed moves the rest without reordering them.
  const kept = (list, other) => (list || []).filter((k) => other.has(k))
  if (before.order && after.order && kept(before.order, now).join('\n') !== kept(after.order, was).join('\n')) both('changed the catalog order', 'catalog order changed')
  if (!out.length && before.hash !== after.hash) both('changed other settings', 'other settings changed')
  return out
}

const describeChanges = (before, after) => describe(before, after).map((c) => c.did)

function sentence(parts) {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

// ---- SlickSync's own writes ----

const ownWrites = new Map()
const keyOfAccess = (base, uuid) => `${base}|${String(uuid).toLowerCase()}`

/** Called by every SlickSync write to a configuration (aiometadataHousehold.writeConfig). */
function noteOwnWrite(base, uuid) {
  ownWrites.set(keyOfAccess(base, uuid), Date.now())
}

const wroteSince = (base, uuid, since) => (ownWrites.get(keyOfAccess(base, uuid)) || 0) > since

// ---- Putting back ----

const OWN_PAUSE = /\/trax\/paused\//

/**
 * What restoring `old` over `current` would save. Read-only or recomputed
 * values are always today's. By default what is there now stays for the
 * household users and their PINs, other apps' sign-ins, and the API keys - an
 * old version must not bring back a removed PIN or a dead key. A pause
 * SlickSync has put on (aiomPause.js) stays as it is.
 */
function merge(old, current, { keepUsers = true, keepSignins = true, keepApiKeys = true } = {}) {
  const next = JSON.parse(JSON.stringify(old))
  for (const k of VOLATILE_KEYS) {
    if (current[k] === undefined) delete next[k]
    else next[k] = current[k]
  }
  if (keepUsers) {
    // The household users, and the main user's own name and PIN.
    for (const k of ['jellyfinUsers', 'jellyfinUserName', 'jellyfinUserPin']) {
      if (current[k] === undefined) delete next[k]
      else next[k] = current[k]
    }
  } else {
    // An old household with the pauses of today.
    const nowUsers = new Map((Array.isArray(current.jellyfinUsers) ? current.jellyfinUsers : []).filter((u) => u?.id).map((u) => [u.id, u]))
    for (const u of Array.isArray(next.jellyfinUsers) ? next.jellyfinUsers : []) {
      const today = nowUsers.get(u?.id)
      if (today && typeof today.streamUrl === 'string' && OWN_PAUSE.test(today.streamUrl)) u.streamUrl = today.streamUrl
    }
  }
  if (keepSignins) {
    for (const k of SIGNIN_KEYS) {
      if (current[k] === undefined) delete next[k]
      else next[k] = current[k]
    }
  }
  if (keepApiKeys) {
    if (current.apiKeys === undefined) delete next.apiKeys
    else next.apiKeys = current.apiKeys
  }
  if (typeof current.jellyfinStreamUrl === 'string' && OWN_PAUSE.test(current.jellyfinStreamUrl)) next.jellyfinStreamUrl = current.jellyfinStreamUrl
  return next
}

// ---- Looking ----

const configKeyOf = (person) => {
  const where = configOf(person.jellyfinServerUrl)
  return `aiom|${where?.base}|${String(person.aioConfigId || where?.uuid || '').toLowerCase()}`
}

const accessOf = (person, decrypt) => {
  const where = configOf(person.jellyfinServerUrl)
  if (!where) return null
  return { ...where, uuid: person.aioConfigId || where.uuid, password: decrypt(person.aioConfigPassword, { appAccountId: person.accountId || 'default' }) }
}

/**
 * After SlickSync's own write (or a restore): take the configuration as it is
 * now as the baseline, so the next look finds no outside change.
 */
async function rebaseline(prisma, person, config, reason = 'slicksync') {
  const where = configOf(person.jellyfinServerUrl)
  if (where) ownWrites.delete(keyOfAccess(where.base, person.aioConfigId || where.uuid))
  const state = JSON.stringify({ ...summarize(config), checkedAt: new Date().toISOString() })
  await prisma.user.updateMany({
    where: { accountId: person.accountId, aioConfigId: person.aioConfigId, jellyfinServerUrl: person.jellyfinServerUrl },
    data: { aioConfigStateJson: state },
  })
  await require('./aioConfigHistory').remember(prisma, { ...person, jellyfinServerKind: 'aiometadata' }, config, reason)
}

/**
 * Compare a configuration as just read with the last look; tell the household
 * what changed, and remember this look. Also run right before a restore, so an
 * outside change made since the last look is reported rather than folded into
 * the baseline the restore leaves behind.
 */
async function noteOutsideChanges(prisma, person, config, before, notify = require('./aiostreamsConfig').alert) {
  if (!before) {
    const row = await prisma.user.findUnique({ where: { id: person.id }, select: { aioConfigStateJson: true } })
    try { before = JSON.parse(row?.aioConfigStateJson || '{}') || {} } catch { before = {} }
  }
  const accountId = person.accountId || 'default'
  const where = configOf(person.jellyfinServerUrl)
  const uuid = person.aioConfigId || where?.uuid
  const after = { ...summarize(config), checkedAt: new Date().toISOString() }
  const since = before.checkedAt ? Date.parse(before.checkedAt) || 0 : 0
  const ours = !!where && wroteSince(where.base, uuid, since)
  if (where) ownWrites.delete(keyOfAccess(where.base, uuid))
  if (before.hash && before.hash !== after.hash && !ours) {
    const changes = describe(before, after)
    const more = changes.length > 4 ? ` and ${changes.length - 4} more` : ''
    const shown = (key) => changes.slice(0, 4).map((c) => c[key])
    await notify(prisma, accountId, {
      title: `${person.username}'s AIOMetadata configuration was changed outside SlickSync`,
      body: `Someone ${sentence(shown('did'))}${more}.`,
      // The push says it the way the drawing has it.
      push: {
        title: `${person.username}’s AIOMetadata configuration was changed`,
        body: `Outside SlickSync: ${shown('passive').join(', ')}${more}.`,
      },
      // Opens the configuration's history: what changed, and putting it back.
      url: `/users/${person.id}?aioHistory=1`,
      dedupeKey: `aiomconfig:${person.id}:${after.hash}`,
    })
  }
  await prisma.user.update({ where: { id: person.id }, data: { aioConfigStateJson: JSON.stringify(after) } })
  // Every version seen is kept, so an outside change can be put back.
  await require('./aioConfigHistory').remember(prisma, { ...person, jellyfinServerKind: 'aiometadata' }, config, ours ? 'slicksync' : 'seen')
}

/** One look at every watched AIOMetadata configuration. */
async function checkConfigs(prisma, decrypt, notify) {
  const people = await prisma.user.findMany({
    where: { providerType: 'jellyfin', jellyfinServerKind: 'aiometadata', aioConfigPassword: { not: null } },
    select: { id: true, username: true, accountId: true, jellyfinServerUrl: true, aioConfigId: true, aioConfigPassword: true, aioConfigStateJson: true },
    // The same first person stands for a shared configuration every pass.
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const seen = new Set()
  for (const person of people) {
    const key = `${person.accountId || 'default'}|${configKeyOf(person)}`
    if (seen.has(key)) continue
    seen.add(key)
    let before = {}
    try { before = JSON.parse(person.aioConfigStateJson || '{}') || {} } catch { before = {} }
    let config
    let access
    try {
      access = accessOf(person, decrypt)
      if (!access) continue
      config = await readConfig(access)
    } catch (e) {
      console.warn('[AIOMetadataConfig] could not read a configuration:', e?.message)
      continue
    }
    try {
      await noteOutsideChanges(prisma, person, config, before, notify)
    } catch (e) {
      console.warn('[AIOMetadataConfig] could not compare a configuration:', e?.message)
    }
    await mendTagLists(prisma, person, access, config, key)
  }
  return people.length
}

// Household users SlickSync used to add were saved without a tag list, which
// keeps AIOMetadata's People page from opening. Saved back with one, once
// per configuration while SlickSync runs, so an AIOMetadata that drops the list
// again isn't written every look.
const mendedOnce = new Set()
async function mendTagLists(prisma, person, access, config, key) {
  const { withTagLists, writeConfig } = require('./aiometadataHousehold')
  if (mendedOnce.has(key) || !withTagLists(config).mended) return false
  mendedOnce.add(key)
  try {
    await writeConfig(access, config, { prisma, owner: person })
    return true
  } catch (e) {
    console.warn('[AIOMetadataConfig] could not give household users a tag list:', e?.message)
    return false
  }
}

module.exports = {
  CHECK_INTERVAL_MS,
  summarize,
  isSameVersion,
  describe,
  describeChanges,
  merge,
  noteOwnWrite,
  configKeyOf,
  accessOf,
  rebaseline,
  noteOutsideChanges,
  checkConfigs,
  mendTagLists,
}
