// Limits for a whole group: a daily limit, bedtime and age limit that cover
// everyone in it, and one switch that takes everyone in it off.
//
// Stored in the account settings, no schema change, in the same shapes as a
// person's: sync.groupScreenTime[groupId] (utils/screenTime.js cleanLimit),
// sync.groupAgeLimits[groupId] (utils/ageLimits.js cleanAgeLimit), and
// sync.groupSwitchOff[groupId] = { on, at, ids } - who the switch took off, so
// switching back on returns exactly them.
//
// A person's effective limits are their own plus every group they are in, the
// stricter winning (applyGroupLimits). Everything that reads a person's limit
// for enforcement - the check, the pauses, Jellyfin's schedule, the stream
// gate's age limit - reads that one overlay, so someone who joins a group is
// covered at once and someone who leaves stops being at the next check.
//
// Where the two differ and a single limit can't say both:
// - Minutes: the smaller. Their days are the union (empty = every day), so a
//   limit never applies on fewer days than either asked for.
// - Pausing: if either pauses, it pauses; back on at the later time; and
//   "stop what's playing" if either asks.
// - Bedtime: the earlier start and the later end, on every night either sets.
//   Two bedtimes that don't touch (13:00-15:00 and 21:00-07:00) can't be one
//   window, so the longer one stands.
// - Age: the lowest rating; unrated titles blocked if either says so.

const GROUP_TIME = 'groupScreenTime'
const GROUP_AGE = 'groupAgeLimits'
const SWITCH_OFF = 'groupSwitchOff'
const JELLYFIN_AGE = 'groupJellyfinAge'
const VERIFY_MS = 15 * 60 * 1000

const DAY = 24 * 60
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m }
const toClock = (n) => { const m = ((n % DAY) + DAY) % DAY; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }
const lengthOf = (b) => { const f = toMin(b.from); const t = toMin(b.to); return t > f ? t - f : DAY - f + t }

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function parseIds(group) {
  try {
    const ids = typeof group?.userIds === 'string' ? JSON.parse(group.userIds || '[]') : group?.userIds
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
  } catch { return [] }
}

/** The account's groups: [{ id, name, userIds }]. Nothing when they can't be read. */
async function loadGroups(prisma, accountId) {
  if (!prisma?.group?.findMany) return []
  try {
    const rows = await prisma.group.findMany({ where: { accountId }, select: { id: true, name: true, userIds: true } })
    return rows.map((g) => ({ id: g.id, name: g.name, userIds: parseIds(g) }))
  } catch { return [] }
}

/** One bedtime from two: the earlier start, the later end, on any night either has. */
function mergeBedtimes(a, b) {
  if (!a) return b || null
  if (!b) return a
  const days = !a.days.length || !b.days.length ? [] : [...new Set([...a.days, ...b.days])].sort()
  const fa = toMin(a.from); const la = lengthOf(a)
  const fb = toMin(b.from); const lb = lengthOf(b)
  const d = (fb - fa + DAY) % DAY
  const e = (fa - fb + DAY) % DAY
  let from; let length
  if (d <= la) { from = fa; length = Math.max(la, d + lb) }
  else if (e <= lb) { from = fb; length = Math.max(lb, e + la) }
  else return { ...(la >= lb ? a : b), days }
  length = Math.min(length, DAY - 1)
  return { from: toClock(from), to: toClock(from + length), days: days.length === 7 ? [] : days }
}

/** The stricter of daily limits (cleaned ones; nulls ignored), cleaned. */
function mergeLimits(list) {
  const { cleanLimit } = require('./screenTime')
  const all = list.filter(Boolean)
  if (all.length < 2) return all[0] || null
  const timed = all.filter((l) => l.minutes)
  const out = { days: [] }
  if (timed.length) {
    out.minutes = Math.min(...timed.map((l) => l.minutes))
    out.days = timed.some((l) => !l.days.length) ? [] : [...new Set(timed.flatMap((l) => l.days))].sort()
    const pausing = timed.filter((l) => l.onReach === 'pause')
    if (pausing.length) {
      out.onReach = 'pause'
      out.resumeAt = pausing.map((l) => l.resumeAt || '00:00').sort().pop()
    }
  }
  const bedtime = all.reduce((acc, l) => mergeBedtimes(acc, l.bedtime || null), null)
  if (bedtime) out.bedtime = bedtime
  if (all.some((l) => l.stopPlaying)) out.stopPlaying = true
  return cleanLimit(out)
}

/** The lower age limit; unrated titles blocked if either blocks them. */
function mergeAges(list) {
  const { cleanAgeLimit } = require('./ageLimits')
  const all = list.map(cleanAgeLimit).filter(Boolean)
  if (all.length < 2) return all[0] || null
  return cleanAgeLimit({ maxAge: Math.min(...all.map((a) => a.maxAge)), blockUnrated: all.some((a) => a.blockUnrated) })
}

/** Groups (with limits) a person is in: [{ group, limit, age }]. */
function groupLimitsOf(cfg, groups, personId) {
  const { cleanLimit } = require('./screenTime')
  const { cleanAgeLimit } = require('./ageLimits')
  const out = []
  for (const g of groups) {
    if (!g.userIds.includes(personId)) continue
    const limit = cleanLimit(cfg?.[GROUP_TIME]?.[g.id])
    const age = cleanAgeLimit(cfg?.[GROUP_AGE]?.[g.id])
    if (limit || age) out.push({ group: g, limit, age })
  }
  return out
}

/**
 * The settings with every group member's own limits replaced by their
 * effective ones. For reading only - never write the result back.
 */
function applyGroupLimits(cfg, groups) {
  if (!cfg || !groups?.length || (!cfg[GROUP_TIME] && !cfg[GROUP_AGE])) return cfg
  const { cleanLimit } = require('./screenTime')
  const { cleanAgeLimit } = require('./ageLimits')
  const members = new Set(groups.flatMap((g) => g.userIds))
  const screenTime = { ...(cfg.screenTime || {}) }
  const ageLimits = { ...(cfg.ageLimits || {}) }
  let changed = false
  for (const id of members) {
    const covering = groupLimitsOf(cfg, groups, id)
    if (!covering.length) continue
    changed = true
    const limit = mergeLimits([cleanLimit(cfg.screenTime?.[id]), ...covering.map((c) => c.limit)])
    const age = mergeAges([cleanAgeLimit(cfg.ageLimits?.[id]), ...covering.map((c) => c.age)])
    if (limit) screenTime[id] = limit
    if (age) ageLimits[id] = age
  }
  return changed ? { ...cfg, screenTime, ageLimits } : cfg
}

/** { cfg, groups } with the effective limits laid over the settings. */
async function readEffective(prisma, accountId) {
  const { readSync } = require('./screenTime')
  const { cfg } = await readSync(prisma, accountId)
  const groups = await loadGroups(prisma, accountId)
  return { cfg: applyGroupLimits(cfg, groups), raw: cfg, groups }
}

// ---------------------------------------------------------------------------
// In words

const hoursLabel = (m) => {
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`
  const h = Math.floor(m / 60); const r = m % 60
  return `${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minutes` : ''}`
}
const clockLabel = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}` }

/** "2 hours a day · bedtime 9 PM · nothing rated above PG-13" - or null for none. */
function describeLimits(limit, age) {
  const { LEVELS } = require('./ageLimits')
  const parts = []
  if (limit?.minutes) parts.push(`${hoursLabel(limit.minutes)} a day`)
  if (limit?.bedtime) parts.push(`bedtime ${clockLabel(limit.bedtime.from)}`)
  if (age) parts.push(`nothing rated above ${(LEVELS.find((l) => l.value === age.maxAge)?.label || '').split(', ').pop()}`)
  return parts.length ? parts.join(' · ') : null
}

/** For a person's popup: one entry per group that sets limits - { id, name, text }. */
function fromGroupsFor(cfg, groups, personId) {
  return groupLimitsOf(cfg, groups, personId).map(({ group, limit, age }) => ({ id: group.id, name: group.name, text: describeLimits(limit, age) }))
}

// ---------------------------------------------------------------------------
// The group page

async function groupOf(prisma, accountId, groupId) {
  const rows = await loadGroups(prisma, accountId)
  const group = rows.find((g) => g.id === String(groupId))
  if (!group) throw fail('Group not found', 404)
  return group
}

/** Who the group covers, and who a limit can't reach - for the popup's footer. */
async function coverage(prisma, accountId, group, cfg, deps = {}) {
  const { loadSubjects } = require('./screenSubjects')
  const st = require('./screenTime')
  const people = await loadSubjects(prisma, accountId, group.userIds, cfg).catch(() => new Map())
  const limit = st.cleanLimit(cfg[GROUP_TIME]?.[group.id])
  const age = require('./ageLimits').cleanAgeLimit(cfg[GROUP_AGE]?.[group.id])
  const members = group.userIds.map((id) => people.get(id)).filter(Boolean)
  const skipped = []
  await Promise.all(members.map(async (person) => {
    const why = []
    if (age && require('./ageLimits').sourceFor(person).source === null) why.push('AIOStreams has no age limit')
    if (limit && (limit.onReach === 'pause' || limit.bedtime)) {
      const can = await st.canPause(prisma, accountId, person, deps).catch(() => ({ ok: false, code: 'not-supported' }))
      if (!can.ok) {
        why.push(can.code === 'needs-config-password' ? 'needs the configuration password to pause'
          : can.code === 'needs-admin' ? 'needs an administrator’s sign-in to pause'
            : 'can’t be paused')
      }
    }
    if (why.length) skipped.push({ id: person.id, name: person.username || 'Someone', why: why.join('; ') })
  }))
  const order = new Map(group.userIds.map((id, i) => [id, i]))
  skipped.sort((a, b) => order.get(a.id) - order.get(b.id))
  return {
    covers: members.map((p) => p.username || 'Someone'),
    skipped: skipped.map(({ name, why }) => ({ name, why })),
    anyStop: members.some((p) => st.pauseKind(p) === 'jellyfin' || st.pauseKind(p) === 'aiometadata'),
  }
}

async function getGroupScreenTime(prisma, accountId, groupId, deps = {}) {
  const group = await groupOf(prisma, accountId, groupId)
  const { cfg } = await require('./screenTime').readSync(prisma, accountId)
  const cover = await coverage(prisma, accountId, group, cfg, deps)
  return {
    limit: require('./screenTime').cleanLimit(cfg[GROUP_TIME]?.[group.id]),
    todayMinutes: 0,
    appliesToday: false,
    paused: null,
    canPause: { ok: true },
    canStopPlaying: cover.anyStop,
    instant: null,
    group: { name: group.name, ...cover },
  }
}

/** Which groups set a limit, for the Limits pills on the Groups list: { [groupId]: { on, paused } }. */
async function groupOverview(prisma, accountId) {
  const { cleanLimit, readSync } = require('./screenTime')
  const { cleanAgeLimit } = require('./ageLimits')
  const { cfg } = await readSync(prisma, accountId)
  const out = {}
  for (const id of new Set([...Object.keys(cfg[GROUP_TIME] || {}), ...Object.keys(cfg[GROUP_AGE] || {})])) {
    if (cleanLimit(cfg[GROUP_TIME]?.[id]) || cleanAgeLimit(cfg[GROUP_AGE]?.[id])) out[id] = { on: true, paused: null }
  }
  return out
}

/** Bring every member's pause and schedule in line with what they now have. */
async function reapplyMembers(prisma, accountId, group, deps = {}) {
  const { applyLimitNow, subjectFor } = require('./screenTime')
  for (const id of group.userIds) {
    try {
      const { person } = await subjectFor(prisma, accountId, id, deps)
      await applyLimitNow(prisma, accountId, person, deps)
    } catch (e) {
      console.warn(`[GroupLimits] applying to ${id}:`, e?.message)
    }
  }
}

async function setGroupScreenTime(prisma, accountId, groupId, raw, deps = {}) {
  const group = await groupOf(prisma, accountId, groupId)
  const { cleanLimit, patchEntry } = require('./screenTime')
  const limit = raw == null ? null : cleanLimit(raw)
  if (raw != null && !limit) throw fail('A limit is between 1 and 1440 minutes, or a bedtime with different start and end times')
  await patchEntry(prisma, accountId, GROUP_TIME, group.id, limit)
  await reapplyMembers(prisma, accountId, group, deps)
  return getGroupScreenTime(prisma, accountId, group.id, deps)
}

async function getGroupAge(prisma, accountId, groupId) {
  const group = await groupOf(prisma, accountId, groupId)
  const { LEVELS, cleanAgeLimit } = require('./ageLimits')
  const { cfg } = await require('./screenTime').readSync(prisma, accountId)
  const age = cleanAgeLimit(cfg[GROUP_AGE]?.[group.id])
  const key = await require('./listImport').resolveOmdbKeyForAccount(prisma, accountId).catch(() => null)
  const usable = await require('./streamGate').gateUsable(prisma, accountId).catch(() => null)
  return {
    available: true, source: 'streams', needsAdmin: false, levels: LEVELS,
    current: age ? age.maxAge : null,
    blockUnrated: !!age?.blockUnrated,
    needsKey: !key,
    needsAddress: !usable?.ok,
    addressProblem: require('./streamGate').gateProblem(usable),
  }
}

async function setGroupAge(prisma, accountId, groupId, { value, blockUnrated }, deps = {}) {
  const group = await groupOf(prisma, accountId, groupId)
  const { cleanAgeLimit } = require('./ageLimits')
  const { readSync, patchEntry } = require('./screenTime')
  const { cfg } = await readSync(prisma, accountId)
  const before = cleanAgeLimit(cfg[GROUP_AGE]?.[group.id])
  let next = null
  if (value !== null && value !== undefined && value !== '') {
    next = cleanAgeLimit({ maxAge: value, blockUnrated: blockUnrated === undefined ? !!before?.blockUnrated : blockUnrated })
    if (!next) throw fail('Pick a rating from the list')
  } else if (blockUnrated === true) {
    throw fail('Pick a rating first')
  }
  await patchEntry(prisma, accountId, GROUP_AGE, group.id, next)
  // The stream gate reads it per request; a real Jellyfin server and the
  // gate wrapping are brought over by the next check, within a minute.
  if (deps.reapply !== false) await reapplyMembers(prisma, accountId, group, deps)
  return getGroupAge(prisma, accountId, group.id)
}

// ---------------------------------------------------------------------------
// A real Jellyfin server keeps its age limit itself, in its own rating list.
// A group's is written there like an administrator would, remembering what it
// replaced, and put back when the group stops asking (or the person leaves).

/** The server's own level for one of ours: the one that lists a rating we name. */
function serverLevelFor(levels, maxAge) {
  const { LEVELS } = require('./ageLimits')
  const names = (LEVELS.find((l) => l.value === maxAge)?.label || '').split(', ').map((n) => n.trim().toUpperCase())
  const hit = (levels || []).find((l) => String(l.label).split(' · ').some((n) => names.includes(n.trim().toUpperCase())))
  return hit ? hit.value : null
}

const verified = new Map()

/** Keep a Jellyfin person's server age limit at least as strict as their groups'. */
async function syncJellyfinAge(prisma, accountId, person, groupAge, state, deps = {}) {
  if (!person || person.subject || person.providerType !== 'jellyfin' || (person.jellyfinServerKind && person.jellyfinServerKind !== 'jellyfin')) return 'not-jellyfin'
  const want = person.isActive === false ? null : groupAge
  if (!want && !state) return 'nothing'
  const memoKey = JSON.stringify([want, state || null])
  const memo = verified.get(person.id)
  if (memo && memo.key === memoKey && Date.now() - memo.at < VERIFY_MS) return 'unchanged'
  const parental = deps.parental || require('./jellyfinParental')
  const decrypt = deps.decrypt || require('./encryption').decrypt
  const { patchEntry } = require('./screenTime')
  const cur = await parental.getAgeLimit(prisma, decrypt, accountId, person.id).catch(() => null)
  if (!cur?.available || cur.needsAdmin) return 'no-admin'
  const ours = state && cur.current === state.value && !!cur.blockUnrated === !!state.blockUnrated
  const put = (value, blockUnrated) => parental.setAgeLimit(prisma, decrypt, accountId, person.id, { value, blockUnrated })
  if (want) {
    const level = serverLevelFor(cur.levels, want.maxAge)
    if (level === null) return 'no-level'
    const wantBlock = !!want.blockUnrated
    if (ours) {
      if (state.value !== level || !!state.blockUnrated !== wantBlock) {
        await put(level, wantBlock)
        await patchEntry(prisma, accountId, JELLYFIN_AGE, person.id, { ...state, value: level, blockUnrated: wantBlock })
      }
    } else {
      const looser = cur.current == null || cur.current > level || (wantBlock && !cur.blockUnrated)
      if (looser) {
        const value = cur.current == null ? level : Math.min(cur.current, level)
        const block = !!cur.blockUnrated || wantBlock
        await put(value, block)
        await patchEntry(prisma, accountId, JELLYFIN_AGE, person.id, { value, blockUnrated: block, before: { current: cur.current ?? null, blockUnrated: !!cur.blockUnrated } })
      } else if (state) {
        // An administrator set something stricter meanwhile: theirs.
        await patchEntry(prisma, accountId, JELLYFIN_AGE, person.id, null)
      }
    }
  } else if (state) {
    if (ours) await put(state.before?.current ?? null, !!state.before?.blockUnrated)
    await patchEntry(prisma, accountId, JELLYFIN_AGE, person.id, null)
  }
  verified.set(person.id, { key: memoKey, at: Date.now() })
  return 'done'
}

/**
 * Their server's age limit was just set by hand (their own Limits popup):
 * the next check looks at the server again instead of trusting its last look,
 * so a group's limit comes back within a minute of their own being taken off.
 */
function recheckJellyfinAge(personId) { verified.delete(personId) }

// ---------------------------------------------------------------------------
// Switch everyone off

// What the switch does to people's addons. routes/groups.js sets these once,
// since it holds the decrypt and provider pieces: `clear(accountId, userId)`
// takes their addons off their Stremio or Nuvio account (the same clear an
// ended membership gets), `restore(accountId, userId, groupName)` syncs them,
// which puts their groups' addons back. Unset (tests), only the switch moves.
let addonHooks = null
function useSwitchAddonHooks(hooks) { addonHooks = hooks || null }

/** Run the addon side in the background: the switch itself is already saved. */
function addonWork(kind, accountId, ids, groupName) {
  const fn = addonHooks?.[kind]
  if (!fn || !ids.length) return null
  return (async () => {
    for (const id of ids) {
      try { await fn(accountId, id, groupName) } catch (e) { console.warn(`[GroupSwitch] ${kind} ${id}:`, e?.message) }
    }
  })()
}

/** Whether the switch is on for this group, from the settings. */
const switchedOff = (cfg, groupId) => !!cfg?.[SWITCH_OFF]?.[groupId]?.on

/**
 * Keep the switch true to its word: on, everyone in the group is off - those it
 * took off are remembered, anyone who joins is taken off too, and anyone who
 * has left is put back. Returns how many it changed.
 */
async function enforceSwitchOff(prisma, accountId, groups) {
  const { readSync, patchEntry } = require('./screenTime')
  const { cfg } = await readSync(prisma, accountId)
  let changed = 0
  for (const group of groups) {
    const state = cfg[SWITCH_OFF]?.[group.id]
    if (!state?.on) continue
    const rows = await prisma.user.findMany({ where: { accountId, id: { in: [...new Set([...group.userIds, ...(state.ids || [])])] } }, select: { id: true, isActive: true } })
    const byId = new Map(rows.map((r) => [r.id, r]))
    const ids = new Set((state.ids || []).filter((id) => byId.has(id)))
    const stillCovered = (id) => groups.some((g) => g.id !== group.id && cfg[SWITCH_OFF]?.[g.id]?.on && g.userIds.includes(id))
    // Someone who left: back on, unless another switched-off group holds them.
    const left = [...ids].filter((id) => !group.userIds.includes(id))
    const back = left.filter((id) => !stillCovered(id) && byId.get(id).isActive === false)
    // Members not yet off, and not already remembered.
    const join = group.userIds.filter((id) => byId.get(id)?.isActive !== false && byId.has(id) && !ids.has(id))
    if (back.length) await prisma.user.updateMany({ where: { accountId, id: { in: back } }, data: { isActive: true } })
    if (join.length) await prisma.user.updateMany({ where: { accountId, id: { in: join } }, data: { isActive: false } })
    addonWork('restore', accountId, back, null)
    addonWork('clear', accountId, join, group.name)
    if (back.length || join.length || left.length || ids.size !== (state.ids || []).length) {
      left.forEach((id) => ids.delete(id))
      join.forEach((id) => ids.add(id))
      await patchEntry(prisma, accountId, SWITCH_OFF, group.id, { ...state, ids: [...ids] })
      changed += back.length + join.length
    }
  }
  return changed
}

async function getSwitchOff(prisma, accountId, groupId) {
  const group = await groupOf(prisma, accountId, groupId)
  const { cfg } = await require('./screenTime').readSync(prisma, accountId)
  const state = cfg[SWITCH_OFF]?.[group.id]
  return { on: !!state?.on, count: state?.on ? (state.ids || []).length : 0 }
}

async function setSwitchOff(prisma, accountId, groupId, on) {
  const group = await groupOf(prisma, accountId, groupId)
  const { readSync, patchEntry } = require('./screenTime')
  const { cfg } = await readSync(prisma, accountId)
  const state = cfg[SWITCH_OFF]?.[group.id]
  if (on) {
    if (!state?.on) await patchEntry(prisma, accountId, SWITCH_OFF, group.id, { on: true, at: new Date().toISOString(), ids: [] })
    await enforceSwitchOff(prisma, accountId, await loadGroups(prisma, accountId))
  } else if (state) {
    await releaseSwitchOff(prisma, accountId, group, cfg)
  }
  return getSwitchOff(prisma, accountId, group.id)
}

/** Switch back on the people the switch took off - not those another switched-off group still holds - and forget it. */
async function releaseSwitchOff(prisma, accountId, group, cfg) {
  const { patchEntry } = require('./screenTime')
  const groups = await loadGroups(prisma, accountId)
  const ids = (cfg[SWITCH_OFF]?.[group.id]?.ids || []).filter((id) => !groups.some((g) => g.id !== group.id && cfg[SWITCH_OFF]?.[g.id]?.on && g.userIds.includes(id)))
  if (ids.length) await prisma.user.updateMany({ where: { accountId, id: { in: ids } }, data: { isActive: true } })
  await patchEntry(prisma, accountId, SWITCH_OFF, group.id, null)
  addonWork('restore', accountId, ids, group.name)
}

/** A group is being deleted: its limits go, and anyone its switch took off comes back. */
async function forgetGroup(prisma, accountId, groupId, deps = {}) {
  const { readSync, patchEntry } = require('./screenTime')
  const { cfg } = await readSync(prisma, accountId)
  const group = (await loadGroups(prisma, accountId)).find((g) => g.id === groupId)
  if (cfg[SWITCH_OFF]?.[groupId] && group) await releaseSwitchOff(prisma, accountId, group, cfg)
  for (const key of [GROUP_TIME, GROUP_AGE, SWITCH_OFF]) {
    if ((await readSync(prisma, accountId)).cfg[key]?.[groupId]) await patchEntry(prisma, accountId, key, groupId, null)
  }
  return group
}

module.exports = {
  GROUP_TIME, GROUP_AGE, SWITCH_OFF, JELLYFIN_AGE,
  parseIds, loadGroups, mergeBedtimes, mergeLimits, mergeAges, groupLimitsOf, applyGroupLimits, readEffective,
  describeLimits, fromGroupsFor, serverLevelFor,
  getGroupScreenTime, setGroupScreenTime, getGroupAge, setGroupAge, reapplyMembers, groupOverview,
  syncJellyfinAge, recheckJellyfinAge, enforceSwitchOff, getSwitchOff, setSwitchOff, forgetGroup, switchedOff, useSwitchAddonHooks,
  forgetForTests: () => verified.clear(),
}
