// A Stremio person's library, kept between the activity passes so a pass asks
// Stremio what changed (datastoreMeta: [id, mtimeMs] pairs) and downloads only
// those titles, instead of the whole library every minute.
//
// The answer must equal a full read. So any doubt reads everything: the first
// look after a restart, a sign-in that changed, a meta answer that errors, is
// not the expected shape, or is empty when we held titles, a titles fetch that
// fails, and a full read every FULL_READ_EVERY_MS regardless (the net for a
// removal or a change the meta answer did not show). A title Stremio no longer
// lists is dropped from the copy.

// 20 minutes: a library save lands about every 90 s while playing, so deltas
// carry the watching; the net only has to catch rare removals and drift, and a
// whole-library read every 20 minutes is about 1/20 of today's traffic.
const FULL_READ_EVERY_MS = 20 * 60 * 1000
// A copy not asked for within this long is dropped (person gone, or no longer
// read), so memory stays one library per person actually being read.
const IDLE_DROP_MS = 60 * 60 * 1000
const IDS_PER_REQUEST = 200

const copies = new Map() // key -> { cacheId, items: Map(id -> item), mtimes: Map(id -> mtime), fullAt, usedAt }
const reading = new Map() // key -> promise in flight

function asArray(x) {
  return Array.isArray(x) ? x : (x?.result || x?.library || [])
}

const idOf = (item) => (item && typeof item === 'object' ? item._id || item.id : null)

function parseMeta(meta) {
  const list = Array.isArray(meta) ? meta : meta?.result
  if (!Array.isArray(list)) return null
  const out = new Map()
  for (const pair of list) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || pair.length < 2) return null
    const m = pair[1]
    if (typeof m !== 'number' && typeof m !== 'string') return null
    out.set(pair[0], String(m))
  }
  return out
}

function dropIdle(now) {
  for (const [key, c] of copies) if (now - c.usedAt > IDLE_DROP_MS) copies.delete(key)
}

async function fullRead(provider, key, now, meta) {
  const items = asArray(await provider.getLibrary())
  const copy = { cacheId: provider.libraryCacheId, items: new Map(), mtimes: new Map(), fullAt: now, usedAt: now }
  for (const item of items) { const id = idOf(item); if (id != null) copy.items.set(id, item) }
  // The mtimes are only known when a meta answer came with it; without one the
  // next look sees every title as changed, which is a full read again.
  if (meta) for (const id of copy.items.keys()) if (meta.has(id)) copy.mtimes.set(id, meta.get(id))
  // Items read without an id cannot be merged later; keep the read as it came.
  const unkeyed = items.filter((it) => idOf(it) == null)
  if (unkeyed.length) { copies.delete(key); return items }
  copies.set(key, copy)
  return items
}

async function readOnce(key, provider, now) {
  if (typeof provider?.getLibraryMeta !== 'function') return asArray(await provider.getLibrary())
  const copy = copies.get(key)
  const usable = copy && copy.cacheId === provider.libraryCacheId && now - copy.fullAt < FULL_READ_EVERY_MS
  let meta = null
  try { meta = parseMeta(await provider.getLibraryMeta()) } catch { meta = null }

  if (!usable || !meta || (meta.size === 0 && copy.items.size > 0)) return fullRead(provider, key, now, meta)

  const changed = []
  for (const [id, m] of meta) if (!copy.items.has(id) || copy.mtimes.get(id) !== m) changed.push(id)

  let fetched = []
  try {
    for (let i = 0; i < changed.length; i += IDS_PER_REQUEST) {
      const got = await provider.getLibraryItems(changed.slice(i, i + IDS_PER_REQUEST))
      if (!Array.isArray(got)) throw new Error('shape')
      fetched = fetched.concat(got)
    }
  } catch {
    return fullRead(provider, key, now, meta)
  }

  // Build the next copy: Stremio's list decides what exists.
  const items = new Map()
  for (const [id, item] of copy.items) if (meta.has(id)) items.set(id, item)
  const mtimes = new Map()
  for (const id of items.keys()) if (copy.mtimes.has(id)) mtimes.set(id, copy.mtimes.get(id))
  const changedSet = new Set(changed)
  for (const id of changed) { items.delete(id); mtimes.delete(id) } // not returned = not readable, as a full read would leave it out
  for (const item of fetched) {
    const id = idOf(item)
    if (id == null || !changedSet.has(id)) continue
    items.set(id, item)
    mtimes.set(id, meta.get(id))
  }
  copies.set(key, { cacheId: copy.cacheId, items, mtimes, fullAt: copy.fullAt, usedAt: now })
  return [...items.values()]
}

/**
 * The person's library, equal to provider.getLibrary() (order aside), read
 * as a delta when it safely can be. `key` names the person (user id).
 */
async function readLibrary(key, provider, now = Date.now()) {
  dropIdle(now)
  if (reading.has(key)) return reading.get(key)
  const p = readOnce(key, provider, now).finally(() => { reading.delete(key) })
  reading.set(key, p)
  return p
}

function dropLibraryCopy(key) { copies.delete(key) }
function _reset() { copies.clear(); reading.clear() }
function _size() { return copies.size }

module.exports = { readLibrary, dropLibraryCopy, FULL_READ_EVERY_MS, IDLE_DROP_MS, _reset, _size }
