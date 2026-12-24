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
//
// Specials (season 0) are not among the episodes a place sends. One that was
// started on a place and finished on another since is finished there as well
// (finishedElsewhere), so it doesn't stay partway where it was started.
//
// A title a place doesn't have is listed with what moved ("Couldn’t find it
// on ..."), except on a real Jellyfin, which only ever holds its own library.
// One a place fails to take is tried again by the next passes for as long as
// they look back that far, as ever, and then listed too: "Couldn’t update
// ...", or "Couldn’t find it on ..." when the last try failed at looking it
// up, with an answer that wasn't an outage, for a title the place doesn't
// hold. A failing title never holds the clock.

const { plan, epKey, furthest, describe: textOf } = require('./plan')
const { ADAPTERS, OUTAGE, specialStops, specialDoneAt } = require('./adapters')
const locks = require('./locks')

const PASS_MS = 4 * 60 * 1000
const MARGIN_MS = 15 * 60 * 1000
const MOVES_KEPT = 30
const MISSED_KEPT = 10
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

// A place as `holder`'s setting names it: their own without a prefix. Another
// Stremio profile of theirs is no place of their own (placesOf): it is named
// in full, the only way it is listed (linkedPlaces).
const sideFor = (holder, person, side) => (person === holder && !String(side).startsWith('stremio:') ? side : `${person}|${side}`)

// A setting's places as stored. A merge used to shorten the holder's other
// Stremio profile to "stremio:2", which nothing listed: read as theirs again.
const membersOf = (row) => parse(row?.members, []).map((m) => (String(m?.side).startsWith('stremio:') ? { ...m, side: sideFor(row.userId, row.userId, m.side) } : m))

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
  // A Stremio profile saved without its name (its person was merged back)
  // goes by the name it has here.
  const unnamed = parsed.some((m) => m.provider === 'stremio' && m.profile && !m.label)
  const profiles = (unnamed && await prisma.stremioProfile?.findMany({ where: { accountId } }).catch(() => [])) || []
  const profileName = (person, slot) => {
    const row = profiles.find((r) => r.stremioAccountId === person.stremioAccountId && r.slot === Number(slot))
    return row ? row.name || `Profile ${row.slot}` : null
  }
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
    out.push({ side: m.side, provider: m.provider, kind, name: APP_NAME[kind], profile: (isThem && person.username) || m.label || (m.provider === 'stremio' && profileName(person, m.profile)) || m.profile, first: false, linked: true, mode: m.mode })
  }
  return out
}

/** The setting's `missed` column: [{ key, ep, title, what, at, to: [{ label, why }] }], newest first. */
function readMissed(json) {
  const list = parse(json, null)
  return Array.isArray(list) ? list.filter((e) => e?.key && Array.isArray(e.to) && e.to.every((t) => t?.label)) : []
}

/** The stored list after a pass: `reached` and `noted` are what each place got and didn't. */
function nextMissed(before, { labels, reached, noted }) {
  const has = new Set(reached.map((r) => `${r.key} ${r.ep} ${r.label}`))
  const list = before
    // Copies all the way down: `before` stays as stored, to tell whether anything changed.
    .map((e) => ({ ...e, to: e.to.filter((t) => labels.has(t.label) && !has.has(`${e.key} ${e.ep} ${t.label}`)).map((t) => ({ ...t })) }))
    .filter((e) => e.to.length)
  for (const { label, why, ...n } of noted) {
    let e = list.find((x) => x.key === n.key && x.ep === n.ep)
    if (!e) list.push(e = { ...n, to: [] })
    Object.assign(e, { title: n.title, what: n.what, at: Math.max(e.at, n.at) })
    const there = e.to.find((t) => t.label === label)
    if (there) there.why = why; else e.to.push({ label, why })
  }
  return list.sort((a, b) => b.at - a.at).slice(0, MISSED_KEPT)
}

const ms = (at) => new Date(at).getTime()
const newestFirst = (a, b) => ms(b.at) - ms(a.at) || !!(b.missed || b.refused) - !!(a.missed || a.refused)

/**
 * What moved, newest first, each with the places that didn't get it:
 * [{ at, title, what, from, to, missed?, refused? }]. A title no place got has
 * a row of its own, with nothing in `to`. A line never goes on a row that
 * reached the place it names: that row is about something else of that name.
 */
function movesWithMissed(rows, missed) {
  const moves = rows.map((m) => ({ at: m.at, title: m.title, what: m.what, from: m.fromLabel, to: parse(m.toLabels, []) })).sort(newestFirst)
  for (const e of missed) {
    const [season, episode] = String(e.ep || '').split(':').map(Number)
    // A film's miss never goes on an episode's row: a show can share its name.
    const same = e.ep ? new RegExp(`\\bS${season} E${episode}\\b`) : e.what === 'Marked watched' ? /^Marked watched$/ : /^(?!Marked watched|.*\bS\d+ E\d+)/
    // Nor on a row that came from the very place it names, or that reached it.
    let row = moves.find((m) => m.title === e.title && m.to.length && !e.to.some((t) => t.label === m.from || m.to.includes(t.label)) && same.test(m.what) && ms(m.at) >= e.at - 60000)
    if (!row) moves.push(row = { at: new Date(e.at), title: e.title, what: e.what, from: '', to: [] })
    for (const t of e.to) {
      const field = t.why === 'refused' ? 'refused' : 'missed'
      row[field] = [...new Set([...(row[field] || []), t.label])]
    }
  }
  // One title under two kinds of id can put a place on a row twice: one that
  // couldn't be updated with it does have it.
  for (const m of moves) {
    if (!m.missed || !m.refused) continue
    m.missed = m.missed.filter((l) => !m.refused.includes(l))
    if (!m.missed.length) delete m.missed
  }
  return moves.sort(newestFirst)
}

async function describe(prisma, deps, accountId, userId) {
  const watchCopy = require('./index')
  const sides = await watchCopy.sides(prisma, deps, accountId, userId)
  const row = await prisma.watchSyncSetting.findUnique({ where: { userId } }).catch(() => null)
  const members = membersOf(row)
  const saved = new Map(members.map((m) => [m.side, m.mode]))
  const places = [
    ...placesOf(sides).map((p) => ({ ...p, mode: saved.get(p.side) || defaultMode(p) })),
    ...await linkedPlaces(prisma, accountId, members),
  ]
  const moves = await prisma.watchSyncMove.findMany({ where: { userId }, orderBy: { at: 'desc' }, take: MOVES_KEPT }).catch(() => [])
  // A place since left out is no longer said to lack anything, and no place
  // is while fewer than two are kept in step (nothing looks at the list then).
  const on = places.filter((p) => p.mode !== 'off')
  const shown = new Set(on.length > 1 && on.some((p) => p.mode === 'both') ? on.map(placeLabel) : [])
  return {
    enabled: row?.enabled === true,
    nextUp: row?.nextUp === true,
    since: row?.enabledAt || null,
    lastPass: row?.lastPassAt || null,
    lastError: row?.lastError || null,
    places,
    moves: movesWithMissed(moves, readMissed(row?.missed).map((e) => ({ ...e, to: e.to.filter((t) => shown.has(t.label)) })).filter((e) => e.to.length)),
  }
}

async function save(prisma, deps, accountId, userId, body = {}) {
  const now = new Date(body.now || Date.now())
  const current = await prisma.watchSyncSetting.findUnique({ where: { userId } }).catch(() => null)
  const before = membersOf(current)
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
    ...(turningOn || !enabled ? { missed: null } : {}),
  }
  await prisma.watchSyncSetting.upsert({ where: { userId }, create: { userId, ...data, enabledAt: enabled ? now : null }, update: data })
  const info = await describe(prisma, deps, accountId, userId)
  // A place just left out loses what was listed for it. From what is stored
  // now: a pass can have finished while the apps were asked for their profiles.
  const fresh = data.missed !== null ? await prisma.watchSyncSetting.findUnique({ where: { userId } }).catch(() => null) : null
  if (fresh?.missed) {
    const on = new Set(info.places.filter((p) => p.mode !== 'off').map(placeLabel))
    const listed = readMissed(fresh.missed)
    const kept = listed.map((e) => ({ ...e, to: e.to.filter((t) => on.has(t.label)) })).filter((e) => e.to.length)
    if (JSON.stringify(kept) !== JSON.stringify(listed)) {
      await prisma.watchSyncSetting.update({ where: { userId }, data: { missed: kept.length ? JSON.stringify(kept) : null } }).catch(() => {})
    }
  }
  return info
}

const epCount = (t) => t?.episodes?.size || 0

/** Senders merged: every title at its furthest, remembering who had it. */
function merge(reads) {
  const out = new Map()
  // A stopping point for a special that another sender has finished since is
  // behind, as one for a finished episode of a season is: not one to send on.
  // (`read`: the sender's whole read, where its finished specials are.)
  const resumeOf = (t, state) => {
    const r = t.resume
    const special = r && t.type === 'series' && r.season != null && r.season <= 0
    const behind = special && reads.some((o) => o.state !== state && (specialDoneAt(o.read || {}, t.id, r.season, r.episode) ?? -1) >= (r.at || 0))
    return r && !behind ? { ...r } : null
  }
  for (const { label, state } of reads) {
    for (const [key, t] of state) {
      if (!t.id) continue
      let m = out.get(key)
      const resume = resumeOf(t, state)
      if (!m) {
        m = { ...t, episodes: new Map(t.episodes), resume, from: label }
        out.set(key, m)
        continue
      }
      if (t.watchedAt != null && (m.watchedAt == null || (t.watchedAt || 0) > (m.watchedAt || 0))) m.watchedAt = t.watchedAt
      for (const [k, at] of t.episodes) if (!m.episodes.has(k) || (at || 0) > (m.episodes.get(k) || 0)) m.episodes.set(k, at)
      if (resume && (!m.resume || (resume.at || 0) > (m.resume.at || 0))) m.resume = resume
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

// Up to 1.117.0 an episode Stremio names without a season (kitsu:456:7, or
// mal:123 at kitsu:456:7) was read as an episode of season 456 and passed on
// as that (adapters.js misread). The anime the places in `reads` name that
// way, each with the season that reading gave it and the titles a row about
// it went by: [{ id, season, as, names }], `as` being the id its episodes go
// by. Such a show is one season of its own, so nothing real is in that one.
function misreadBy(reads) {
  const out = []
  for (const r of reads) {
    for (const [id, as] of r.read.seasonless || []) {
      const season = Number(as.slice(as.lastIndexOf(':') + 1))
      if (!Number.isInteger(season) || season < 2) continue
      let show = out.find((x) => x.id === id && x.season === season)
      if (!show) out.push(show = { id, season, as, names: [id] })
      const name = r.read.raw?.get(id)?.name
      if (name && !show.names.includes(name)) show.names.push(name)
    }
  }
  return out
}

// A special is not among the episodes a place sends (adapters.js), so one
// started here and finished on another place would stay partway here, and in
// Continue Watching. It is finished here too, as an episode of a season is,
// which takes its stopping point off: only where they are partway into it,
// only one finished elsewhere since they stopped and since this pass looks
// back, and never one this place had finished before (they went back to it).
// One item a title, with `special`: the episodes ('s:e') and who had them.
function finishedElsewhere(target, from, since) {
  const out = new Map()
  for (const stop of specialStops(target.read)) {
    if (specialDoneAt(target.read, stop.id, stop.season, stop.episode) != null) continue
    let done = null
    for (const r of from) {
      const at = specialDoneAt(r.read, stop.id, stop.season, stop.episode)
      if (at != null && at >= since && at >= stop.at && (!done || at > done.at)) done = { at, from: placeLabel(r.place) }
    }
    if (!done) continue
    // Named by whoever has a name for it: Stremio's own item has one even
    // when nothing else of the show is read from it.
    const name = stop.name || from.map((r) => r.read.state.get(stop.key)?.name || r.read.raw?.get(stop.id)?.name).find(Boolean) || null
    const item = out.get(stop.key) || { key: stop.key, id: stop.id, type: 'series', name, changes: { addEpisodes: [] }, special: { eps: [], from: done.from } }
    if (item.special.eps.includes(epKey(stop.season, stop.episode))) continue
    item.special.eps.push(epKey(stop.season, stop.episode))
    item.changes.addEpisodes.push({ season: stop.season, episode: stop.episode, at: done.at })
    out.set(stop.key, item)
  }
  for (const item of out.values()) {
    item.changes.addEpisodes.sort((a, b) => a.season - b.season || a.episode - b.episode)
    // Worded as an episode of a season is: "S0 E1 finished".
    item.from = textOf({ type: 'series', episodes: new Map(item.special.eps.map((k) => [k, 0])), resume: null })
  }
  return [...out.values()]
}

const isImdb = (id) => /^tt\d+$/.test(String(id))
const idKind = (id) => (isImdb(id) ? 'tt' : String(id).split(':')[0])
const sameName = (a, b) => !!a && String(a).trim().toLowerCase() === String(b || '').trim().toLowerCase()
// A listed title (e: { key, ep, title, at }) that the place has after all:
// finished there, or carried on with since.
const has = (t, e) => !!t && ((e.ep ? !!t.episodes?.has(e.ep) : t.watchedAt != null) || (t.resume?.at > e.at && (!e.ep || furthest(t)?.key === e.ep)))
function arrived(target, e) {
  const t = target.read.state.get(e.key)
  if (has(t, e)) return true
  // Stremio's marks for a show it has no episode list for can't be read:
  // carried on with there since is as much as can be told. By its own item:
  // a show that isn't in the library has no title among what was read.
  const item = target.kind === 'stremio' && !isImdb(e.key) ? target.read.raw?.get(e.key) : null
  if (item?.type === 'series' && Date.parse(item.state?.lastWatched) > e.at) return true
  // Under another kind of id (tmdb:5 here, tt5 there) no key matches: the
  // title of that name, a film for a film, when the place got it since.
  const film = !e.ep && e.what !== 'Marked watched'
  for (const o of target.read.state.values()) {
    if (o !== t && (o.type === 'movie') === film && idKind(o.id) !== idKind(e.key) && sameName(o.name, e.title) && (o.lastActivity || 0) >= e.at - 60000 && has(o, e)) return true
  }
  return false
}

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
  const since = Math.max(new Date(setting.enabledAt || now).getTime(), setting.lastPassAt ? new Date(setting.lastPassAt).getTime() - MARGIN_MS : 0)
  const reads = new Map()
  const readPlace = async (p) => {
    try {
      // `since`: what this pass looks at, for a reader that has to ask for more.
      reads.set(p.side, { place: p, ...(await watchCopy.readSide(prisma, { ...deps, since }, accountId, userId, p.side)) })
    } catch (e) {
      reads.delete(p.side)
      console.warn(`[keepInStep] ${userId} could not read ${p.side}:`, e?.message)
      problems.push(e?.status === 409 ? e.message : `Couldn’t read ${placeLabel(p)} - trying again shortly`)
    }
  }
  for (const p of active) await readPlace(p)
  // What the old reading of anime left on a place (misreadBy) is put right
  // before anything is compared, and the place read again: the pass goes by
  // what is there now. One that can't be put right stays as it was read.
  for (const r of [...reads.values()]) {
    const found = ADAPTERS[r.kind].misread?.(r.read, misreadBy([...reads.values()].filter((o) => o !== r))) || []
    if (!found.length) continue
    const lockKey = locks.keyOf(accountId, watchCopy.parseSide(r.place.side, userId).personId, r.kind)
    if (!locks.take(lockKey, 'keepInStep')) continue
    try {
      const w = await ADAPTERS[r.kind].reseason(r.provider, r.read, found, { ...deps, now })
      require('../ownWrites').note(r.signInId, w.own)
    } catch (e) {
      console.warn(`[keepInStep] ${userId} could not put right ${r.place.side}:`, e?.message)
      continue
    } finally {
      locks.release(lockKey)
    }
    await readPlace(r.place)
  }
  // A line or a row that says an episode of such a season moved, or didn't, goes too.
  const misread = misreadBy([...reads.values()])
  const real = (e) => !misread.some((x) => x.id === e.key && String(e.ep || '').startsWith(`${x.season}:`))
  // "Next episode in Continue Watching", for the Jellyfin-type places.
  const upNext = setting.nextUp === true && active.some((p) => p.provider === 'jellyfin')
    ? { upNext: true, timeZone: await require('../dateUtils').resolveAccountTimezone(prisma, accountId).catch(() => undefined) }
    : null
  const moved = new Map() // title key -> { title, what, from, to: Set }
  const listed = readMissed(setting.missed)
  const before = listed.filter(real)
  const reached = [] // { key, ep, label }
  const noted = [] // what a place doesn’t have, or failed to take
  // Nuvio's resume points carry no name: whoever has one names the title.
  const nameOf = (i) => i.name || [...reads.values()].map((r) => r.read.state.get(i.key)?.name).find(Boolean) || i.id
  for (const p of active) {
    const target = reads.get(p.side)
    if (!target) continue
    const from = [...reads.values()].filter((r) => r.place.mode === 'both' && r.place.side !== p.side)
    // Nobody sends to it: nothing to plan, but a line about it can still go (below).
    const merged = merge(from.map((r) => ({ label: placeLabel(r.place), state: r.read.state, read: r.read })))
    const result = plan(merged, target.read.state, { watched: true, resume: true, sinceMs: since })
    const items = result.items.filter((i) => i.outcome === 'copy')
    const copied = new Set(items.map((i) => i.key))
    items.push(...leftBehind(target, placeLabel(p), merged, info.moves).filter((i) => !copied.has(i.key)))
    // Listed as missed here, and finished here since or carried on with: it
    // has it after all. While the title is being sent here the write decides,
    // unless the place has that very episode (or film) finished.
    for (const e of before) {
      const there = target.read.state.get(e.key)
      const sure = e.ep ? !!there?.episodes?.has(e.ep) : there?.watchedAt != null
      if ((sure || !items.some((i) => i.key === e.key)) && arrived(target, e)) reached.push({ key: e.key, ep: e.ep, label: placeLabel(p) })
    }
    // With whatever else the title brings here in this pass, as one write.
    for (const s of finishedElsewhere(target, from, since)) {
      const at = items.findIndex((i) => i.key === s.key)
      if (at < 0) items.push(s)
      else if (items[at].quiet) items[at] = { ...s, changes: { ...items[at].changes, ...s.changes } }
      else items[at].changes.addEpisodes = [...s.changes.addEpisodes, ...(items[at].changes.addEpisodes || [])]
    }
    if (!from.length || !items.length) continue
    // A copy into this sign-in is running: this place waits for the next pass.
    const lockKey = locks.keyOf(accountId, watchCopy.parseSide(p.side, userId).personId, target.kind)
    if (!locks.take(lockKey, 'keepInStep')) { problems.push(`${placeLabel(p)} is busy with a copy - trying again shortly`); continue }
    try {
      const w = await ADAPTERS[target.kind].write(target.provider, target.read, items, { ...deps, now, ...upNext })
      require('../ownWrites').note(target.signInId, w.own)
      const label = placeLabel(p)
      const failed = new Map((w.failed || []).map((f) => [f.key, f]))
      const missed = new Map((w.missed || []).map((m) => [m.key, m]))
      const skipped = new Set(w.skipped)
      const unstopped = new Set(w.unstopped)
      const unlisted = new Set((w.unlisted || []).map((u) => `${u.key} ${u.ep}`))
      for (const i of items) {
        if (i.quiet) continue
        if (i.special) {
          // A special finished elsewhere (finishedElsewhere): listed once it
          // is finished here. One that didn't arrive says nothing, like any
          // special: it is tried again while a pass looks back to it.
          const landed = !failed.has(i.key) && !missed.has(i.key) && !skipped.has(i.key) && i.special.eps.some((k) => !unlisted.has(`${i.key} ${k}`))
          if (landed) {
            // A row of its own, shared by the places that took the same ones.
            const row = `${i.key} ${i.from.text}`
            const m = moved.get(row) || { title: nameOf(i), what: i.from.text, from: i.special.from, to: new Set() }
            m.to.add(label)
            moved.set(row, m)
          }
          continue
        }
        // The episode the item's own text names (from.text), so a miss finds its row.
        const ep = furthest(merged.get(i.key))?.key || ''
        // What the item itself brings can be an older episode, finished only now:
        // a line is about that one, and goes when the place has it.
        const last = i.changes.resume || (i.changes.addEpisodes || []).at(-1)
        const own = last?.season != null ? epKey(last.season, last.episode) : ep
        const said = own === ep ? i.from.text : `S${last.season} E${last.episode} finished`
        const note = (why, what = said) => {
          // A real Jellyfin holds its own library: a title it lacks is no news.
          if (why === 'missing' && p.kind === 'jellyfin') return
          // These servers' specials are not read back: a line could never go.
          if (p.provider === 'jellyfin' && own.startsWith('0:')) return
          // Dated as what it is about, not as the show's newest activity.
          const n = { key: i.key, ep: own, title: nameOf(i), what, at: Math.min(now, last?.at || i.changes.markWatched?.at || merged.get(i.key).lastActivity || now), label, why }
          // There under another id: nothing to say, and nothing left to say.
          if (arrived(target, n)) reached.push({ key: n.key, ep: n.ep, label })
          else noted.push(n)
        }
        // One the place doesn't list was not written: a line about it stays.
        const got = (k) => !unlisted.has(`${i.key} ${k}`)
        const episodesReached = (except) => {
          for (const e of i.changes.addEpisodes || []) {
            const k = epKey(e.season, e.episode)
            if (k !== except && got(k)) reached.push({ key: i.key, ep: k, label })
          }
        }
        // Older episodes are planned again on every pass (a Stremio sender
        // dates a show's episodes alike). With one further on, finished no
        // earlier, on the place already, this one is no news.
        const behind = () => {
          if (i.changes.resume || last?.season == null) return false
          const there = target.read.state.get(i.key)
          return [...merged.get(i.key).episodes].some(([k, at]) => k !== own && (at || 0) >= (last.at || 0) && !!there?.episodes?.has(k) && furthest({ episodes: new Map([[k, 0], [own, 0]]) }).key === k)
        }
        const miss = missed.get(i.key)
        // Only its newest episode missing: moved, as far as a real Jellyfin goes.
        if (miss && !(miss.partly && p.kind === 'jellyfin')) {
          const r = i.changes.resume
          const isResume = r && r.season === miss.season && r.episode === miss.episode
          if (miss.season == null && behind()) continue
          note(miss.refused ? 'refused' : 'missing', miss.season == null || isResume ? undefined : `S${miss.season} E${miss.episode} finished`)
          if (miss.partly) episodesReached(epKey(miss.season, miss.episode))
          continue
        }
        if (skipped.has(i.key)) continue
        const f = failed.get(i.key)
        if (f) {
          // One title failing never holds the clock: the next passes plan it
          // again by themselves for as long as what it brings is inside their
          // look-back. Said on the last pass that does - a little early when
          // another place holds the clock, and then it goes if it arrives.
          const c = i.changes
          const dated = [...(c.markWatched ? [c.markWatched.at || Infinity] : []), ...(c.addEpisodes || []).map((e) => e.at || Infinity), ...(c.resume ? [c.resume.at || 0] : [])]
          const lastTry = Math.min(merged.get(i.key).lastActivity || 0, dated.length ? Math.max(...dated) : Infinity) < now - MARGIN_MS
          // One that never answered, or a title the place holds, wasn't "not found".
          const out = f.unreachable || OUTAGE.has(f.status)
          const holds = f.held || target.read.state.has(i.key)
          if (lastTry && !f.quiet && !behind()) note(f.stage === 'find' && !out && !holds ? 'missing' : 'refused')
          continue
        }
        // Only the whole-show mark went there, without the stopping point the
        // item's text names: said as that, on one row for all such places,
        // apart from the row of those that took the stopping point.
        const markOnly = i.type === 'series' && i.changes.markWatched && (!i.changes.resume || unstopped.has(i.key))
        const what = markOnly ? textOf({ type: 'series', watchedAt: 0 }).text : i.from.text
        const row = markOnly ? `${i.key} ${what}` : i.key
        const m = moved.get(row) || { title: nameOf(i), what, from: merged.get(i.key)?.from || '', to: new Set() }
        m.to.add(label)
        moved.set(row, m)
        // What the item brought: a line about a later episode stays.
        if (got(own)) reached.push({ key: i.key, ep: own, label })
        episodesReached()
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
  // Bookkeeping: never fails a pass that did its work.
  try {
    // Named as on the row of what moved, which is how the two are matched:
    // places name a title differently.
    for (const n of noted) {
      const kept = before.find((e) => e.key === n.key && e.ep === n.ep)?.title
      n.title = moved.get(n.key)?.title || (info.moves.some((m) => m.title === kept && m.to.length) ? kept : n.title)
    }
    const labels = new Set(active.map(placeLabel))
    if (JSON.stringify(nextMissed(before, { labels, reached, noted })) !== JSON.stringify(listed)) {
      // The setting can have changed while this pass ran: saved onto what is
      // stored now, without the places since left out. Switched off (and on):
      // nothing of this pass is kept.
      const cur = await prisma.watchSyncSetting.findUnique({ where: { userId } })
      if (cur?.enabled === true && ms(cur.enabledAt) === ms(setting.enabledAt)) {
        const mode = new Map(membersOf(cur).map((m) => [m.side, m.mode]))
        for (const pl of active) if ((mode.get(pl.side) || (pl.linked ? 'off' : defaultMode(pl))) === 'off') labels.delete(placeLabel(pl))
        const stored = readMissed(cur.missed)
        const list = nextMissed(stored.filter(real), { labels, reached, noted: noted.filter((n) => labels.has(n.label)) })
        if (JSON.stringify(list) !== JSON.stringify(stored)) await prisma.watchSyncSetting.update({ where: { userId }, data: { missed: list.length ? JSON.stringify(list) : null } })
      }
    }
    for (const x of misread) {
      const said = (m) => x.names.includes(m.title) && String(m.what).startsWith(`S${x.season} E`)
      if (info.moves.some(said)) await prisma.watchSyncMove.deleteMany({ where: { userId, title: { in: x.names }, what: { startsWith: `S${x.season} E` } } })
    }
  } catch (e) {
    console.warn(`[keepInStep] ${userId} could not save what was missed:`, e?.message)
  }
  return [...moved.values()]
}

// A person's own sign-ins as their setting names them, from SlickSync alone
// (no network): the places that take part unless told otherwise (defaultMode).
async function ownSides(tx, userId) {
  const user = await tx.user?.findUnique({ where: { id: userId } })
  if (!user) return []
  const credentials = (await tx.userProviderCredential?.findMany({ where: { userId } })) || []
  const own = user.providerType || 'stremio'
  return [...new Set([own, ...credentials.map((c) => c.providerType)])]
    .map((type) => (type === 'nuvio' ? `nuvio:${(type === own && Number(user.nuvioProfileId)) || 1}` : type))
}

/**
 * Two people became one: what they were kept in step with comes along.
 * `mapSide` names the leaving person's sign-in as the one who stays knows it
 * (a profile merged back into its account: "jellyfin" -> "jellyfin:Sam").
 * Called while both are still there, each with only their own sign-ins.
 */
async function rehome(tx, accountId, fromId, toId, mapSide = (s) => s) {
  if (!tx.watchSyncSetting) return
  const settings = await tx.watchSyncSetting.findMany({ where: { accountId } })
  // Each place as `holder` writes it (sideFor).
  const moved = (members, owner, holder) => {
    const out = []
    for (const m of members) {
      const bar = m.side.indexOf('|')
      let person = bar < 0 ? owner : m.side.slice(0, bar)
      let side = m.side.slice(bar + 1)
      if (person === fromId) { person = toId; side = mapSide(side) }
      const key = sideFor(holder, person, side)
      const there = out.find((o) => o.side === key)
      if (!there) out.push({ ...m, side: key })
      else if (there.mode === 'off') there.mode = m.mode
    }
    return out
  }
  const leaving = settings.find((s) => s.userId === fromId)
  const staying = settings.find((s) => s.userId === toId)
  // The setting goes to someone who had nothing on. Their own sign-ins were on
  // nobody's row, and left unsaid they would join this one (defaultMode): they
  // are left out, unless it names them itself.
  const takes = !!leaving?.enabled && !staying?.enabled
  const taken = takes ? moved(parse(leaving.members, []), fromId, toId) : []
  if (takes) {
    const theirs = new Set((await ownSides(tx, fromId)).map(mapSide))
    for (const side of await ownSides(tx, toId)) {
      if (!theirs.has(side) && !taken.some((m) => m.side === side)) taken.push({ side, mode: 'off' })
    }
  }
  for (const s of settings) {
    if (s === leaving) continue
    const before = parse(s.members, [])
    const after = s === staying && takes ? taken : [...moved(before, s.userId, s.userId)]
    if (s === staying && s.enabled && leaving?.enabled) for (const m of moved(parse(leaving.members, []), fromId, toId)) {
      const there = after.find((o) => o.side === m.side)
      if (!there) after.push(m); else if (there.mode === 'off') there.mode = m.mode
    }
    const on = s === staying && takes ? { enabled: true, enabledAt: leaving.enabledAt, lastPassAt: leaving.lastPassAt, nextUp: leaving.nextUp === true, missed: leaving.missed ?? null } : {}
    const members = JSON.stringify(after)
    if (members !== s.members || on.enabled) await tx.watchSyncSetting.update({ where: { userId: s.userId }, data: { members, ...on } })
  }
  await tx.watchSyncMove.updateMany({ where: { userId: fromId }, data: { userId: toId } })
  if (!leaving) return
  if (!staying && leaving.enabled) {
    await tx.watchSyncSetting.update({ where: { userId: fromId }, data: { userId: toId, members: JSON.stringify(taken) } })
  } else {
    await tx.watchSyncSetting.deleteMany({ where: { userId: fromId } })
  }
}

// Places named anew in every setting of the account. `to(person, side, member)`
// answers { person, side, label? } for a place that changes (`person` is whose
// sign-in it is: the holder for one of their own). Each setting is mapped once,
// from its own members, so two profiles that swap names each keep their place.
async function movePlaces(db, accountId, to) {
  if (!db.watchSyncSetting) return
  for (const s of await db.watchSyncSetting.findMany({ where: { accountId } })) {
    const members = parse(s.members, [])
    const next = members.map((m) => {
      const bar = String(m.side).indexOf('|')
      const r = to(bar < 0 ? s.userId : m.side.slice(0, bar), String(m.side).slice(bar + 1), m)
      return r ? { ...m, ...(r.label ? { label: r.label } : {}), side: sideFor(s.userId, r.person, r.side) } : null
    })
    if (!next.some(Boolean)) continue
    // One side, one place. One that already sat under a new name, and isn't
    // moving itself, makes way. Of two that end up together (one sign-in,
    // named two ways) the first stays, and is on when either was.
    const taken = new Set(next.filter(Boolean).map((m) => m.side))
    const after = []
    members.forEach((m, i) => {
      const now = next[i] || (taken.has(m.side) ? null : m)
      const there = now && after.find((o) => o.side === now.side)
      if (there) { if (there.mode === 'off') there.mode = now.mode } else if (now) after.push(now)
    })
    await db.watchSyncSetting.update({ where: { userId: s.userId }, data: { members: JSON.stringify(after) } })
  }
}

const profileSide = (name) => `jellyfin:${encodeURIComponent(name)}`

/** Household profiles were renamed on their server (`names`: old -> new): the places that name them follow. */
async function renameProfiles(db, accountId, ownerId, names) {
  const renamed = new Map([...names].filter(([from, to]) => from && to && from !== to).map(([from, to]) => [profileSide(from), { side: profileSide(to), from, to }]))
  if (!renamed.size) return
  await movePlaces(db, accountId, (person, side, m) => {
    const r = person === ownerId ? renamed.get(side) : null
    return r ? { person, side: r.side, ...(m.label === r.from ? { label: r.to } : {}) } : null
  })
}

/**
 * A household user became a person of their own. `was` is every profile
 * that was them: [{ ownerId, name }]. A place that named one is that person's
 * sign-in now.
 */
async function profileBecamePerson(db, accountId, was, personId) {
  const theirs = new Set(was.map((w) => `${w.ownerId}|${profileSide(w.name)}`))
  await movePlaces(db, accountId, (person, side) => (theirs.has(`${person}|${side}`) ? { person: personId, side: 'jellyfin' } : null))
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
      // The clock moves unless a place could not be read or written as a whole.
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

module.exports = { describe, save, runPerson, runAll, merge, placesOf, rehome, renameProfiles, profileBecamePerson, passNow, scheduleKeepInStep, readMissed, movesWithMissed, APP_NAME, PASS_MS }
