// Reading and writing one sign-in's watch state, per provider, in the shape
// plan.js compares (see the top of plan.js). Every write returns an undo
// record that puts back exactly what it changed and nothing else, and what
// didn't land, by title key: `failed`, `missed` (not on that side, or with
// `refused` there but it couldn't be updated; nothing was written, or with
// `partly` only older episodes), `skipped` (nothing was written and there
// is nothing to say about it), `unlisted` (finished episodes that side
// doesn't list, left out of what was written: [{ key, ep }]) and `unstopped`
// (its stopping point was left out of what was written).
//
// - Stremio: one library item per title. Finished episodes live in the
//   item's packed watched field (stremioWatched.js), against the show's
//   episode list from Cinemeta; a resume point is the item's position.
// - Nuvio: per profile - watched_items (with the date), watch_progress and
//   library_items, each an upsert or a delete by key.
//   On both, a title marked finished loses the resume point it had, or it
//   would stay in Continue Watching - unless they went back to it since.
// - Jellyfin, AIOStreams, AIOMetadata: the server's own played marks (with
//   the date) and resume positions, per household profile.

const { orderVideos, readWatched, writeWatched, parseField } = require('./stremioWatched')
const { epKey, furthest, detailOf } = require('./plan')
const { mapLimit } = require('../mapLimit')
const { airedAt } = require('../dateUtils')
const { UP_NEXT_MS } = require('../../providers/jellyfin')

const FINISHED = 0.9
const msOf = (v) => {
  if (v == null || v === '') return 0
  const n = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(n) ? n : 0
}
const posterFor = (id) => (/^tt\d+$/.test(id || '') ? `https://images.metahub.space/poster/medium/${id}/img` : null)
// A Stremio video id that names an episode without a season: kitsu:9:4, never tt123:1:2.
const flatVideoId = (id, vid) => !/^tt\d+$/.test(id) && vid.startsWith(`${id}:`) && !vid.slice(id.length + 1).includes(':')
// Kitsu gives a show one season, and the Kitsu addon names its episodes
// that way: kitsu:<show>:<episode>. Under mal:, anilist: and anidb: it hands
// out the show's Kitsu id instead, so those have no form that can be told
// from the id; tmdb: and tvdb: shows name a season.
const KITSU_SHOW = /^kitsu:\d+$/
// Kitsu, MyAnimeList, AniList and AniDB each list one season of a show as an
// entry of its own, and an addon may name such a show's episodes by another
// of the four: AIOMetadata gives a MyAnimeList show Kitsu episode ids
// (mal:123 at kitsu:456:7) unless it is set otherwise. That is episode 7 of
// the one season, not season 456. Returns the id the episodes go by
// ('kitsu:456'), or null when the episode id is no such thing.
const ANIME_ENTRY = /^(?:kitsu|mal|anilist|anidb):\d+$/
const otherEntry = (id, vid) => {
  if (!ANIME_ENTRY.test(id) || vid.startsWith(`${id}:`)) return null
  const at = vid.lastIndexOf(':')
  return at > 0 && /^\d+$/.test(vid.slice(at + 1)) && ANIME_ENTRY.test(vid.slice(0, at)) ? vid.slice(0, at) : null
}

// Cinemeta's episode list for a show, as Stremio numbers it.
const CINEMETA = 'https://v3-cinemeta.strem.io'
const videoCache = new Map()
const VIDEO_TTL = 6 * 60 * 60 * 1000
const MISS_TTL = 10 * 60 * 1000
const DOWN_TTL = 60 * 1000
// Answers that say a server is out, not that it refuses this one thing.
const OUTAGE = new Set([401, 403, 408, 429, 502, 503, 504])
/** `need`: episodes the caller is about to look for in the list. */
async function showVideos(id, fetchImpl = fetch, need = []) {
  if (!/^tt\d+$/.test(id || '')) return null
  const hit = videoCache.get(id)
  // A list that lacks an episode in `need` may be from before it came out.
  const lacks = !!hit?.ids && need.some((v) => v && !hit.ids.includes(v))
  // No such show at all is asked again after a few minutes, and so is
  // Cinemeta being down when no episode is waited for. One that is waited
  // for, or that the list lacks, is asked again by the next Keep in step pass.
  const waited = need.some(Boolean)
  if (hit && Date.now() - hit.at < (hit.ids && !lacks ? VIDEO_TTL : (hit.none && !hit.ids) || !waited ? MISS_TTL : DOWN_TTL)) return hit.ids
  let ids = null
  let released = null
  let none = false // Cinemeta answered: it has no episodes for this id
  let refused = false // it answered with an error that says nothing about being out
  try {
    const res = await fetchImpl(`${CINEMETA}/meta/series/${id}.json`, { signal: AbortSignal.timeout(10000) })
    if (res.ok) {
      const videos = (await res.json())?.meta?.videos
      if (Array.isArray(videos) && videos.length) {
        ids = orderVideos(videos)
        released = new Map(videos.map((v) => [String(v?.id), msOf(v?.released)]))
      } else none = true
    } else {
      none = res.status === 404
      refused = !none && !OUTAGE.has(res.status)
    }
  } catch (e) {
    ids = null
    // An answer that isn't a list at all is an error of its own, not an outage.
    refused = e instanceof SyntaxError
  }
  // Asked again and not answered: the list it had still stands, for the
  // episodes in it. `stale`: the wanted one may be out there by now.
  const stale = !ids && lacks && !none
  if (!ids && lacks) ({ ids, released } = hit)
  if (videoCache.size > 3000) videoCache.delete(videoCache.keys().next().value)
  videoCache.set(id, { at: Date.now(), ids, released, none, refused, stale })
  return ids
}

/** After showVideos() gave null: whether there is no list at all, or it just couldn't be fetched. */
const hasNoVideos = (id) => !/^tt\d+$/.test(id || '') || videoCache.get(id)?.none === true

/** The next episode they haven't seen that is already out, or null. */
function nextUnseen(showId, videoId, seen, ids, now) {
  const released = videoCache.get(showId)?.released
  for (let i = ids.indexOf(videoId) + 1; i > 0 && i < ids.length; i++) {
    if ((released?.get(ids[i]) || 0) > now) return null
    if (!seen.has(ids[i])) return ids[i]
  }
  return null
}

// Stremio lists a show while its position is above 0. Once the episode it
// points at is watched, it moves on as Stremio's own apps do (stremio-core's
// advance_to_video): the next episode at position 1, or 0 when there is none.
function moveOn(st, showId, seen, ids, now) {
  const next = nextUnseen(showId, st.video_id, seen, ids, now)
  if (!next) { st.timeOffset = 0; return }
  const [season, episode] = next.split(':').slice(-2).map(Number)
  st.video_id = next
  st.season = season
  st.episode = episode
  st.overallTimeWatched = (Number(st.overallTimeWatched) || 0) + (Number(st.timeWatched) || 0)
  st.timeWatched = 0
  st.flaggedWatched = 0
  st.timeOffset = 1
}

// Undo leaves alone anything that changed after the copy - they watched it
// for real since. A date this much past the copy's own counts as a change
// (servers stamp writes a moment after they're sent).
const CHANGED_SLACK_MS = 2 * 60 * 1000
const changedSince = (currentAt, copiedAt) => msOf(currentAt) > msOf(copiedAt) + CHANGED_SLACK_MS

// Stremio orders Continue Watching by an item's _mtime, and its devices take
// the server's copy of an item only when that _mtime is a whole second or more
// past their own. So a copy is stamped with when the title was really watched:
// it then sits where it would had it been watched in Stremio, not in front of
// everything played there since. It is never stamped earlier than a second
// past the item already there, or every device holding that one would keep
// its own and write it back over the copy.
function stremioStamp(there, watchedAt, now) {
  const held = msOf(there?._mtime)
  const least = held ? (Math.floor(held / 1000) + 1) * 1000 : 0
  return new Date(Math.max(Math.min(watchedAt || 0, now), least) || now).toISOString()
}

function blankTitle(id, type, name, poster) {
  return { id, type, name: name || null, poster: poster || posterFor(id), watchedAt: null, episodes: new Map(), resume: null, inLibrary: false, lastActivity: 0 }
}
function touch(t, at) {
  if (at && at > t.lastActivity) t.lastActivity = at
}

// ---------------------------------------------------------------- Stremio

// A special is not among what Stremio's and Nuvio's read() keep of a show,
// so the plan can't tell that one is finished on the place it writes to.
// Each of those readers notes the specials its place has finished
// (`specials`: title id -> Map of 's:e' -> when), and a stopping point from
// elsewhere never goes onto one of those: started in one app and finished in
// another, it would come back partway.
const noteSpecial = (specials, id, s, e, at) => {
  if (!specials.has(id)) specials.set(id, new Map())
  const of = specials.get(id)
  of.set(epKey(s, e), Math.max(of.get(epKey(s, e)) || 0, at || 0))
}
/** When this place had a special finished (0: no date), or null when it hasn't. */
const specialDoneAt = (read, id, season, episode) => read.specials?.get(id)?.get(epKey(season, episode)) ?? null
const finishedSpecial = (read, item, r) => item.type === 'series' && r?.season != null && r.season <= 0 && specialDoneAt(read, item.id, r.season, r.episode) != null
/**
 * The specials someone is partway into on a place, for Keep in step, which
 * finishes one there once another place has it finished (keepInStep.js):
 * [{ key, id, name, season, episode, at }]. Stremio and Nuvio hold them in
 * `state`; a Jellyfin-type read, which keeps specials out of it, in `started`.
 */
function specialStops(read) {
  const out = []
  for (const [key, t] of read.state || []) {
    if (!t.id || t.type !== 'series') continue
    for (const r of [...(read.started?.get(key) || []), ...(t.stops || (t.resume ? [t.resume] : []))]) {
      if (Number.isInteger(r.season) && Number.isInteger(r.episode) && r.season <= 0) out.push({ key, id: t.id, name: t.name || null, season: r.season, episode: r.episode, at: r.at || 0 })
    }
  }
  return out
}
// What a writer goes by: the title's changes, without such a stopping point.
const changesOf = (read, item) => (finishedSpecial(read, item, item.changes.resume) ? { ...item.changes, resume: null } : item.changes)
// Stremio has one state per show, so a whole-show mark there takes the place
// they stopped at with it. A stopping point from before the mark must not
// bring it back. (Nuvio holds the two side by side, and only gets the mark
// once: left out there, the stopping point would just follow a pass later.)
const stremioChanges = (read, item) => {
  const c = changesOf(read, item)
  const old = item.type === 'series' && c.resume?.at && c.markWatched?.at && c.resume.at <= c.markWatched.at
  return old ? { ...c, resume: null } : c
}
// A stopping point and nothing else: left on a finished special, nothing is written.
const onlyResume = (c) => !!c.resume && !c.markWatched && !c.addLibrary && !c.addEpisodes?.length && !c.endResume?.length
// A title that copies without its stopping point: its card on the Copy page
// must not name one that won't arrive.
const unnameStop = (item, c) => { if (item.changes.resume && !c.resume) item.detail = detailOf(c) }
// What such a place has of that special, for the Copy page.
const asFinished = (r) => ({ type: 'series', episodes: new Map([[epKey(r.season, r.episode), 0]]), resume: null })

// A show Stremio counts as watched, with nothing to continue or carried on
// with since `markAt`: just as a whole-show mark from then would leave it.
// Stremio takes flaggedWatched off when they open another episode, so it says
// nothing about a show they are partway into.
const countedWatched = (st, markAt) => (Number(st?.timesWatched) || 0) > 0 &&
  (Number(st?.timeOffset) > 0 ? msOf(st.lastWatched) >= markAt : (Number(st?.flaggedWatched) || 0) > 0)

const stremio = {
  async read(provider, _profile, deps = {}) {
    const items = await provider.getLibrary()
    const state = new Map()
    const raw = new Map()
    // Held as another kind (Stremio keeps a live channel as "tv"): nothing is
    // read from one, and write() leaves it as it is.
    const other = new Set()
    const specials = new Map()
    // Anime this place names without a season: show id -> the id its episodes
    // go by ('kitsu:9' for kitsu:9:4), for misread() on the other places.
    const seasonless = new Map()
    const series = []
    for (const it of Array.isArray(items) ? items : []) {
      const id = it?._id
      if (!id) continue
      if (it.type !== 'movie' && it.type !== 'series') {
        // All undo() leaves of an item a copy made is type "other", out of
        // the library: that one a later copy writes over.
        if (it.type !== 'other' || it.removed !== true || it.temp === true) other.add(id)
        continue
      }
      raw.set(id, it)
      const st = it.state || {}
      const t = blankTitle(id, it.type, it.name, it.poster)
      t.inLibrary = it.removed !== true && it.temp !== true
      const at = msOf(st.lastWatched)
      touch(t, at)
      // Position 1 is Stremio's "up next", not somewhere they stopped.
      const pos = Number(st.timeOffset) > 1 ? Number(st.timeOffset) : 0
      const dur = Number(st.duration) || 0
      if (it.type === 'movie') {
        if ((Number(st.timesWatched) || 0) > 0 || (Number(st.flaggedWatched) || 0) > 0) t.watchedAt = at || 0
        else if (pos > 0 && !(dur > 0 && pos >= dur * FINISHED)) t.resume = { position: pos, duration: dur, at }
      } else {
        if (st.watched) series.push(t)
        // tt123:1:2; an id without seasons (kitsu:9:4) is show:episode, and so
        // is one that goes by another id for the show (mal:7 at kitsu:9:4).
        const vid = String(st.video_id || '')
        const v = vid.split(':')
        const one = flatVideoId(id, vid) || otherEntry(id, vid)
        const season = one ? 1 : Number(v[v.length - 2])
        const episode = Number(v[v.length - 1])
        if (one && ANIME_ENTRY.test(id)) seasonless.set(id, vid.slice(0, vid.lastIndexOf(':')))
        if (pos > 0 && Number.isInteger(season) && Number.isInteger(episode) && !(dur > 0 && pos >= dur * FINISHED)) {
          t.resume = { season, episode, position: pos, duration: dur, at }
        }
      }
      if (t.inLibrary || t.watchedAt != null || t.resume || it.type === 'series') state.set(id, t)
    }
    await mapLimit(series, 6, async (t) => {
      // Watched since the list was fetched: it may be from before that episode
      // came out. So may the list of one a Keep in step pass is about to look
      // at (deps.since): asked for again when it lacks what they last watched.
      const hit = videoCache.get(t.id)
      const older = hit && (hit.stale || t.lastActivity > hit.at || (deps.since != null && t.lastActivity >= deps.since))
      const ids = await showVideos(t.id, deps.fetch, older ? [parseField(raw.get(t.id).state.watched)?.anchor] : [])
      if (!ids) return
      const at = t.lastActivity || 0
      for (const vid of readWatched(raw.get(t.id).state.watched, ids)) {
        const parts = vid.split(':')
        const s = Number(parts[parts.length - 2])
        const e = Number(parts[parts.length - 1])
        if (!Number.isInteger(s) || !Number.isInteger(e)) continue
        if (s > 0) t.episodes.set(epKey(s, e), at)
        else noteSpecial(specials, t.id, s, e, at)
      }
    })
    for (const [id, t] of state) if (t.type === 'series' && !t.episodes.size && !t.resume && !t.inLibrary) state.delete(id)
    return { state, raw, other, specials, seasonless }
  },

  // Up to 1.117.0 an episode id without a season (kitsu:9:4, or mal:7 at
  // kitsu:9:4) was read as an episode of season 9 and written to the other
  // places as that: an episode no show has, further along than any real one,
  // so nothing of the show moved there again. What this place holds of that
  // reading for `shows` ([{ id, season, as }], misreadBy below): the
  // item exactly as write() made it, <id>:<season>:<episode>, with the
  // episode id it should have had.
  misread(read, shows) {
    const out = []
    for (const s of shows) {
      const it = read.raw?.get(s.id)
      const head = `${s.id}:${s.season}:`
      const vid = String(it?.state?.video_id || '')
      const episode = it?.type === 'series' && vid.startsWith(head) ? vid.slice(head.length) : ''
      if (/^\d+$/.test(episode)) out.push({ id: s.id, videoId: `${s.as}:${episode}` })
    }
    return out
  },

  // Puts those right: the same item, as far into the same episode, under the
  // episode id Stremio's apps look for. Stamped a second past the one there:
  // every device takes it, and the show stays where it was in Continue Watching.
  async reseason(provider, read, found, deps = {}) {
    const puts = found.map((f) => {
      const next = JSON.parse(JSON.stringify(read.raw.get(f.id)))
      Object.assign(next.state, { video_id: f.videoId, season: 1 })
      next._mtime = stremioStamp(next, 0, deps.now || Date.now())
      return next
    })
    for (let i = 0; i < puts.length; i += 50) await provider.addLibraryItem(puts.slice(i, i + 50))
    return { own: puts.map((p) => ({ id: p._id, mtime: p._mtime })) }
  },

  // A title write() would leave exactly as it is, told from what was read:
  // the Copy page lists one as "will copy" only when it will. Returns
  // { outcome: 'there' | 'further', has } with what Stremio has of it,
  // { outcome: 'none' } for one Stremio has no way to take, or null when it
  // copies.
  kept(_provider, read, item, deps = {}) {
    if (read.other?.has(item.id)) return { outcome: 'none' }
    const { resume } = item.changes
    if (onlyResume(item.changes) && finishedSpecial(read, item, resume)) return { outcome: 'further', has: asFinished(resume) }
    const c = stremioChanges(read, item)
    unnameStop(item, c)
    if (item.type !== 'series' || !c.markWatched || c.resume || c.addLibrary || c.addEpisodes?.length) return null
    const st = read.raw.get(item.id)?.state
    if (!countedWatched(st, c.markWatched.at || deps.now || Date.now())) return null
    return { outcome: 'there', has: { type: 'series', watchedAt: msOf(st.lastWatched) || 0, episodes: new Map(), resume: read.state?.get(item.key)?.resume || null } }
  },

  async write(provider, read, items, deps = {}) {
    const now = deps.now || Date.now()
    const undo = []
    const changes = []
    const failed = []
    const missed = []
    const skipped = []
    const unlisted = []
    const unstopped = []
    for (const item of items) {
      const c = stremioChanges(read, item)
      if (item.changes.resume && !c.resume) unstopped.push(item.key)
      // A new item under an id Stremio holds as another kind would take its
      // place: their channel gone from the library, and a show where it was.
      if (read.other?.has(item.id)) { skipped.push(item.key); continue }
      const before = read.raw.get(item.id) || null
      const next = before ? JSON.parse(JSON.stringify(before)) : {
        _id: item.id, name: item.name || '', type: item.type, poster: item.poster || '', posterShape: 'poster',
        removed: true, temp: false, _ctime: new Date(now).toISOString(),
        state: { lastWatched: null, timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false },
        behaviorHints: { defaultVideoId: item.type === 'movie' ? item.id : null, featuredVideoId: null, hasScheduledVideos: false },
      }
      const st = next.state = next.state || {}
      let newest = msOf(st.lastWatched)
      // When what this copy brings was really watched: the item's stamp.
      let watchedAt = 0
      let wrote = false
      let noList = null // why there is no episode list to go by: 'none' | 'down' | 'unread'
      let absent = false // the newest finished episode isn't in Stremio's list
      // A show marked watched as a whole has no form of its own in Stremio: it
      // is counted as watched and leaves Continue Watching. Read back, that
      // can't be told from an episode finished in Stremio, so the mark is
      // planned again for as long as a pass looks back to it. A show that is
      // as the mark leaves it is not written again, and one they went back to
      // since keeps its place.
      const markAt = c.markWatched ? c.markWatched.at || now : 0
      const marked = !!c.markWatched && item.type === 'series' && countedWatched(st, markAt)
      if (c.markWatched && !marked) {
        st.timesWatched = Math.max(1, Number(st.timesWatched) || 0)
        st.flaggedWatched = 1
        st.timeOffset = 0
        newest = Math.max(newest, markAt)
        watchedAt = Math.max(watchedAt, markAt)
        wrote = true
      }
      if (c.addEpisodes?.length || (c.endResume && item.type === 'series')) {
        const last = c.addEpisodes?.[c.addEpisodes.length - 1]
        const lastId = last && `${item.id}:${last.season}:${last.episode}`
        const marks = parseField(st.watched)
        // A field with nothing marked in it has nothing to lose.
        const anchor = marks?.bytes.some(Boolean) ? marks.anchor : null
        // Asked again when the list lacks the newest one, or the one Stremio's own marks hang on.
        const ids = await showVideos(item.id, deps.fetch, [lastId, anchor])
        const stale = videoCache.get(item.id)?.stale === true
        if (!ids) {
          noList = hasNoVideos(item.id) ? 'none' : 'down'
        } else if (anchor && !ids.includes(anchor)) {
          // Its own marks can't be read off a list without the episode they
          // hang on: adding to them now would wipe them.
          noList = stale ? 'down' : 'unread'
        } else {
          const set = readWatched(st.watched, ids)
          const size = set.size
          const stoppedAt = msOf(st.lastWatched)
          let finishedAt = 0
          for (const e of c.addEpisodes || []) {
            const vid = `${item.id}:${e.season}:${e.episode}`
            if (ids.includes(vid)) { set.add(vid); newest = Math.max(newest, e.at || 0); watchedAt = Math.max(watchedAt, e.at || 0); finishedAt = Math.max(finishedAt, e.at || now) }
            else unlisted.push({ key: item.key, ep: epKey(e.season, e.episode) })
          }
          absent = !!last && !ids.includes(lastId)
          // Not answered when asked again: the older ones go now, that one is tried again.
          if (absent && stale) noList = 'down'
          if (set.size > size) { st.watched = writeWatched(set, ids); wrote = true }
          if (Number(st.timeOffset) > 0 && set.has(st.video_id) && (c.endResume || st.timeOffset === 1 || finishedAt >= stoppedAt)) {
            moveOn(st, item.id, set, ids, now)
            wrote = true
          }
        }
      } else if (c.endResume) {
        st.timeOffset = 0
        wrote = true
      }
      if (c.resume) {
        const r = c.resume
        st.timeOffset = r.position
        st.duration = r.duration || st.duration || 0
        if (item.type === 'series') {
          // An item that names its episodes without a season keeps doing so in
          // season 1, under the id they go by (its own, or another one for
          // the show). One with no episode id of its own yet (new to Stremio,
          // or never started there) gets the one Stremio's apps look for.
          const own = String(before?.state?.video_id || '')
          const entry = r.season === 1 ? otherEntry(item.id, own) : null
          const flat = r.season === 1 && (own ? flatVideoId(item.id, own) : KITSU_SHOW.test(item.id))
          st.video_id = entry ? `${entry}:${r.episode}` : flat ? `${item.id}:${r.episode}` : `${item.id}:${r.season}:${r.episode}`
          st.season = r.season
          st.episode = r.episode
        } else st.video_id = item.id
        newest = Math.max(newest, r.at || now)
        watchedAt = Math.max(watchedAt, r.at || now)
        next.temp = next.removed ? true : next.temp
        wrote = true
      }
      if (c.addLibrary) {
        next.removed = false
        next.temp = false
        // Added to the library with nothing watched: added now, as in the app.
        if (!watchedAt) watchedAt = now
        wrote = true
      }
      const reason = 'Stremio has no episode list for this show'
      const there = read.state?.get(item.key)
      // Not fetched: counted as failed even with a resume point written, so it
      // isn't listed as moved; the next passes plan the finished episode again
      // by themselves. `unreachable`: Cinemeta didn't answer, rather than
      // answering with an error of its own. `held`: Stremio has the show.
      // `quiet`: nothing to say if it never arrives, a resume point carried the show on.
      if (noList === 'down') failed.push({ key: item.key, reason, stage: 'find', unreachable: videoCache.get(item.id)?.refused !== true, held: !!before, quiet: !!c.resume || !newestMissed(c, there) })
      // No list, and no resume point that carried the show on either.
      else if (noList && !c.resume) {
        const unread = noList === 'unread'
        failed.push({ key: item.key, reason: unread ? 'Stremio’s watched marks for this show could not be read' : reason })
        // One it holds wasn't "not found": it couldn't be updated.
        if (newestMissed(c, there)) missed.push({ key: item.key, ...(unread || before ? { refused: true } : {}) }); else skipped.push(item.key)
      } else {
        // The newest finished episode isn't in Stremio's list (not out there
        // yet, or numbered differently): said, like a title it doesn't have.
        const gone = absent && !c.resume && newestMissed(c, there)
        if (gone) missed.push({ key: item.key, ...gone, partly: wrote })
        else if (!wrote) skipped.push(item.key)
      }
      if (!wrote) continue
      if (newest) st.lastWatched = new Date(newest).toISOString()
      next._mtime = stremioStamp(before, watchedAt, now)
      changes.push(next)
      undo.push({ id: item.id, before, mtime: next._mtime })
    }
    for (let i = 0; i < changes.length; i += 50) await provider.addLibraryItem(changes.slice(i, i + 50))
    return { undo: { kind: 'stremio', items: undo }, written: undo.length, failed, missed, skipped, unlisted, unstopped, own: undo.map((u) => ({ id: u.id, mtime: u.mtime })) }
  },

  // Back to exactly how each item was - unless it has changed since the copy
  // (they watched something), in which case it is left alone.
  async undo(provider, record, deps = {}) {
    const now = deps.now || Date.now()
    const library = await provider.getLibrary()
    const current = new Map((Array.isArray(library) ? library : []).map((it) => [it._id, it]))
    const puts = []
    let kept = 0
    for (const u of record.items || []) {
      const cur = current.get(u.id)
      if (cur && cur._mtime !== u.mtime) { kept++; continue }
      // Stremio has no delete, so an item the copy created can't go away.
      // It becomes type "other" instead - the type every Stremio app skips:
      // never listed, never in Continue Watching, never even synced to a
      // device. Copying the title again later writes a fresh item over it
      // (the reader only takes movies and shows).
      // One second past the copy's stamp: enough for every device to take it,
      // and the title stays where it was, not at the front.
      const stamp = stremioStamp(cur, 0, now)
      const back = u.before
        ? { ...u.before, _mtime: stamp }
        : { _id: u.id, name: cur?.name || '', type: 'other', poster: '', posterShape: 'poster', removed: true, temp: false, _ctime: cur?._ctime || new Date(now).toISOString(), _mtime: stamp, state: { lastWatched: null, timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: null, watched: null, noNotif: false }, behaviorHints: { defaultVideoId: null, featuredVideoId: null, hasScheduledVideos: false } }
      puts.push(back)
    }
    for (let i = 0; i < puts.length; i += 50) await provider.addLibraryItem(puts.slice(i, i + 50))
    return { restored: puts.length, kept }
  },
}

// ---------------------------------------------------------------- Nuvio

function nuvioId(row) {
  const cid = String(row?.content_id || '')
  if ((cid === 'tmdb' || cid === 'kitsu') && /^\d+$/.test(String(row.video_id || ''))) return `${cid}:${row.video_id}`
  return cid || null
}
const nuvioType = (t) => (String(t || '').toLowerCase() === 'movie' ? 'movie' : 'series')

const nuvio = {
  async read(provider, profile) {
    const profileId = Number(profile) || 1
    const ws = await provider.getWatchState(profileId)
    const state = new Map()
    const specials = new Map()
    const get = (id, type, name, poster) => {
      let t = state.get(id)
      if (!t) { t = blankTitle(id, type, name, poster); state.set(id, t) }
      if (!t.name && name) t.name = name
      if (poster && !t.poster) t.poster = poster
      return t
    }
    for (const w of ws.watched) {
      const id = nuvioId(w)
      if (!id) continue
      const at = msOf(w.watched_at)
      const isEp = w.season != null && w.episode != null
      const t = get(id, isEp ? 'series' : nuvioType(w.content_type), w.title)
      if (!isEp) t.watchedAt = at
      else if (Number(w.season) > 0) t.episodes.set(epKey(Number(w.season), Number(w.episode)), at)
      else if (Number.isInteger(Number(w.season)) && Number.isInteger(Number(w.episode))) noteSpecial(specials, id, Number(w.season), Number(w.episode), at)
      touch(t, at)
    }
    for (const p of ws.progress) {
      const id = nuvioId(p)
      if (!id) continue
      const at = msOf(p.last_watched)
      const pos = Number(p.position) || 0
      const dur = Number(p.duration) || 0
      const isEp = p.season != null && p.episode != null
      const t = get(id, isEp ? 'series' : nuvioType(p.content_type))
      touch(t, at)
      if (pos <= 0 || (dur > 0 && pos >= dur * FINISHED)) continue
      const r = isEp ? { season: Number(p.season), episode: Number(p.episode), position: pos, duration: dur, at } : { position: pos, duration: dur, at }
      if (!t.resume || (r.at || 0) > (t.resume.at || 0)) t.resume = r
      ;(t.stops = t.stops || []).push(r) // one per episode here, not one per show
    }
    for (const l of ws.library) {
      const id = l.content_id
      if (!id) continue
      const t = get(id, nuvioType(l.content_type), l.name, l.poster)
      t.inLibrary = true
      touch(t, msOf(l.added_at))
    }
    return {
      state, profileId, specials,
      library: new Map(ws.library.map((l) => [l.content_id, l])),
      progress: new Map(ws.progress.filter((p) => p.progress_key).map((p) => [p.progress_key, p])),
    }
  },

  // What this profile holds of the reading stremio.misread() describes: the
  // rows write() made of such a stopping point, each exactly as it made them.
  misread(read, shows) {
    const out = []
    for (const [key, row] of read.progress || []) {
      const s = shows.find((x) => x.id === row.content_id && x.season === Number(row.season))
      if (s && key === `${s.id}_s${s.season}e${row.episode}` && row.video_id === `${s.id}:${s.season}:${row.episode}`) out.push(row)
    }
    return out
  },

  // Puts those right: each becomes the row of that episode in season 1, as
  // far in and dated as it was, unless the episode has a row of its own or is
  // finished here; then the wrong rows go. In that order: Nuvio refuses a
  // resume point older than a removal.
  async reseason(provider, read, found, deps = {}) {
    const put = []
    for (const row of found) {
      const episode = Number(row.episode)
      const key = `${row.content_id}_s1e${episode}`
      if (read.progress.has(key) || read.state.get(row.content_id)?.episodes.has(epKey(1, episode))) continue
      put.push({
        content_id: row.content_id, content_type: 'series', video_id: `${row.content_id}:1:${episode}`, season: 1, episode,
        position: Math.round(Number(row.position) || 0), duration: Math.round(Number(row.duration) || 0),
        last_watched: msOf(row.last_watched) || deps.now || Date.now(), progress_key: key,
      })
    }
    // The newest last: it is the one the tracker goes by (own, below).
    put.sort((a, b) => a.last_watched - b.last_watched)
    const gone = found.map((row) => row.progress_key)
    for (let i = 0; i < put.length; i += 200) await provider.pushWatchProgress(read.profileId, put.slice(i, i + 200))
    for (let i = 0; i < gone.length; i += 200) await provider.deleteWatchProgress(read.profileId, gone.slice(i, i + 200))
    return { own: put.map((p) => ({ id: p.content_id, lastWatched: p.last_watched, position: p.position })) }
  },

  // A title write() would leave exactly as it is, for the Copy page (see
  // stremio.kept): a stopping point for a special finished here.
  kept(_provider, read, item) {
    const { resume } = item.changes
    if (onlyResume(item.changes) && finishedSpecial(read, item, resume)) return { outcome: 'further', has: asFinished(resume) }
    unnameStop(item, changesOf(read, item))
    return null
  },

  async write(provider, read, items, deps = {}) {
    const now = deps.now || Date.now()
    const profileId = read.profileId
    const watched = []
    const progress = []
    const library = []
    const skipped = [] // nothing written, and nothing to say
    const unstopped = []
    const ended = [] // resume points of what is now finished
    // at: when the copy ran - undo leaves alone what changed after it.
    // progress holds what each resume point was before (null: there was none).
    const undo = { kind: 'nuvio', profileId, at: now, watched: [], progress: [], library: [] }
    for (const item of items) {
      const c = changesOf(read, item)
      if (!c.resume && onlyResume(item.changes)) { skipped.push(item.key); continue }
      if (item.changes.resume && !c.resume) unstopped.push(item.key)
      const ctype = item.type === 'movie' ? 'movie' : 'series'
      const endResume = (season, episode, at) => {
        for (const [key, row] of read.progress || []) {
          if (nuvioId(row) !== item.id || (row.season ?? null) !== season || (row.episode ?? null) !== episode || msOf(row.last_watched) > at) continue
          ended.push(key)
          undo.progress.push({ key, before: { ...row } })
        }
      }
      for (const r of c.endResume || []) endResume(r.season ?? null, r.episode ?? null, r.at)
      if (c.markWatched) {
        watched.push({ content_id: item.id, content_type: ctype, title: item.name || '', season: null, episode: null, watched_at: c.markWatched.at || now })
        undo.watched.push({ content_id: item.id, at: c.markWatched.at || now })
        endResume(null, null, c.markWatched.at || now)
      }
      for (const e of c.addEpisodes || []) {
        watched.push({ content_id: item.id, content_type: ctype, title: item.name || '', season: e.season, episode: e.episode, watched_at: e.at || now })
        undo.watched.push({ content_id: item.id, season: e.season, episode: e.episode, at: e.at || now })
        endResume(e.season, e.episode, e.at || now)
      }
      if (c.resume) {
        const r = c.resume
        const isEp = item.type === 'series'
        const key = isEp ? `${item.id}_s${r.season}e${r.episode}` : item.id
        progress.push({
          content_id: item.id, content_type: ctype, video_id: isEp ? `${item.id}:${r.season}:${r.episode}` : item.id,
          season: isEp ? r.season : null, episode: isEp ? r.episode : null,
          position: Math.round(r.position), duration: Math.round(r.duration || 0), last_watched: r.at || now, progress_key: key,
        })
        const was = read.progress?.get(key) || null
        undo.progress.push({ key, before: was ? { ...was } : null })
      }
      if (c.addLibrary) {
        library.push({ content_id: item.id, content_type: ctype, name: item.name || '', poster: item.poster || null, poster_shape: 'POSTER', added_at: now })
        undo.library.push({ content_id: item.id, content_type: ctype })
      }
    }
    // What the tracker could read as playing: each resume point as written.
    const own = progress.map((p) => ({ id: p.content_id, lastWatched: p.last_watched, position: p.position }))
    for (let i = 0; i < ended.length; i += 200) await provider.deleteWatchProgress(profileId, ended.slice(i, i + 200))
    for (let i = 0; i < watched.length; i += 500) await provider.pushWatchedItems(profileId, watched.slice(i, i + 500))
    for (let i = 0; i < progress.length; i += 200) await provider.pushWatchProgress(profileId, progress.slice(i, i + 200))
    // Nuvio quietly refuses a resume point older than the last time that
    // entry was removed (so a dismissed Continue Watching item stays gone) -
    // which is also what an earlier Undo leaves behind. Whatever it refused is
    // sent again dated now: the copy was asked for, so it should land.
    if (progress.length) {
      const landed = new Set(((await provider.getWatchState(profileId).catch(() => null))?.progress || []).map((p) => p.progress_key))
      const refused = progress.filter((p) => !landed.has(p.progress_key)).map((p) => ({ ...p, last_watched: now }))
      for (const p of refused) { const o = own.find((x) => x.id === p.content_id && x.position === p.position); if (o) o.lastWatched = now }
      for (let i = 0; i < refused.length; i += 200) await provider.pushWatchProgress(profileId, refused.slice(i, i + 200))
    }
    for (let i = 0; i < library.length; i += 200) await provider.pushLibraryItems(profileId, library.slice(i, i + 200))
    undo.at = deps.now || Date.now()
    return { undo, written: items.length - skipped.length, failed: [], missed: [], skipped, unstopped, own }
  },

  // Takes back what the copy wrote - except what they've watched since (a
  // newer date than the copy's), and a resume point that was there before
  // goes back to where it was instead of disappearing.
  async undo(provider, record) {
    const p = record.profileId
    const now = typeof provider.getWatchState === 'function' ? await provider.getWatchState(p).catch(() => null) : null
    const wKey = (w) => `${w.content_id}|${w.season ?? ''}|${w.episode ?? ''}`
    const watchedNow = new Map((now?.watched || []).map((w) => [wKey(w), w]))
    const progressNow = new Map((now?.progress || []).map((r) => [r.progress_key, r]))
    let kept = 0
    const watched = []
    for (const w of record.watched) {
      const cur = watchedNow.get(wKey(w))
      if (cur && w.at != null && changedSince(cur.watched_at, Math.max(msOf(w.at), msOf(record.at)))) { kept++; continue }
      watched.push({ content_id: w.content_id, ...(w.season != null ? { season: w.season, episode: w.episode } : {}) })
    }
    const drop = []
    const putBack = []
    for (const entry of record.progress) {
      // Records from before this change hold just the key.
      const { key, before } = typeof entry === 'string' ? { key: entry, before: null } : entry
      const cur = progressNow.get(key)
      if (cur && record.at != null && changedSince(cur.last_watched, record.at)) { kept++; continue }
      if (before) putBack.push({ ...before, last_watched: Date.now() })
      else drop.push(key)
    }
    for (let i = 0; i < watched.length; i += 500) await provider.deleteWatchedItems(p, watched.slice(i, i + 500))
    for (let i = 0; i < drop.length; i += 200) await provider.deleteWatchProgress(p, drop.slice(i, i + 200))
    for (let i = 0; i < putBack.length; i += 200) await provider.pushWatchProgress(p, putBack.slice(i, i + 200))
    for (let i = 0; i < record.library.length; i += 200) await provider.deleteLibraryItems(p, record.library.slice(i, i + 200))
    return { restored: watched.length + drop.length + putBack.length + record.library.length, kept }
  },
}

// ---------------------------------------------------------------- Jellyfin

// AIOStreams ignores a date on "mark played" but keeps one on a playback
// stop - a dated stop at the very end is "finished then". AIOMetadata keeps
// the date sent with "mark played" from 4.0 (older ones show today, and a
// stop at the end stays a resume point there), so it is simply marked
// played, dated - as is a real Jellyfin.
async function markPlayedOn(provider, itemId, at, profile = null) {
  if (provider.serverKind === 'aiostreams' && at && typeof provider.runtimeMs === 'function') {
    const runtime = await provider.runtimeMs(itemId, profile).catch(() => 0)
    if (runtime > 0) return provider.setPosition(itemId, runtime, profile, at)
  }
  return provider.setPlayedAt(itemId, at, profile)
}

// "Next episode in Continue Watching" (Keep in step, a switch per person).
// These servers list a show there only while one of its episodes is started,
// so the episode after the ones just finished is started one second in
// (UP_NEXT_MS): what playing a second of it does. It is the next one in order
// they haven't seen, as on Stremio (moveOn, above), and only one that is out;
// one they started or finished is never touched. A show has one such start at
// a time: an earlier one nobody played is taken off.
// Returns the episode started, or null.
async function startNext(provider, read, item, eps, { profile, timeZone, now, fetchImpl }) {
  const added = item.changes.addEpisodes
  const order = eps.filter((e) => e.season > 0 && !e.missing).sort((a, b) => a.season - b.season || a.episode - b.episode)
  const finished = new Set(added.map((e) => epKey(e.season, e.episode)))
  let last = -1
  order.forEach((e, i) => { if (finished.has(epKey(e.season, e.episode))) last = i })
  if (last < 0) return null
  // What the server held before this copy: 0 finished, above 0 a position.
  const was = (e) => read.positions?.get(e.itemId)
  const ours = (e) => was(e) > 0 && was(e) <= UP_NEXT_MS
  let next = null
  for (const e of order.slice(last + 1)) {
    if (finished.has(epKey(e.season, e.episode)) || was(e) === 0) continue
    if (was(e) > UP_NEXT_MS) return null // they are part-way through it
    next = e
    break
  }
  if (!next) return null
  // A real Jellyfin has the file. The others list episodes ahead of time and
  // go by the day each one comes out (Cinemeta's when the server gives none).
  if (provider.serverKind === 'aiostreams' || provider.serverKind === 'aiometadata') {
    let aired = next.aired
    if (!aired && (await showVideos(item.id, fetchImpl))) aired = videoCache.get(item.id)?.released?.get(`${item.id}:${next.season}:${next.episode}`) || null
    const at = aired ? airedAt(new Date(aired), timeZone) : null
    if (at == null || at > now) return null
  }
  if (!ours(next)) {
    // Dated just after the episode they finished, so the show sits in
    // Continue Watching where it would had they watched it there.
    const watched = Math.max(0, ...added.map((e) => e.at || 0))
    await provider.setPosition(next.itemId, UP_NEXT_MS, profile, watched ? Math.min(watched + 1000, now) : null)
  }
  // One they have now finished is no longer started: marking it did that.
  for (const e of order) if (e !== next && ours(e) && !finished.has(epKey(e.season, e.episode))) await provider.setPosition(e.itemId, 0, profile).catch(() => {})
  return next
}

// The newest wanted episode of a show, when it couldn't be written. That is
// worth saying only when it goes past what this side has, as older ones are
// planned again on every pass, also after the new one arrived: a Stremio
// sender dates every episode of a show alike, and a Stremio receiver without
// an episode list keeps the resume point but never the finished ones before it.
function newestMissed(changes, there) {
  const want = changes.resume || changes.addEpisodes?.[changes.addEpisodes.length - 1]
  if (!want) return null
  const key = epKey(want.season, want.episode)
  const has = furthest(there)?.key
  const past = !has || (has !== key && furthest({ episodes: new Map([[has, 0], [key, 0]]) }).key === key)
  return past ? { season: want.season, episode: want.episode } : null
}

// What the server held of a special before the copy: 0 is finished, above 0
// how far in. Null for an episode of a season (the plan decides those) and
// for a special it holds nothing of.
const specialHeld = (read, id, r) => (id && r.season <= 0 ? read.positions?.get(id) ?? null : null)

// Where a stopping point goes on an item `length` long (0: not known): as far
// in as it is, or just short of the last tenth when that item is shorter there
// (another cut, or the usual runtime AIOStreams and AIOMetadata list). In the
// last tenth it would be read back as finished, and marked so on their other
// apps. Null when the item is held as far in as that already, give or take what
// write() reads back by; that also leaves one only seconds long alone.
const NEAR_MS = 5000
function stopWithin(length, position, held) {
  if (!(length > 0) || position < length * FINISHED) return position
  const short = Math.floor(length * FINISHED) - 1000
  return short - held < NEAR_MS ? null : short
}

const jellyfin = {
  async read(provider, profile) {
    const rows = await provider.watchState(profile || null)
    const state = new Map()
    // Each item's resume position before a copy, for its undo.
    const positions = new Map(rows.filter((r) => r.itemId).map((r) => [r.itemId, r.played ? 0 : (r.positionMs || 0)]))
    // How long each of those is, to place a longer one's stopping point.
    const lengths = new Map(rows.filter((r) => r.itemId).map((r) => [r.itemId, r.durationMs || 0]))
    // A special stays out of `state`. What the server has of one is noted
    // beside it: finished (`specials`, as on Stremio and Nuvio) or partway
    // (`started`: title key -> [{ season, episode, at }], see specialStops).
    const specials = new Map()
    const started = new Map()
    for (let r of rows) {
      const isEp = r.type === 'episode'
      const name = isEp ? r.seriesName : r.name
      // A title the server has no ids for is kept under its name, with what
      // was watched on it, so the page can offer "Pick the match".
      const key = r.id || (name ? `name:${name.toLowerCase()}` : null)
      if (!key) continue
      // Stopped in the last tenth counts as finished, as on the other providers.
      const nearEnd = !r.played && r.durationMs > 0 && r.positionMs >= r.durationMs * FINISHED
      if (nearEnd) r = { ...r, played: true }
      // One second in is the next episode put in Continue Watching (startNext).
      // Nobody played it, so it says nothing about the title.
      if (!r.played && r.positionMs > 0 && r.positionMs <= UP_NEXT_MS) continue
      let t = state.get(key)
      if (!t) { t = blankTitle(r.id || null, isEp ? 'series' : 'movie', name, r.id ? undefined : null); state.set(key, t) }
      touch(t, r.playedAt || 0)
      const inProgress = !r.played && r.positionMs > 0
      if (isEp) {
        if (r.season == null || r.episode == null) continue
        if (r.season <= 0) {
          if (r.id && r.played) noteSpecial(specials, r.id, r.season, r.episode, r.playedAt || 0)
          else if (r.id && inProgress) started.set(key, [...(started.get(key) || []), { season: r.season, episode: r.episode, at: r.playedAt || 0 }])
          continue
        }
        if (r.played) t.episodes.set(epKey(r.season, r.episode), r.playedAt || 0)
        else if (inProgress && (!t.resume || (r.playedAt || 0) > (t.resume.at || 0))) t.resume = { season: r.season, episode: r.episode, position: r.positionMs, duration: r.durationMs, at: r.playedAt || 0 }
      } else if (r.played) t.watchedAt = r.playedAt || 0
      else if (inProgress) t.resume = { position: r.positionMs, duration: r.durationMs, at: r.playedAt || 0 }
    }
    return { state, profile: profile || null, positions, lengths, specials, started }
  },

  /**
   * For a real Jellyfin: which source titles its library has. Remux also
   * finds titles it hasn't saved yet by IMDb id, so those aren't missing;
   * write() looks them up one by one.
   */
  async presence(provider) {
    const index = await provider.titleIndex()
    if (!index) return null
    const unseen = typeof provider.findsUnseenTitles === 'function' && (await provider.findsUnseenTitles().catch(() => false)) === true
    return { index, isPresent: (t) => index.has(t.id) || (unseen && /^tt\d+$/.test(t.id || '')) }
  },

  // A title write() would leave exactly as it is, for the Copy page (see
  // stremio.kept): a whole show marked watched, which no such server can
  // hold, a special it has finished or is as far into, and a stopping point it
  // has as far in as its own length allows (stopWithin). Only that special is
  // looked up; when the server can't say, the copy itself decides.
  async kept(provider, read, item, deps = {}) {
    const c = item.changes
    const r = c.resume
    const there = read.state?.get(item.id)
    const own = there?.resume
    if (r && own && !c.addEpisodes?.length && own.season === r.season && own.episode === r.episode && stopWithin(own.duration, r.position, own.position) == null) return { outcome: 'there', has: there }
    if (item.type !== 'series') return null
    if (!c.addEpisodes?.length && !r) return { outcome: 'none' }
    if (!r || r.season > 0 || c.addEpisodes?.length) return null
    try {
      const showId = deps.index ? deps.index.get(item.id)?.itemId : await provider.findItem(item.id, item.type, { strict: true })
      if (!showId) return null
      const id = (await provider.episodesOf(showId)).find((e) => e.season === r.season && e.episode === r.episode)?.itemId
      const was = specialHeld(read, id, r)
      const length = read.lengths?.get(id)
      if (was == null || (was !== 0 && was < r.position && stopWithin(length, r.position, was) != null)) return null
      const has = { type: 'series', episodes: new Map(was === 0 ? [[epKey(r.season, r.episode), 0]] : []), resume: was === 0 ? null : { ...r, position: was, duration: length || r.duration } }
      return { outcome: was !== 0 && was <= r.position ? 'there' : 'further', has }
    } catch { return null }
  },

  async write(provider, read, items, deps = {}) {
    const profile = read.profile
    const index = deps.index || (await provider.titleIndex())
    const undo = { kind: 'jellyfin', profile, at: deps.now || Date.now(), played: [], positions: [] }
    const before = (itemId) => read.positions?.get(itemId) || 0
    const failed = []
    const missed = []
    const skipped = []
    const unlisted = []
    const itemFor = async (id, type) => {
      if (!index) return provider.findItem(id, type, { strict: true })
      const known = index.get(id)?.itemId
      if (known) return known
      // Remux: a title it hasn't saved yet (null on any other server).
      return typeof provider.openUnseenTitle === 'function' ? provider.openUnseenTitle(id, type) : null
    }
    const aio = provider.serverKind === 'aiostreams' || provider.serverKind === 'aiometadata'
    const markPlayed = (itemId, at) => markPlayedOn(provider, itemId, at, profile)
    const wanted = new Map() // itemId -> position to resume at (0 = finished)
    // Puts a stopping point on an item, fitted to its own length: as read, or
    // asked for when the server held nothing of it. False when it is there already.
    const setStop = async (itemId, r) => {
      const length = read.lengths?.get(itemId) ?? (typeof provider.runtimeMs === 'function' ? await provider.runtimeMs(itemId, profile).catch(() => 0) : 0)
      const position = stopWithin(length, r.position, before(itemId))
      if (position == null) return false
      await provider.setPosition(itemId, position, profile, r.at)
      undo.positions.push({ itemId, before: before(itemId), set: position })
      wanted.set(itemId, position)
      return true
    }
    await mapLimit(items, 4, async (item) => {
      const c = item.changes
      let stage = 'find'
      try {
        const titleId = await itemFor(item.id, item.type)
        if (!titleId) {
          failed.push({ key: item.key, reason: 'Not on that server' })
          // A whole-show mark (a live channel) wouldn't be written there either way.
          if (item.type === 'movie' || c.addEpisodes?.length || c.resume) missed.push({ key: item.key }); else skipped.push(item.key)
          return
        }
        if (item.type === 'movie') {
          stage = 'write'
          if (c.markWatched) { await markPlayed(titleId, c.markWatched.at); undo.played.push(titleId); wanted.set(titleId, 0) }
          const stopped = !!c.resume && await setStop(titleId, c.resume)
          if (!c.markWatched && !stopped) skipped.push(item.key)
          return
        }
        if (!c.addEpisodes?.length && !c.resume) { skipped.push(item.key); return } // a whole-show mark: Jellyfin has no such thing
        stage = 'list'
        const eps = await provider.episodesOf(titleId)
        // It has the show, so an empty list is the server's trouble, not a title
        // it lacks. A real Jellyfin lists none for a show whose files carry no
        // episode numbers: nothing to write there, as ever.
        if (!eps.length && aio) throw Object.assign(new Error('The server listed no episodes'), { status: 500 })
        const byKey = new Map(eps.map((e) => [epKey(e.season, e.episode), e.itemId]))
        if (![...(c.addEpisodes || []), ...(c.resume ? [c.resume] : [])].some((e) => byKey.get(epKey(e.season, e.episode)))) {
          const gone = newestMissed(c, read.state?.get(item.key))
          if (gone) missed.push({ key: item.key, ...gone }); else skipped.push(item.key)
          return
        }
        stage = 'write'
        let wrote = false
        for (const e of c.addEpisodes || []) {
          const id = byKey.get(epKey(e.season, e.episode))
          if (!id) { unlisted.push({ key: item.key, ep: epKey(e.season, e.episode) }); continue }
          await markPlayed(id, e.at)
          undo.played.push(id)
          wanted.set(id, 0)
          wrote = true
        }
        if (c.resume) {
          const id = byKey.get(epKey(c.resume.season, c.resume.episode))
          // A special is not among what read() keeps of a show, so the plan
          // can't tell what this server has of it and asks for it on every
          // pass that looks back to it. Never backwards here either: one the
          // server held finished (0), or as far along, stays as it is.
          const was = specialHeld(read, id, c.resume)
          const held = was != null && (was === 0 || was >= c.resume.position)
          if (id && (held || !(await setStop(id, c.resume))) && !wrote) { skipped.push(item.key); return }
        } else if (deps.upNext && c.addEpisodes?.length) {
          // Never fails the title: what they finished is already marked.
          const next = await startNext(provider, read, item, eps, { profile, timeZone: deps.timeZone, now: deps.now || Date.now(), fetchImpl: deps.fetch }).catch(() => null)
          if (next) { undo.positions.push({ itemId: next.itemId, before: before(next.itemId), set: UP_NEXT_MS }); wanted.set(next.itemId, UP_NEXT_MS) }
        }
        // Older ones arrived, the newest isn't there.
        const newest = c.resume || c.addEpisodes[c.addEpisodes.length - 1]
        const gone = !byKey.get(epKey(newest.season, newest.episode)) && newestMissed(c, read.state?.get(item.key))
        if (gone) missed.push({ key: item.key, ...gone, partly: true })
      } catch (e) {
        // `quiet`: a whole-show mark wouldn't be written there either way.
        const none = item.type !== 'movie' && !c.addEpisodes?.length && !c.resume
        failed.push({ key: item.key, reason: e?.message || 'The server refused', stage, status: e?.status, unreachable: e?.unreachable === true, ...(none ? { quiet: true } : {}) })
      }
    })
    // AIOStreams (like Nuvio) refuses an event older than the title's own last
    // activity - an earlier Undo leaves exactly that. Read back, and send
    // whatever didn't land again, dated now.
    if (aio && wanted.size) {
      const now = new Map(((await provider.watchState(profile).catch(() => null)) || []).map((r) => [r.itemId, r]))
      await mapLimit([...wanted], 4, async ([itemId, pos]) => {
        const got = now.get(itemId)
        try {
          if (pos === 0 && !got?.played) await provider.setPlayedAt(itemId, null, profile)
          else if (pos > 0 && !(got && Math.abs((got.positionMs || 0) - pos) < 5000)) await provider.setPosition(itemId, pos, profile)
        } catch { /* left as the server has it */ }
      })
    }
    undo.at = deps.now || Date.now()
    return { undo, written: items.length - failed.length, failed, missed, skipped, unlisted }
  },

  // Takes back the played marks and resume points the copy set - except on
  // anything played since (a newer date than the copy's, or a resume point
  // that moved), and a resume point goes back to where it was.
  async undo(provider, record) {
    const rows = record.at != null && typeof provider.watchState === 'function' ? await provider.watchState(record.profile).catch(() => null) : null
    const nowById = new Map((rows || []).map((r) => [r.itemId, r]))
    let kept = 0
    let restored = 0
    // What the server refused stays in `remaining`, so Undo can be tried again.
    const remaining = { played: [], positions: [] }
    await mapLimit(record.played || [], 4, async (id) => {
      const cur = nowById.get(id)
      if (cur && changedSince(cur.playedAt, record.at)) { kept++; return }
      try { await provider.setPlayed(id, false, record.profile); restored++ } catch { remaining.played.push(id) }
    })
    await mapLimit(record.positions || [], 4, async (p) => {
      const cur = nowById.get(p.itemId)
      if (cur && p.set != null && (cur.played || Math.abs((cur.positionMs || 0) - p.set) > 5000)) { kept++; return }
      try { await provider.setPosition(p.itemId, p.before || 0, record.profile); restored++ } catch { remaining.positions.push(p) }
    })
    return { restored, kept, failed: remaining.played.length + remaining.positions.length, remaining }
  },
}

const ADAPTERS = { stremio, nuvio, jellyfin }

// Up to 1.117.0 an episode Stremio names without a season (kitsu:456:7, or
// mal:123 at kitsu:456:7) was read as an episode of season 456 and passed on
// as that (misread above). The anime the places in `reads` name that way,
// each with the season that reading gave it and the titles a row about it
// went by: [{ id, season, as, names }], `as` being the id its episodes go by.
// Such a show is one season of its own, so nothing real is in that one.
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

// A place that is only read can't be put right (reseason): its state is given
// as it would read once it was. Each stopping point misread() finds is that
// episode of season 1, unless the episode has one of its own or is finished
// there. `place` is { kind, read }.
function asPutRight(place, shows) {
  const { state } = place.read
  for (const s of shows) {
    const t = state.get(s.id)
    if (!t || !ADAPTERS[place.kind].misread?.(place.read, [s]).length) continue
    const stops = t.stops || (t.resume ? [t.resume] : [])
    const real = stops.filter((r) => r.season !== s.season)
    const moved = stops
      .filter((r) => r.season === s.season && !t.episodes.has(epKey(1, r.episode)) && !real.some((x) => x.season === 1 && x.episode === r.episode))
      .map((r) => ({ ...r, season: 1 }))
    const all = [...real, ...moved]
    const resume = all.reduce((a, b) => (!a || (b.at || 0) > (a.at || 0) ? b : a), null)
    state.set(s.id, { ...t, resume, ...(t.stops ? { stops: all } : {}) })
  }
}

module.exports = { ADAPTERS, showVideos, nuvioId, markPlayedOn, OUTAGE, specialStops, specialDoneAt, misreadBy, asPutRight, forgetForTests: () => videoCache.clear() }
