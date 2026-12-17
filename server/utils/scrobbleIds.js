// Scrobbles (routes/scrobble.js) key History on the IMDb id. Players that
// identify a title only by its TMDb or TVDB number get it turned into the
// IMDb id here, with the account's own TMDb key (Settings first, the env var
// only as a fallback - the same lookup Follow and list imports use). Without
// a key those plays can't be matched, and the player is told why.

const TMDB = 'https://api.themoviedb.org/3'
const CACHE_MAX = 500
const cache = new Map() // `${type}|${source}|${id}` -> imdb id ('' = TMDb has none)

/** The ids worth trying, or null when there are none. */
function usableIds(ids) {
  if (!ids || typeof ids !== 'object') return null
  const out = {}
  if (typeof ids.imdb === 'string' && /^tt\d+$/.test(ids.imdb)) out.imdb = ids.imdb
  for (const k of ['tmdb', 'tvdb']) {
    const n = Number(ids[k])
    if (Number.isInteger(n) && n > 0) out[k] = n
  }
  return Object.keys(out).length ? out : null
}

async function tmdbJson(path, key, fetchImpl) {
  const sep = path.includes('?') ? '&' : '?'
  const res = await fetchImpl(`${TMDB}${path}${sep}api_key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(8000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`TMDb answered ${res.status}`)
  return res.json()
}

function remember(k, v) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
  cache.set(k, v)
}

/**
 * { imdb } for the title, or { imdb: null, reason: 'no-key' | 'not-found' }.
 * TMDb errors (down, rate limited) are thrown so the player gets a 500 and
 * can retry, instead of being told the title doesn't exist.
 */
async function imdbIdFor(prisma, accountId, ids, itemType, deps = {}) {
  if (ids.imdb) return { imdb: ids.imdb }
  const kind = itemType === 'series' ? 'tv' : 'movie'
  const tries = [ids.tmdb && ['tmdb', ids.tmdb], ids.tvdb && ['tvdb', ids.tvdb]].filter(Boolean)
  for (const [source, id] of tries) {
    const hit = cache.get(`${kind}|${source}|${id}`)
    if (hit) return { imdb: hit }
  }
  const resolveKey = deps.resolveKey || require('./listImport').resolveTmdbKeyForAccount
  const key = await resolveKey(prisma, accountId)
  if (!key) return { imdb: null, reason: 'no-key' }
  const fetchImpl = deps.fetch || fetch
  for (const [source, id] of tries) {
    if (cache.has(`${kind}|${source}|${id}`)) continue // looked up before: TMDb has no IMDb id for it
    let tmdbId = source === 'tmdb' ? id : null
    if (source === 'tvdb') {
      const found = await tmdbJson(`/find/${id}?external_source=tvdb_id`, key, fetchImpl)
      tmdbId = found?.[kind === 'tv' ? 'tv_results' : 'movie_results']?.[0]?.id || null
    }
    if (!tmdbId) continue
    const ext = await tmdbJson(`/${kind}/${tmdbId}/external_ids`, key, fetchImpl)
    const imdb = typeof ext?.imdb_id === 'string' && /^tt\d+$/.test(ext.imdb_id) ? ext.imdb_id : ''
    remember(`${kind}|${source}|${id}`, imdb)
    if (imdb) return { imdb }
  }
  return { imdb: null, reason: 'not-found' }
}

module.exports = { usableIds, imdbIdFor, forgetForTests: () => cache.clear() }
