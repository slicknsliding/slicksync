// Wall-clock helpers for the two nightly jobs (the config backup and the
// automatic update), so they follow the account's own Timezone setting instead
// of the server's clock. Every helper takes `zone`: an IANA name, or null /
// undefined meaning "no timezone set - use the server clock exactly as before".
//
// Days are compared through getAccountDayKey (YYYY-MM-DD built from
// formatToParts), never through getAccountDateString, whose string order
// depends on ICU under Bun.

const { getAccountDayKey } = require('./dateUtils')

const HOUR_MS = 60 * 60 * 1000

/** The zone name if Intl accepts it, else null (so a typo falls back to the server clock). */
function validZone(zone) {
  if (typeof zone !== 'string' || !zone.trim()) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() })
    return zone.trim()
  } catch {
    return null
  }
}

/** The account's chosen zone from its stored settings, or null when none is set. */
function zoneFromConfig(cfg) {
  let c = cfg
  if (typeof c === 'string') { try { c = JSON.parse(c) } catch { c = null } }
  return validZone(c && c.accountTimezone)
}

const hourFormatters = new Map()
/** The hour (0-23) `date` falls in for `zone`. */
function hourIn(date, zone) {
  if (!zone) return date.getHours()
  let f = hourFormatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' })
    hourFormatters.set(zone, f)
  }
  const part = f.formatToParts(date).find((p) => p.type === 'hour')
  return Number(part.value) % 24
}

/** YYYY-MM-DD of `date` for `zone` (server clock when no zone). */
function dayKeyIn(date, zone) {
  if (!zone) {
    const p = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
  }
  return getAccountDayKey(date, zone)
}

/** `key` plus `days` calendar days, as YYYY-MM-DD. */
function addDaysToKey(key, days) {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/**
 * The first instant (ms) of calendar day `key` in `zone`. Day keys only ever
 * move forward in time, so the answer is found by bisection - which also gets
 * days that begin at 01:00 (a midnight DST jump) right.
 */
function startOfDayIn(key, zone) {
  if (!zone) {
    const [y, m, d] = key.split('-').map(Number)
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime()
  }
  const [y, m, d] = key.split('-').map(Number)
  const base = Date.UTC(y, m - 1, d)
  let lo = base - 15 * HOUR_MS // zone offsets never exceed +-14h: day here is before `key`
  let hi = base + 15 * HOUR_MS // ... and here it is `key` or later
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (dayKeyIn(new Date(mid), zone) >= key) hi = mid
    else lo = mid
  }
  return hi
}

/** The next midnight after `fromTs` in `zone` (the server's local midnight when no zone). */
function nextMidnightIn(fromTs, zone) {
  if (!zone) {
    const d = new Date(fromTs)
    d.setHours(24, 0, 0, 0)
    return d.getTime()
  }
  return startOfDayIn(addDaysToKey(dayKeyIn(new Date(fromTs), zone), 1), zone)
}

/**
 * Whether `now` is the update hour. When that hour does not exist today (the
 * clocks jumped over it) the first hour after the jump counts, so the night
 * is not skipped; when it happens twice, the caller's 20-hour gap stops a
 * second run.
 */
function isHourNow(now, hour, zone) {
  const cur = hourIn(now, zone)
  if (cur === hour) return true
  if (cur === (hour + 1) % 24 && hourIn(new Date(now.getTime() - HOUR_MS), zone) === (hour + 23) % 24) return true
  return false
}

module.exports = { validZone, zoneFromConfig, hourIn, dayKeyIn, addDaysToKey, startOfDayIn, nextMidnightIn, isHourNow, HOUR_MS }
