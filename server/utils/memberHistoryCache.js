// The history half of a person's own Home and Activity (totals, streaks, top
// titles, their lists), kept for a minute. Both pages ask again every few
// seconds for Now Playing, and rebuilding all of it from up to 20,000 rows
// each time was most of the cost. Now Playing is never kept here.
//
// The route checks who is asking before it looks in here (GET /activity in
// routes/publicLibrary.js), and the key carries everything the answer depends on.

const KEEP_MS = 60 * 1000
const MAX_ENTRIES = 100
const entries = new Map() // key -> { at, promise }

const prefixOf = (accountId) => `${JSON.stringify(accountId || 'default')}|`

/** `parts` is everything besides the household that changes the answer. */
function memberHistory(accountId, parts, build) {
  const key = prefixOf(accountId) + JSON.stringify(parts)
  const hit = entries.get(key)
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.promise
  for (const [k, e] of entries) if (Date.now() - e.at >= KEEP_MS) entries.delete(k)
  // The promise itself is kept, so two pages asking at once share one build.
  const entry = { at: Date.now(), promise: Promise.resolve().then(build) }
  entries.set(key, entry)
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value)
  // A failed build is not kept: the next request tries again.
  entry.promise.catch(() => { if (entries.get(key) === entry) entries.delete(key) })
  return entry.promise
}

/** Drops everyone's in one household, a build under way included. */
function clearMemberHistory(accountId) {
  const prefix = prefixOf(accountId)
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key)
}

module.exports = { memberHistory, clearMemberHistory, KEEP_MS, MAX_ENTRIES }
