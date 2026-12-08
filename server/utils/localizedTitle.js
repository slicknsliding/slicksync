/**
 * A stream named in another language: which title is it?
 *
 * Streams are matched to a title by searching Cinemeta for the name the
 * stream carries (proxyStreamMonitor.js attemptPosterLookup). Cinemeta only
 * knows English names, so a stream named "Dexter  Vzkříšení S02E06 Panický
 * záchvat" found nothing, kept no IMDb id, and SlickSync showed the Czech name
 * and said in the bell it was "streamed but not recorded" - while the Nuvio
 * sign-in had recorded Dexter: Resurrection S2E6 the same minute (Dec 2026).
 *
 * TMDb knows every translated and alternative name. Correct-or-nothing, like
 * the Cinemeta lookup: a title only when exactly one of TMDb's results has
 * this exact name in some language, and the same year when the stream gives
 * one. Needs the account's own TMDb key; without one nothing changes.
 */

const { APOSTROPHES } = require('./titleMatch')

const RESULTS_CHECKED = 5
const HIT_TTL_MS = 24 * 60 * 60 * 1000
const MISS_TTL_MS = 6 * 60 * 60 * 1000
const cache = new Map() // `${kind}|${year}|${name}` -> { at, found }

// Lowercase letters and digits of any script; accents kept, so "Vzkříšení"
// is compared as written. A parenthesized year is not part of the name.
function normalizeName(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .replace(/\(\d{4}\)/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Every name TMDb has for one title: its own, the original, each translation and alternative title. */
function namesOf(details) {
  const names = [details.title, details.name, details.original_title, details.original_name]
  for (const t of details.translations?.translations || []) names.push(t?.data?.title, t?.data?.name)
  const alt = details.alternative_titles
  for (const a of alt?.titles || alt?.results || []) names.push(a?.title)
  return names.filter(Boolean)
}

async function getJson(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/**
 * @param {string} title  the stream's name without episode marker or year
 * @param {string|null} year  the stream's year, or null
 * @param {'movie'|'series'} type
 * @param {string} tmdbKey
 * @returns {Promise<{imdbId: string, type: 'movie'|'series', name: string|null}|null>}
 */
async function findByLocalizedName(title, year, type, tmdbKey, fetchImpl = fetch) {
  const want = normalizeName(title)
  if (!want || !tmdbKey) return null
  const kind = type === 'series' ? 'tv' : 'movie'
  const key = `${kind}|${year || ''}|${want}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < (hit.found ? HIT_TTL_MS : MISS_TTL_MS)) return hit.found

  const api = (path) => `https://api.themoviedb.org/3/${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(tmdbKey)}`
  const search = await getJson(api(`search/${kind}?query=${encodeURIComponent(title)}`), fetchImpl)
  if (!search) return null // TMDb unreachable or the key refused: not a miss worth keeping
  const matches = []
  for (const r of (search.results || []).slice(0, RESULTS_CHECKED)) {
    if (!r?.id) continue
    if (year) {
      const y = String(r.release_date || r.first_air_date || '').slice(0, 4)
      if (y !== String(year)) continue
    }
    const details = await getJson(api(`${kind}/${r.id}?append_to_response=translations,alternative_titles,external_ids`), fetchImpl)
    if (!details) continue
    if (!namesOf(details).some((n) => normalizeName(n) === want)) continue
    const imdbId = details.imdb_id || details.external_ids?.imdb_id
    if (!/^tt\d+$/.test(String(imdbId || ''))) continue
    matches.push({ imdbId, type: kind === 'tv' ? 'series' : 'movie', name: details.title || details.name || null })
  }
  const distinct = [...new Map(matches.map((m) => [m.imdbId, m])).values()]
  const found = distinct.length === 1 ? distinct[0] : null // two titles with this name: no guess
  if (cache.size > 2000) cache.delete(cache.keys().next().value)
  cache.set(key, { at: Date.now(), found })
  return found
}

module.exports = { findByLocalizedName, normalizeName, _cache: cache }
