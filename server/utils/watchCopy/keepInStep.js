// Keep in step: a person's sign-ins and profiles kept in step with each
// other, a few minutes at a time. Off by default, per person.
//
// Each sign-in or profile is set to "both" (sends and receives), "receive"
// (only receives - a Kids profile that shouldn't push into a parent's
// history) or "off" (left out). Every pass reads all of them once, merges
// what the senders have (each title at its furthest: finished episodes
// together, the newest resume point), and brings every receiver up to that
// with the same writes as Copy watch history - so it never moves anything
// backwards, and a title further along on the receiver stays as it is.
//
// Only what happened since it was switched on moves ("from now on"): a pass
// looks at titles touched since the later of the switch-on time and the last
// pass (with a margin for clocks). Copying everything that came before is
// what the one-time copy is for.
//
// A place can also be someone else's sign-in, "<their id>|<side>": that is how
// the "Keep my apps in step" page (inStep.js) ties one person's Stremio, Nuvio
// and Jellyfin together when each is its own person here.
//
// "Next episode in Continue Watching" (nextUp, off by default): on Jellyfin,
// AIOStreams and AIOMetadata the episode after one moved there as finished is
// started one second in, so the show stays in Continue Watching as it does on
// Stremio (adapters.js startNext).

const { plan, epKey } = require('./plan')
const { ADAPTERS } = require('./adapters')
const locks = require('./locks')

const PASS_MS = 4 * 60 * 1000
const MARGIN_MS = 15 * 60 * 1000
const MOVES_KEPT = 30
const MODES = new Set(['both', 'receive', 'off'])

function parse(json, fallback) {
  try { return JSON.parse(json) } catch { return fallback }
}

/** Every sign-in and profile the person has, as Keep in step lists them. */
function placesOf(sides) {
  const out = []
  for (const s of sides) {
    // Someone who is the second profile of a Nuvio account is that one, not the first.
    const mine = s.profiles?.find((p) => p.own) || s.profiles?.[0]
    if (s.profiles?.length) for (const p of s.profiles) out.push({ side: p.side, provider: s.provider, kind: s.kind, name: s.name, profile: p.name, first: p === mine })
    else out.push({ side: s.side, provider: s.provider, kind: s.kind, name: s.name, profile: null, first: true })
  }
  return out
}

// Out of the box: each sign-in's own profile sends and receives; a second
// profile (often someone else's) is left out until it's chosen.
const defaultMode = (place) => (place.first ? 'both' : 'off')

const APP_NAME = { stremio: 'Stremio', nuvio: 'Nuvio', jellyfin: 'Jellyfin', aiostreams: 'AIOStreams', aiometadata: 'AIOMetadata' }

// The places that are someone else's sign-in, from SlickSync alone (no
// network). One whose person or sign-in is gone is left out.
async function linkedPlaces(prisma, accountId, members) {
  const linked = members.filter((m) => String(m.side).includes('|') && m.mode !== 'off')
  if (!linked.length) return []
  const { parseSide } = require('./index')
  const parsed = linked.map((m) => ({ ...m, ...parseSide(m.side) }))
  const ids = [...new Set(parsed.map((m) => m.personId))]
  const [people, creds] = await Promise.all([
    prisma.user.findMany({ where: { accountId, id: { in: ids } } }),
    prisma.userProviderCredential.findMany({ where: { userId: { in: ids } } }).catch(() => []),
  ])
  const out = []
  for (const m of parsed) {
    const person = people.find((u) => u.id === m.personId)
    if (!person) continue
    const own = (person.providerType || 'stremio') === m.provider
    const signIn = own ? person : creds.find((c) => c.userId === person.id && c.providerType === m.provider)
    if (!signIn) continue
    const kind = m.provider === 'jellyfin' ? (signIn.jellyfinServerKind || 'jellyfin') : m.provider
    // Their own place goes by their name here, a profile of theirs by its own.
    const isThem = !m.profile || (m.provider === 'nuvio' && Number(m.profile) === (own ? Number(person.nuvioProfileId) || 1 : 1))
    out.push({ side: m.side, provider: m.provider, kind, name: APP_NAME[kind], profile: (isThem && person.username) || m.label || m.profile, first: false, linked: true, mode: m.mode })
  }
  return out
}

async function describe(prisma, deps, accountId, userId) {
  const watchCopy = require('./index')
  const sides = await watchCopy.sides(prisma, deps, accountId, userId)
  const row = await prisma.watchSyncSetting.findUnique({ where: { userId } }).catch(() => null)
  const members = parse(row?.members, [])
  const saved = new Map(members.map((m) => [m.side, m.mode]))
  const places = [
    ...placesOf(sides).map((p) => ({ ...p, mode: saved.get(p.side) || defaultMode(p) })),
    ...await linkedPlaces(prisma, accountId, members),
  ]
  const moves = await prisma.watchSyncMove.findMany({ where: { userId }, orderBy: { at: 'desc' }, take: MOVES_KEPT }).catch(() => [])
  return {
    enabled: row?.enabled === true,
    nextUp: row?.nextUp === true,
    since: row?.enabledAt || null,
    lastPass: row?.lastPassAt || null,
    lastError: row?.lastError || null,
    places,
    moves: moves.map((m) => ({ at: m.at, title: m.title, what: m.what, from: m.fromLabel, to: parse(m.toLabels, []) })),
  }
}

async function save(prisma, deps, accountId, userId, body = {}) {
  const now = new Date(body.now || Date.now())
  const current = await prisma.watchSyncSetting.findUnique({ where: { userId } }).catch(() => null)
  const before = parse(current?.members, [])
  const labels = new Map(before.filter((m) => m.label).map((m) => [m.side, m.label]))
  const members = Array.isArray(body.members)
    ? body.members.filter((m) => m && typeof m.side === 'string' && MODES.has(m.mode)).map((m) => {
      const label = m.label || labels.get(m.side)
      return { side: m.side, mode: m.mode, ...(label ? { label: String(label) } : {}) }
    })
    : before
  // Left out on "Keep my apps in step", and not shown here: kept as that.
  if (members !== before) members.push(...before.filter((m) => m.mode === 'off' && m.side.includes('|') && !members.some((x) => x.side === m.side)))
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : current?.enabled === true
  const turningOn = enabled && !current?.enabled
  const data = {
    accountId,
    enabled,
    nextUp: typeof body.nextUp === 'boolean' ? body.nextUp : current?.nextUp === true,
    members: JSON.stringify(members),
    // "From now on": switching on (again) starts the clock.
    ...(turningOn ? { enabledAt: now, lastPassAt: null, lastError: null } : {}),
  }
  await prisma.watchSyncSetting.upsert({ where: { userId }, create: { userId, ...data, enabledAt: enabled ? now : null }, update: data })
  return describe(prisma, deps, accountId, userId)
}

const epCount = (t) => t?.episodes?.size || 0

/** Senders merged: every title at its furthest, remembering who had it. */
function merge(reads) {
  const out = new Map()
  for (const { label, state } of reads) {
    for (const [key, t] of state) {
      if (!t.id) continue
      let m = out.get(key)
      if (!m) {
        m = { ...t, episodes: new Map(t.episodes), resume: t.resume ? { ...t.resume } : null, from: label }
        out.set(key, m)
        continue
      }
      if (t.watchedAt != null && (m.watchedAt == null || (t.watchedAt || 0) > (m.watchedAt || 0))) m.watchedAt = t.watchedAt
      for (const [k, at] of t.episodes) if (!m.episodes.has(k) || (at || 0) > (m.episodes.get(k) || 0)) m.episodes.set(k, at)
      if (t.resume && (!m.resume || (t.resume.at || 0) > (m.resume.at || 0))) m.resume = { ...t.resume }
      if ((t.lastActivity || 0) > (m.lastActivity || 0)) { m.lastActivity = t.lastActivity; m.from = label }
      m.name = m.name || t.name
      m.poster = m.poster || t.poster
      m.inLibrary = m.inLibrary || t.inLibrary
      if (epCount(t) > epCount(m) && t.type === 'series') m.type = 'series'
    }
  }
  return out
}

// Up to 1.116.0 a title finished elsewhere kept its resume point here, and so
// stayed in Continue Watching. Those are put right: one this place received,
// stopped in something that is finished and was not opened again since.
function leftBehind(target, label, merged, moves) {
  const out = []
  for (const [key, t] of target.read.state) {
    const src = merged.get(key)
    if (!t.resume || !src) continue
    const ended = (t.stops || [t.resume]).filter((r) => {
      const ep = t.type === 'series' ? epKey(r.season, r.episode) : null
      const here = ep ? t.episodes.get(ep) : t.watchedAt
      const there = ep ? src.episodes.get(ep) : src.watchedAt
      return here != null && there != null && Math.min(here, there) >= (r.at || 0)
    })
    if (!ended.length) continue
    const name = src.name || src.id
    const got = moves.filter((m) => m.title === name && m.to.includes(label)).map((m) => new Date(m.at).getTime())
    // Stremio says when an item was last saved: only one nobody saved since.
    const savedAt = target.kind === 'stremio' ? Date.parse(target.read.raw.get(key)?._mtime) : null
    if (savedAt == null ? got.length : got.includes(savedAt)) out.push({ key, id: t.id, type: t.type, name, changes: { endResume: ended }, quiet: true })
  }
  return out
}

const placeLabel = (p) => `${p.name}${p.profile && p.profile !== p.name ? ` · ${p.profile}` : ''}`

// One person, one pass. Returns what moved. Anything that kept a place from
// being read or written goes in report.problems: the pass then doesn't count
// as done, so the next one looks back to the last complete pass and nothing
// watched during an outage is skipped.
async function runPerson(prisma, deps, setting, now = Date.now(), report = {}) {
  const problems = report.problems = []
  const { accountId, userId } = setting
  const info = await describe(prisma, deps, accountId, userId)
  const active = info.places.filter((p) => p.mode !== 'off')
  const senders = active.filter((p) => p.mode === 'both')
  if (!senders.length || active.length < 2) return []
  const watchCopy = require('./index')
  const reads = new Map()
  for (const p of active) {
    try {
      reads.set(p.side, { place: p, ...(await watchCopy.readSide(prisma, deps, accountId, userId, p.side)) })
    } catch (e) {
      console.warn(`[keepInStep] ${userId} could not read ${p.side}:`, e?.message)
      problems.push(e?.status === 409 ? e.message : `Couldn’t read ${placeLabel(p)} - trying again shortly`)
    }
  }
  const since = Math.max(new Date(setting.enabledAt || now).getTime(), setting.lastPassAt ? new Date(setting.lastPassAt).getTime() - MARGIN_MS : 0)
  // "Next episode in Continue Watching", for the Jellyfin-type places.
  const upNext = setting.nextUp === true && active.some((p) => p.provider === 'jellyfin')
    ? { upNext: true, timeZone: await require('../dateUtils').resolveAccountTimezone(prisma, accountId).catch(() => undefined) }
    : null
  const moved = new Map() // title key -> { title, what, from, to: Set }
  for (const p of active) {
    const target = reads.get(p.side)
    if (!target) continue
    const from = [...reads.values()].filter((r) => r.place.mode === 'both' && r.place.side !== p.side)
    if (!from.length) continue
    const merged = merge(from.map((r) => ({ label: placeLabel(r.place), state: r.read.state })))
    const result = plan(merged, target.read.state, { watched: true, resume: true, sinceMs: since })
    const items = result.items.filter((i) => i.outcome === 'copy')
    const copied = new Set(items.map((i) => i.key))
    items.push(...leftBehind(target, placeLabel(p), merged, info.moves).filter((i) => !copied.has(i.key)))
    if (!items.length) continue
    // A copy into this sign-in is running: this place waits for the next pass.
    const lockKey = locks.keyOf(accountId, watchCopy.parseSide(p.side, userId).personId, target.kind)
    if (!locks.take(lockKey, 'keepInStep')) { problems.push(`${placeLabel(p)} is busy with a copy - trying again shortly`); continue }
    try {
      const w = await ADAPTERS[target.kind].write(target.provider, target.read, items, { ...deps, now, ...upNext })
      require('../ownWrites').note(target.signInId, w.own)
      const failed = new Set((w.failed || []).map((f) => f.key))
      for (const i of items) {
        if (i.quiet || failed.has(i.key)) continue
        const m = moved.get(i.key) || { title: i.name || i.id, what: i.from.text, from: merged.get(i.key)?.from || '', to: new Set() }
        m.to.add(placeLabel(p))
        moved.set(i.key, m)
      }
    } catch (e) {
      console.warn(`[keepInStep] ${userId} could not write ${p.side}:`, e?.message)
      problems.push(`Couldn’t update ${placeLabel(p)} - trying again shortly`)
    } finally {
      locks.release(lockKey)
    }
  }
  if (moved.size) {
    await prisma.watchSyncMove.createMany({
      data: [...moved.values()].map((m) => ({ accountId, userId, at: new Date(now), title: m.title, what: m.what, fromLabel: m.from, toLabels: JSON.stringify([...m.to]) })),
    })
    const old = await prisma.watchSyncMove.findMany({ where: { userId }, orderBy: { at: 'desc' }, skip: MOVES_KEPT, select: { id: true } })
    if (old.length) await prisma.watchSyncMove.deleteMany({ where: { id: { in: old.map((o) => o.id) } } })
  }
  return [...moved.values()]
}

/**
 * Two people became one: what they were kept in step with comes along.
 * `mapSide` names the leaving person's sign-in as the one who stays knows it
 * (a profile merged back into its account: "jellyfin" -> "jellyfin:Sam").
 */
async function rehome(tx, accountId, fromId, toId, mapSide = (s) => s) {
  if (!tx.watchSyncSetting) return
  const settings = await tx.watchSyncSetting.findMany({ where: { accountId } })
  // A place as `holder` writes it: their own without a prefix.
  const moved = (members, owner, holder) => {
    const out = []
    for (const m of members) {
      const bar = m.side.indexOf('|')
      let person = bar < 0 ? owner : m.side.slice(0, bar)
      let side = m.side.slice(bar + 1)
      if (person === fromId) { person = toId; side = mapSide(side) }
      const key = person === holder ? side : `${person}|${side}`
      const there = out.find((o) => o.side === key)
      if (!there) out.push({ ...m, side: key })
      else if (there.mode === 'off') there.mode = m.mode
    }
    return out
  }
  const leaving = settings.find((s) => s.userId === fromId)
  const staying = settings.find((s) => s.userId === toId)
  for (const s of settings) {
    if (s === leaving) continue
    const before = parse(s.members, [])
    const brought = s === staying && leaving?.enabled ? parse(leaving.members, []) : []
    const after = s === staying && !s.enabled && leaving?.enabled
      ? moved(brought, fromId, toId)
      : [...moved(before, s.userId, s.userId)]
    if (s === staying && s.enabled) for (const m of moved(brought, fromId, toId)) {
      const there = after.find((o) => o.side === m.side)
      if (!there) after.push(m); else if (there.mode === 'off') there.mode = m.mode
    }
    const on = s === staying && !s.enabled && leaving?.enabled ? { enabled: true, enabledAt: leaving.enabledAt, lastPassAt: leaving.lastPassAt, nextUp: leaving.nextUp === true } : {}
    const members = JSON.stringify(after)
    if (members !== s.members || on.enabled) await tx.watchSyncSetting.update({ where: { userId: s.userId }, data: { members, ...on } })
  }
  await tx.watchSyncMove.updateMany({ where: { userId: fromId }, data: { userId: toId } })
  if (!leaving) return
  if (!staying && leaving.enabled) {
    await tx.watchSyncSetting.update({ where: { userId: fromId }, data: { userId: toId, members: JSON.stringify(moved(parse(leaving.members, []), fromId, toId)) } })
  } else {
    await tx.watchSyncSetting.deleteMany({ where: { userId: fromId } })
  }
}

let running = false
async function runAll(prisma, makeDeps, now = Date.now()) {
  if (running) return
  running = true
  try {
    const settings = await prisma.watchSyncSetting.findMany({ where: { enabled: true } }).catch(() => [])
    for (const s of settings) {
      let lastError = null
      const report = {}
      try {
        await runPerson(prisma, makeDeps(s.accountId), s, now, report)
        if (report.problems?.length) lastError = [...new Set(report.problems)].join(' · ')
      } catch (e) {
        // The person is gone: their setting goes too, instead of failing
        // every few minutes forever.
        if (e?.status === 404) {
          await prisma.watchSyncSetting.deleteMany({ where: { userId: s.userId } }).catch(() => {})
          continue
        }
        lastError = e?.message || 'Something went wrong'
        console.warn(`[keepInStep] ${s.userId}:`, lastError)
      }
      // Only a pass with nothing left out moves the clock forward.
      const data = lastError ? { lastError } : { lastPassAt: new Date(now), lastError: null }
      await prisma.watchSyncSetting.update({ where: { userId: s.userId }, data }).catch(() => {})
    }
  } finally {
    running = false
  }
}

function scheduleKeepInStep(prisma, { decrypt, encrypt }) {
  const { makeCreateProvider } = require('../../providers')
  const create = makeCreateProvider({ prisma, encrypt })
  const makeDeps = (accountId) => {
    const req = { appAccountId: accountId || 'default' }
    return {
      decrypt: (text, opts) => decrypt(text, opts || req),
      createProvider: (row) => create(row, { decrypt: (t) => decrypt(t, { appAccountId: row.accountId || req.appAccountId }), req }),
    }
  }
  tick = () => runAll(prisma, makeDeps).catch((e) => console.warn('[keepInStep] pass failed:', e?.message))
  setTimeout(tick, 60 * 1000)
  return setInterval(tick, PASS_MS)
}

// The scheduled pass, also run once straight after someone presses Start.
let tick = null
const passNow = () => { if (tick) setImmediate(tick) }

module.exports = { describe, save, runPerson, runAll, merge, placesOf, rehome, passNow, scheduleKeepInStep, APP_NAME, PASS_MS }
