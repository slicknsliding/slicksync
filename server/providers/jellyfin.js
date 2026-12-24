/**
 * Jellyfin provider - a person whose app signs in to a Jellyfin-compatible
 * server: a real Jellyfin, the media server an AIOStreams configuration runs
 * (its web and desktop apps, Infuse, Swiftfin, Findroid...), or AIOMetadata's.
 *
 * One provider is one user on one server, signed in with that user's own
 * token. The server already keeps what they watched - resume points, played
 * marks, favourites - so getLibrary() reads that and hands it back in the
 * same shape the Stremio and Nuvio providers return, which is what every
 * history, session and metrics step downstream reads. What is playing right
 * now comes from the server's own sessions list.
 *
 * There is no addon list on any of these servers for SlickSync to manage, so
 * the addon methods answer "unsupported" and sync leaves these people out.
 */

const { jfRequest, deviceIdFor } = require('./jellyfinAuth')
const profileKeys = require('../utils/profileKeys')

const TICKS_PER_MS = 10000
const PLAYED_LIMIT = 1000
const FAVORITES_LIMIT = 500

// These servers list a show in Continue Watching only while one of its
// episodes is started. Keep in step's "Next episode in Continue Watching"
// starts the next episode this far in (watchCopy/adapters.js startNext). An
// unplayed item no further in than this is that mark: nobody played it, so it
// is never read as a place they stopped or as something they watched.
const UP_NEXT_MS = 1000

function ticksToMs(ticks) {
  const n = Number(ticks)
  return Number.isFinite(n) && n > 0 ? Math.round(n / TICKS_PER_MS) : 0
}

// A series' own ids, which its episodes do not carry: the show's IMDb id is
// on the Series item. Server ids never change, so they are kept across polls.
const seriesIdCache = new Map() // `${serverKey}:${seriesItemId}` -> { id, name } | null
const SERIES_CACHE_MAX = 5000
function rememberSeries(key, value) {
  if (seriesIdCache.size >= SERIES_CACHE_MAX) seriesIdCache.delete(seriesIdCache.keys().next().value)
  seriesIdCache.set(key, value)
}

// The ids a Stremio addon would use, in the order SlickSync prefers them.
function stremioIdFromProviderIds(providerIds) {
  if (!providerIds || typeof providerIds !== 'object') return null
  const get = (name) => {
    for (const [k, v] of Object.entries(providerIds)) {
      if (k.toLowerCase() === name && v != null && String(v).trim()) return String(v).trim()
    }
    return null
  }
  const imdb = get('imdb')
  if (imdb && /^tt\d+$/.test(imdb)) return imdb
  const tmdb = get('tmdb')
  if (tmdb && /^\d+$/.test(tmdb)) return `tmdb:${tmdb}`
  const tvdb = get('tvdb')
  if (tvdb && /^\d+$/.test(tvdb)) return `tvdb:${tvdb}`
  return null
}

/*
 * AIOStreams and AIOMetadata both build item ids the same way instead of
 * storing them: 16 bytes, byte 0 = 0xa1, then kind and id type, media type, a
 * 48-bit numeric id, season and episode (0xffff for none). Decoding one gives
 * the title's own id even when the server sent no provider ids, and encoding
 * one is how a title SlickSync knows by IMDb id is found on those servers.
 */
const PACKED = 0xa1
const KIND_CODES = { movie: 1, series: 2, season: 3, episode: 4 }
const ID_TYPES = [null, 'tt', 'tmdb:', 'tvdb:', 'kitsu:', 'mal:', 'anilist:', 'anidb:']

function decodePackedId(hexId) {
  const hex = String(hexId || '').replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex)) return null
  const buf = Buffer.from(hex, 'hex')
  if (buf[0] !== PACKED) return null
  const kindCode = buf[1] >> 4
  const prefix = ID_TYPES[buf[1] & 0x0f]
  if (!prefix) return null
  const numeric = buf.readUIntBE(3, 6)
  const season = buf.readUInt16BE(9)
  const episode = buf.readUInt16BE(11)
  const base = prefix === 'tt' ? `tt${String(numeric).padStart(7, '0')}` : `${prefix}${numeric}`
  const kind = Object.keys(KIND_CODES).find((k) => KIND_CODES[k] === kindCode) || null
  return { kind, base, season: season === 0xffff ? null : season, episode: episode === 0xffff ? null : episode }
}

function encodePackedId({ kind, base, season = null, episode = null, version = 0 }) {
  const m = /^(tt|tmdb:|tvdb:|kitsu:|mal:|anilist:|anidb:)(\d+)$/.exec(String(base || ''))
  if (!m || !KIND_CODES[kind]) return null
  const idType = ID_TYPES.indexOf(m[1])
  const numeric = Number(m[2])
  if (!Number.isSafeInteger(numeric) || numeric > 2 ** 48 - 1) return null
  const buf = Buffer.alloc(16)
  buf[0] = PACKED
  buf[1] = (KIND_CODES[kind] << 4) | idType
  buf[2] = kind === 'movie' ? 1 : 2
  buf.writeUIntBE(numeric, 3, 6)
  buf.writeUInt16BE(season == null ? 0xffff : season, 9)
  buf.writeUInt16BE(episode == null ? 0xffff : episode, 11)
  buf[13] = version
  return buf.toString('hex')
}

/**
 * A Stremio-style id in its parts: the title's own id, then season and
 * episode. An IMDb id is one part (tt123:1:2); a prefixed one is two
 * (tmdb:603, kitsu:46676:1), so splitting on the first ':' alone read
 * "tmdb:209867" as show "tmdb", season 209867.
 */
// Whether an episode carries one of AIOMetadata's filler tags, exactly.
function episodeTagged(item, tag) {
  return Array.isArray(item?.Tags) && item.Tags.includes(tag)
}

function splitStremioId(id) {
  const parts = String(id || '').split(':')
  const prefixed = parts.length > 1 && !/^tt\d+$/i.test(parts[0])
  const rest = parts.slice(prefixed ? 2 : 1)
  return { base: prefixed ? `${parts[0]}:${parts[1]}` : parts[0], season: rest[0], episode: rest[1] }
}

// metahub for an IMDb id; otherwise the server's own poster when its images
// are open (utils/jellyfinImages.js) - anime and TMDb/TVDB-only titles had
// none. `serverPoster` is that address, or null.
function posterFor(stremioId, serverPoster = null) {
  if (/^tt\d+$/.test(stremioId || '')) return `https://images.metahub.space/poster/medium/${stremioId}/img`
  return serverPoster || null
}

// Asks for the Primary image tag the poster address needs.
const IMAGE_PARAMS = { EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1' }

function dateMs(value) {
  const t = value ? new Date(value).getTime() : NaN
  return Number.isFinite(t) ? t : 0
}

// Whether an AIOMetadata at this address runs at least `min` ([4, 0, 0]):
// its own version from its public info - Version there is the Jellyfin one it
// speaks (12.x), never its own. Kept 10 minutes; unknown counts as too old.
const aiomVersionByServer = new Map() // address -> { at, v }
async function aiomAtLeast(address, min) {
  let hit = aiomVersionByServer.get(address)
  if (!hit || Date.now() - hit.at >= 10 * 60 * 1000) {
    let v = null
    try {
      const info = await jfRequest(address, '/System/Info/Public', { timeoutMs: 5000 })
      v = require('../utils/serverVersions').parseVersion(info?.aiostreams?.version?.tag)
    } catch { /* unknown */ }
    hit = { at: Date.now(), v }
    aiomVersionByServer.set(address, hit)
    if (aiomVersionByServer.size > 500) aiomVersionByServer.delete(aiomVersionByServer.keys().next().value)
  }
  return !!hit.v && !require('../utils/serverVersions').isNewer(min, hit.v)
}

// Whether a server passes commands (Play, Stop, a message) on to its apps'
// devices: a real Jellyfin always; AIOMetadata from 4.0 (older ones answer and
// do nothing); AIOStreams never. Also used by screen time
// (utils/aiomPause.js messageAiomScreens).
async function takesRemoteControl(address, serverKind) {
  if (serverKind === 'jellyfin') return true
  if (serverKind !== 'aiometadata') return false
  return aiomAtLeast(address, [4, 0, 0])
}

// Remux, a Jellyfin-compatible server that builds its titles from Stremio
// addons, says so in its public info (RemuxVersion). It signs in and reads
// like a Jellyfin; two things differ and are handled where they bite: it
// ignores the date on "mark played", and it saves a title only once an app
// opens it. Kept 10 minutes per address; a failed read isn't kept.
const remuxByServer = new Map() // address -> { at, yes }
async function isRemux(address) {
  const hit = remuxByServer.get(address)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.yes
  let info
  try {
    info = await jfRequest(address, '/System/Info/Public', { timeoutMs: 5000 })
  } catch {
    return false
  }
  const yes = typeof info?.RemuxVersion === 'string' && info.RemuxVersion.trim() !== ''
  remuxByServer.set(address, { at: Date.now(), yes })
  if (remuxByServer.size > 500) remuxByServer.delete(remuxByServer.keys().next().value)
  return yes
}

function createJellyfinProvider({ serverUrl, token, userId, serverKind = 'jellyfin', serverId, deviceId, slicksyncUserId, onUnauthorized, resolveProfiles, onProfileUnauthorized }) {
  const base = serverUrl
  const serverKey = serverId || serverUrl
  const device = deviceId || deviceIdFor(serverUrl, userId)
  const isAio = serverKind === 'aiostreams' || serverKind === 'aiometadata'
  const kindLabel = serverKind === 'aiostreams' ? 'AIOStreams' : serverKind === 'aiometadata' ? 'AIOMetadata' : 'Jellyfin'

  // Whose sign-in a request runs as: the person's own, or one of their
  // household profiles (utils/jellyfinProfiles.js), each with its own token.
  const self = { userId, token, label: null }

  async function call(path, opts = {}, viewer = self) {
    try {
      return await jfRequest(base, path, { token: viewer.token, deviceId: device, ...opts })
    } catch (e) {
      // Same wording the activity monitor already treats as "Reconnect needed".
      if (e.status === 401) {
        if (viewer === self && typeof onUnauthorized === 'function') { try { await onUnauthorized() } catch {} }
        throw Object.assign(new Error(`Unauthorized: the ${kindLabel} sign-in${viewer.label ? ` for ${viewer.label}` : ''} no longer works (401)`), { status: 401 })
      }
      throw e
    }
  }

  async function itemsQuery(params, viewer = self) {
    const qs = new URLSearchParams({ userId: viewer.userId, ...params })
    const data = await call(`/Items?${qs}`, {}, viewer)
    return Array.isArray(data?.Items) ? data.Items : []
  }

  // A title nobody has opened on Remux yet isn't in its library. Its search
  // finds it by IMDb id (it asks its addons), and opening the hit is what
  // makes Remux save it; from then on it is an ordinary item. Null on any
  // other server, and for a title without an IMDb id.
  async function openUnseen(baseId, kind) {
    if (serverKind !== 'jellyfin' || !/^tt\d+$/.test(baseId || '') || !(await isRemux(base))) return null
    const hits = await itemsQuery({ Recursive: 'true', IncludeItemTypes: kind, searchTerm: baseId, Fields: 'ProviderIds', Limit: '10' }).catch(() => [])
    const hit = hits.find((it) => it?.Id && stremioIdFromProviderIds(it.ProviderIds) === baseId)
    if (!hit) return null
    const item = await call(`/Items/${hit.Id}?userId=${userId}`).catch(() => null)
    return item?.Id ? item : null
  }

  async function resumeItems(viewer = self) {
    const qs = new URLSearchParams({ userId: viewer.userId, IncludeItemTypes: 'Movie,Episode', Fields: 'ProviderIds', Limit: '200', EnableUserData: 'true', ...IMAGE_PARAMS })
    try {
      const data = await call(`/UserItems/Resume?${qs}`, {}, viewer)
      return Array.isArray(data?.Items) ? data.Items : []
    } catch (e) {
      // Servers older than 10.9 only know the per-user path.
      if (e.status !== 404) throw e
      const data = await call(`/Users/${viewer.userId}/Items/Resume?${qs}`, {}, viewer)
      return Array.isArray(data?.Items) ? data.Items : []
    }
  }

  // What this user has playing right now. A user's own token sees only their
  // own sessions, on every kind of server.
  async function nowPlaying(viewer = self) {
    const mine = (s) => s?.NowPlayingItem && (!s.UserId || String(s.UserId).replace(/-/g, '').toLowerCase() === viewer.userId)
    // AIOMetadata (3.6.1+) lists only the asking device's playback on
    // /Sessions; every device of the account is on /AIOStreams/Activity,
    // which answers in full to the main sign-in - the one SlickSync holds.
    if (serverKind === 'aiometadata') {
      const activity = await call('/AIOStreams/Activity').catch(() => null)
      if (Array.isArray(activity?.sessions)) return activity.sessions.filter(mine)
    }
    const sessions = await call('/Sessions', {}, viewer)
    if (!Array.isArray(sessions)) return []
    return sessions.filter(mine)
  }

  /** The show's own id and name for each series item id. */
  async function resolveSeries(seriesItemIds, viewer = self) {
    const out = new Map()
    const missing = []
    for (const id of seriesItemIds) {
      const key = `${serverKey}:${id}`
      if (seriesIdCache.has(key)) out.set(id, seriesIdCache.get(key))
      else missing.push(id)
    }
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100)
      let items = []
      try { items = await itemsQuery({ Ids: chunk.join(','), Fields: 'ProviderIds' }, viewer) } catch { items = [] }
      const found = new Map(items.map((it) => [String(it.Id).replace(/-/g, '').toLowerCase(), it]))
      for (const id of chunk) {
        const it = found.get(id)
        let stremioId = it ? stremioIdFromProviderIds(it.ProviderIds) : null
        if (!stremioId) stremioId = decodePackedId(id)?.base || null
        const value = stremioId ? { id: stremioId, name: it?.Name || null } : null
        // An item the server could not answer for this time is asked again
        // next poll rather than remembered as unknown.
        if (it || value) rememberSeries(`${serverKey}:${id}`, value)
        out.set(id, value)
      }
    }
    return out
  }

  // The one way a server user id is written (utils/profileKeys.js).
  function normId(id) {
    return profileKeys.plainId(id)
  }

  /**
   * An item's length (ms). AIOMetadata lists the title's usual runtime, while
   * the place someone stopped is in the file they played, which can be a longer
   * cut: 165 minutes into a 235 minute one listed at 179 would read as the end.
   * Its percentage is of the file, so together with the place it gives the
   * file's length. Every other server's own runtime is used as it is.
   */
  function lengthMs(it) {
    const listed = ticksToMs(it?.RunTimeTicks)
    if (serverKind !== 'aiometadata') return listed
    const percent = Number(it?.UserData?.PlayedPercentage)
    const position = Number(it?.UserData?.PlaybackPositionTicks)
    if (!(percent > 0 && percent < 100) || !(position > 0)) return listed
    const real = ticksToMs((position / percent) * 100)
    // Within a second is the same length, rounded.
    return Math.abs(real - listed) > 1000 ? real : listed
  }

  function movieIdOf(item) {
    return stremioIdFromProviderIds(item.ProviderIds) || decodePackedId(item.Id)?.base || null
  }

  // The person's household profiles, read once per provider.
  let profilesPromise = null
  let profilesFailed = false
  function profileViewers() {
    if (typeof resolveProfiles !== 'function') return Promise.resolve([])
    if (!profilesPromise) {
      profilesPromise = Promise.resolve()
        .then(() => resolveProfiles())
        .then((rows) => (Array.isArray(rows) ? rows : []).map((p) => ({ id: p.id, userId: normId(p.jellyfinUserId), token: p.token, label: p.name })))
        .catch((e) => { profilesFailed = true; console.warn('[JellyfinProvider] Could not load household profiles:', e?.message); return [] })
    }
    return profilesPromise
  }
  // A named profile is that profile or nobody: one that is no longer signed
  // in (or tracked) is never read or written as the main sign-in instead.
  // It is named by its name, or by its user id here ("id:<user id>",
  // utils/profileKeys.js), which a rename doesn't change. The sign-in's own
  // user id is the sign-in itself.
  async function viewerFor(label) {
    if (!label) return self
    const id = profileKeys.userIdOf(label)
    if (id && id === normId(self.userId)) return self
    const viewers = await profileViewers()
    const viewer = (id && viewers.find((v) => v.userId === id)) || viewers.find((v) => v.label === label)
    if (viewer) return viewer
    if (profilesFailed) throw new Error('Could not load the household profiles')
    throw Object.assign(new Error(`${id ? 'That profile' : label} is not signed in on this server`), { code: 'PROFILE_NOT_SIGNED_IN', status: 409 })
  }

  /**
   * One sign-in's viewing as SlickSync library entries: one per movie and per
   * show, Stremio-style - a show carries the episode it was last on - plus
   * what is playing right now. `liveOnly` reads just what is playing (for
   * readLive), and a failed read of that throws instead of reading as idle.
   */
  async function readViewer(viewer, { liveOnly = false } = {}) {
    const [resume, played, favorites, live] = liveOnly ? [[], [], [], await nowPlaying(viewer)] : await Promise.all([
      resumeItems(viewer),
      itemsQuery({
        Recursive: 'true', Filters: 'IsPlayed', IncludeItemTypes: 'Movie,Episode', Fields: 'ProviderIds',
        SortBy: 'DatePlayed', SortOrder: 'Descending', Limit: String(PLAYED_LIMIT), EnableUserData: 'true', ...IMAGE_PARAMS,
      }, viewer),
      itemsQuery({
        Recursive: 'true', Filters: 'IsFavorite', IncludeItemTypes: 'Movie,Series', Fields: 'ProviderIds',
        Limit: String(FAVORITES_LIMIT), EnableUserData: 'true', ...IMAGE_PARAMS,
      }, viewer).catch(() => []),
      nowPlaying(viewer).catch(() => []),
    ])

    // Live positions win over what the server last saved: clients report
    // progress to the session every few seconds, but the saved resume point
    // can lag until they pause or stop.
    const liveById = new Map()
    const now = Date.now()
    for (const s of live) {
      const it = s.NowPlayingItem
      liveById.set(normId(it.Id), {
        item: it,
        positionMs: ticksToMs(s.PlayState?.PositionTicks),
        paused: s.PlayState?.IsPaused === true,
        // Which device and app - "Living room TV", "Infuse". Real Jellyfin
        // and AIOStreams (its /Sessions lists what its users play) report
        // these; AIOMetadata keeps no sessions list.
        device: s.DeviceId || s.DeviceName ? { id: s.DeviceId || null, name: s.DeviceName || null, client: s.Client || null } : null,
      })
    }

    const seriesIds = new Set()
    for (const it of [...resume, ...played, ...live.map((s) => s.NowPlayingItem)]) {
      if (it?.Type === 'Episode' && it.SeriesId) seriesIds.add(normId(it.SeriesId))
    }
    const series = await resolveSeries([...seriesIds], viewer)

    // The server's own posters, unless it wants a sign-in for images.
    const { serverPosterUrl, imagesOpen } = require('../utils/jellyfinImages')
    const sample = [...resume, ...played, ...live.map((s) => s.NowPlayingItem), ...favorites].map((it) => serverPosterUrl(base, it)).find(Boolean)
    const useServerPosters = sample ? await imagesOpen(serverKey, sample) : false
    const serverPoster = (it) => (useServerPosters ? serverPosterUrl(base, it) : null)

    // What is playing carries no percentage; its saved place does.
    const savedLength = new Map(resume.map((it) => [normId(it.Id), lengthMs(it)]))

    // Candidates are ranked by when they were last touched; a live one is "now".
    const entries = new Map()
    function consider(it, { livePos = null, liveAt = null, paused = false, device = null } = {}) {
      if (!it || (it.Type !== 'Movie' && it.Type !== 'Episode')) return
      const ud = it.UserData || {}
      const durationMs = (livePos != null && savedLength.get(normId(it.Id))) || lengthMs(it)
      let id, type, name, videoId = null, season = null, episode = null
      if (it.Type === 'Movie') {
        id = movieIdOf(it)
        type = 'movie'
        name = it.Name || ''
        videoId = id
      } else {
        const show = series.get(normId(it.SeriesId))
        id = show?.id || null
        type = 'series'
        name = it.SeriesName || show?.name || ''
        season = Number.isInteger(it.ParentIndexNumber) ? it.ParentIndexNumber : null
        episode = Number.isInteger(it.IndexNumber) ? it.IndexNumber : null
        if (id && season != null && episode != null) videoId = `${id}:${season}:${episode}`
        if (!videoId) {
          const packed = decodePackedId(it.Id)
          if (id && packed?.season != null && packed?.episode != null) videoId = `${id}:${packed.season}:${packed.episode}`
        }
      }
      if (!id) return

      let positionMs = livePos != null ? livePos : ticksToMs(ud.PlaybackPositionTicks)
      // Only put in Continue Watching as the next episode (UP_NEXT_MS).
      if (livePos == null && ud.Played !== true && positionMs > 0 && positionMs <= UP_NEXT_MS) return
      // Played with no position left is how a server records "finished":
      // it clears the resume point. Reported as at the end, the way the
      // other providers report a finished title.
      const finished = livePos == null && ud.Played === true && positionMs === 0
      if (finished && durationMs > 0) positionMs = durationMs
      const lastWatchedMs = liveAt || dateMs(ud.LastPlayedDate) || 0
      const candidate = {
        _id: id,
        name,
        type,
        poster: posterFor(id, serverPoster(it)),
        state: {
          video_id: videoId,
          season,
          episode,
          timeOffset: positionMs,
          duration: durationMs,
          timeWatched: 0,
          overallTimeWatched: positionMs,
          lastWatched: lastWatchedMs ? new Date(lastWatchedMs).toISOString() : null,
          timesWatched: Number(ud.PlayCount) || 0,
          flaggedWatched: ud.Played === true ? 1 : 0,
          // Which household profile it was watched on, if not the person's
          // own sign-in - history and watch time carry it, like a Nuvio profile.
          // The key beside the name is the profile's id here, which a rename
          // doesn't change (utils/profileKeys.js).
          ...(viewer.label ? { profileLabel: viewer.label, profileKey: profileKeys.sideOf(viewer.userId) } : {}),
          // Positions here are where playback is, not time spent: a seek
          // jumps them. Metrics caps what such a jump can add by the real
          // time that passed (see metricsProcessor's wall-clock cap).
          wallClockCapped: true,
        },
        _mtime: lastWatchedMs || now,
        _ctime: lastWatchedMs || now,
        removed: false,
        _jf: { itemId: normId(it.Id), seriesId: it.SeriesId ? normId(it.SeriesId) : null, live: livePos != null, paused, profile: viewer.label, device },
      }
      const kept = entries.get(id)
      if (!kept || (candidate._mtime > kept._mtime) || (candidate._jf.live && !kept._jf.live)) entries.set(id, candidate)
    }

    for (const it of played) consider(it)
    for (const it of resume) consider(it)
    for (const [, l] of liveById) consider(l.item, { livePos: l.positionMs, liveAt: l.paused ? null : now, paused: l.paused, device: l.device })

    // Favourites with nothing played are library bookmarks, the same as a
    // Stremio library item that was added but never opened.
    for (const it of favorites) {
      const id = it.Type === 'Series' ? (stremioIdFromProviderIds(it.ProviderIds) || decodePackedId(it.Id)?.base) : movieIdOf(it)
      if (!id || entries.has(id)) continue
      entries.set(id, {
        _id: id,
        name: it.Name || '',
        type: it.Type === 'Series' ? 'series' : 'movie',
        poster: posterFor(id, serverPoster(it)),
        state: viewer.label ? { profileLabel: viewer.label, profileKey: profileKeys.sideOf(viewer.userId) } : {},
        _mtime: now,
        _ctime: now,
        removed: false,
        _jf: { itemId: normId(it.Id), favorite: true, profile: viewer.label },
      })
    }
    for (const entry of entries.values()) {
      if (favorites.some((f) => normId(f.Id) === entry._jf.itemId || normId(f.Id) === entry._jf.seriesId)) entry._jf.favorite = true
    }
    // AIOStreams names an item by its IMDb id when its metadata has no
    // title; everything downstream (history, Activity, the bell) would show
    // "tt4468740". Real titles from utils/titleNames.
    await require('../utils/titleNames').fillNames([...entries.values()], {
      getName: (e) => e.name, setName: (e, name) => { e.name = name }, getId: (e) => e._id, getType: (e) => e.type,
    }).catch(() => {})
    return entries
  }

  // Now Playing reads this, between polls - see utils/jellyfinLive.js.
  // Everything playing on any of the person's sign-ins counts, not only the
  // entry that won the merge for its title. Kept under this sign-in, so a
  // merged person's other login keeps its own list.
  function recordPlaying(lists) {
    try {
      const playing = []
      for (const entries of lists) {
        if (!entries) continue
        for (const e of entries.values()) {
          if (!e._jf.live) continue
          playing.push({
            itemId: e._id,
            itemType: e.type,
            videoId: e.type === 'series' ? e.state.video_id : null,
            itemName: e.name || null,
            poster: e.poster,
            season: e.state.season,
            episode: e.state.episode,
            positionMs: e.state.timeOffset || 0,
            durationMs: e.state.duration || null,
            paused: e._jf.paused === true,
            profileLabel: e._jf.profile || null,
            device: e._jf.device || null,
          })
        }
      }
      require('../utils/jellyfinLive').recordLive(slicksyncUserId, playing, `${serverKey}|${userId}`)
    } catch {}
  }

  return {
    type: 'jellyfin',
    serverKind,

    // --- Addons: none of these servers has an addon list to manage ---
    supportsAddons: false,
    async getAddons() { return { addons: [], unsupported: true } },
    async setAddons() { return null },
    async addAddon() { return null },
    async clearAddons() { return null },

    // --- Content ---

    /**
     * The person's viewing: their own sign-in's, and each household profile
     * they track, merged one entry per title - the most recently touched wins,
     * the way a Nuvio account's profiles are merged. A profile that cannot be
     * read this time is left out of this pass; the person's own sign-in
     * failing is a connection problem and is reported as one.
     */
    async getLibrary() {
      const profiles = await profileViewers()
      const own = await readViewer(self)
      const merged = new Map(own)
      const reads = await Promise.all(profiles.map((viewer) => readViewer(viewer).catch(async (e) => {
        console.warn(`[JellyfinProvider] Could not read profile ${viewer.label}:`, e?.message)
        // Signed out on the server (a PIN change, a password change): the
        // household card asks for a fresh sign-in instead of failing quietly.
        if (e?.status === 401 && typeof onProfileUnauthorized === 'function') {
          try { await onProfileUnauthorized(viewer) } catch {}
        }
        return null
      })))
      for (const entries of reads) {
        if (!entries) continue
        for (const [id, candidate] of entries) {
          const kept = merged.get(id)
          if (!kept || (candidate._mtime > kept._mtime) || (candidate._jf.live && !kept._jf.live)) merged.set(id, candidate)
        }
      }

      recordPlaying([own, ...reads])
      return [...merged.values()]
    },

    /**
     * Only what is playing, on their own sign-in and every profile they
     * track, left for Now Playing the way getLibrary() leaves it. For a
     * server that just pushed a change (utils/jellyfinSocket.js). Records
     * nothing when any read fails: the last list stands until the next pass.
     */
    async readLive() {
      const profiles = await profileViewers()
      const reads = await Promise.all([self, ...profiles].map((viewer) => readViewer(viewer, { liveOnly: true })))
      recordPlaying(reads)
      return reads.reduce((n, entries) => n + [...entries.values()].filter((e) => e._jf.live).length, 0)
    },

    /**
     * Where to follow this sign-in's sessions list as it changes, or null
     * when the server doesn't push one: a real Jellyfin does, AIOMetadata
     * from 4.3; AIOStreams' socket stays silent. Same device as every other
     * request, so the server sees one SlickSync session, not two.
     */
    async liveSocket() {
      if (serverKind === 'aiostreams') return null
      if (serverKind === 'aiometadata' && !(await aiomAtLeast(base, [4, 3, 0]))) return null
      let url
      try { url = new URL(`${base}/socket`) } catch { return null }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('deviceId', device)
      const { authorizationHeader } = require('./jellyfinAuth')
      return {
        url: url.toString(),
        headers: { Authorization: authorizationHeader({ token, deviceId: device }) },
        // AIOMetadata lists only devices that keep their own socket open; a
        // player that just reports playback shows up in its UserDataChanged
        // (sent on start, pause and stop, never on position ticks) instead.
        userDataHints: serverKind === 'aiometadata',
      }
    },

    /**
     * Says SlickSync's session plays nothing and takes no commands. With its
     * socket open, AIOMetadata would otherwise offer "SlickSync" in its apps'
     * cast menus (it counts any device with a socket as controllable unless
     * told otherwise, and forgets that after 7 days).
     */
    async declareWatchOnly() {
      await call('/Sessions/Capabilities/Full', { method: 'POST', body: { PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false } })
    },

    /**
     * Whether a "played" this server is sent keeps the date it is given:
     * a real Jellyfin does; AIOStreams through a dated stop at the end
     * (watchCopy's markPlayed); AIOMetadata from 4.0 - older ones show today.
     */
    async keepsPlayedDates() {
      if (serverKind !== 'aiometadata') return true
      return aiomAtLeast(base, [4, 0, 0])
    },

    /** What is playing for this user now, straight from the server. */
    async getNowPlaying() {
      return nowPlaying()
    },

    // --- Library writes ---

    /**
     * The server's item for a title SlickSync knows by its own id
     * (tt123 / tt123:1:2). AIOStreams and AIOMetadata build their ids from
     * the title's id, so they are computed and checked; a real Jellyfin is
     * searched through its movies and shows. With `strict`, an AIOStreams or
     * AIOMetadata that could not answer throws instead of reading as "not there".
     */
    async findItem(stremioId, type, { strict = false } = {}) {
      const { base: baseId, season: s, episode: e } = splitStremioId(stremioId)
      const season = s != null && s !== '' ? Number(s) : null
      const episode = e != null && e !== '' ? Number(e) : null
      const wantEpisode = type === 'series' && Number.isInteger(season) && Number.isInteger(episode)
      if (isAio) {
        let failure = null
        for (const version of [0, 1]) {
          const id = encodePackedId({ kind: wantEpisode ? 'episode' : type === 'series' ? 'series' : 'movie', base: baseId, season: wantEpisode ? season : null, episode: wantEpisode ? episode : null, version })
          if (!id) break
          try {
            const item = await call(`/Items/${id}?userId=${userId}`)
            if (item?.Id) return normId(item.Id)
          } catch (e) { if (e.status !== 400 && e.status !== 404) failure = e /* try the next layout */ }
        }
        if (strict && failure) throw failure
        return null
      }
      const kind = type === 'series' ? 'Series' : 'Movie'
      const all = await itemsQuery({ Recursive: 'true', IncludeItemTypes: kind, Fields: 'ProviderIds', Limit: '5000' })
      const match = all.find((it) => stremioIdFromProviderIds(it.ProviderIds) === baseId) || (await openUnseen(baseId, kind))
      if (!match) return null
      if (!wantEpisode) return normId(match.Id)
      const eps = await call(`/Shows/${match.Id}/Episodes?${new URLSearchParams({ userId, season: String(season) })}`)
      const ep = (Array.isArray(eps?.Items) ? eps.Items : []).find((it) => it.IndexNumber === episode && (it.ParentIndexNumber == null || it.ParentIndexNumber === season))
      return ep ? normId(ep.Id) : null
    },

    /**
     * A show's episodes on the server, by the show's own id (tt123, tmdb:1):
     * [{ itemId, season, episode, title, premiere, played }]. Null when the
     * server doesn't have the show.
     */
    async listEpisodes(stremioShowId) {
      const seriesId = await this.findItem(splitStremioId(stremioShowId).base, 'series')
      if (!seriesId) return null
      const data = await call(`/Shows/${seriesId}/Episodes?${new URLSearchParams({ userId, EnableUserData: 'true', Fields: 'PremiereDate,Tags' })}`)
      return (Array.isArray(data?.Items) ? data.Items : [])
        .filter((it) => Number.isInteger(it.ParentIndexNumber) && Number.isInteger(it.IndexNumber))
        .map((it) => ({
          itemId: normId(it.Id),
          season: it.ParentIndexNumber,
          episode: it.IndexNumber,
          title: it.Name || null,
          premiere: it.PremiereDate || null,
          played: it.UserData?.Played === true,
          // Anime filler and recap episodes: AIOStreams says so in its own
          // field (its "fillers" extension), AIOMetadata in the episode's
          // Tags ("Filler", "Recap"; its "Mixed Canon/Filler" still has story
          // in it, so it isn't marked). Other servers never say.
          filler: it.aiostreams?.filler === true || episodeTagged(it, 'Filler'),
          recap: it.aiostreams?.recap === true || episodeTagged(it, 'Recap'),
        }))
    },

    /**
     * "This episode and every aired one before it" in one call instead of one
     * per episode. AIOStreams has it, and so does AIOMetadata (it offers the
     * same extensions); only where the server says so (features.playedUpTo).
     * Its /AIOStreams/ routes take a sign-in, never an API key. Returns false
     * when it isn't there, so the caller goes per episode.
     */
    async playedUpTo(episodeItemId) {
      if (serverKind === 'jellyfin') return false
      const info = await call('/System/Info/Public').catch(() => null)
      if (!info?.aiostreams?.features?.playedUpTo) return false
      await call(`/AIOStreams/PlayedUpTo/${episodeItemId}`, { method: 'POST' })
      return true
    },

    async setPlayed(itemId, played, profile = null) {
      const viewer = await viewerFor(profile)
      return call(`/UserPlayedItems/${itemId}?userId=${viewer.userId}`, { method: played ? 'POST' : 'DELETE' }, viewer)
    },

    /**
     * Everything one sign-in (or household profile) has finished or has in
     * progress, read in full for Copy watch history: movies and episodes,
     * each with the title's own id, the date and the position.
     * Returns [{ itemId, type, id, season, episode, played, playedAt, positionMs, durationMs, name, seriesName }].
     */
    async watchState(profile = null) {
      const viewer = await viewerFor(profile)
      const PAGE = 500
      const pages = async (params) => {
        const all = []
        for (let start = 0; start < 50000; start += PAGE) {
          const items = await itemsQuery({ ...params, StartIndex: String(start), Limit: String(PAGE) }, viewer)
          all.push(...items)
          if (items.length < PAGE) break
        }
        return all
      }
      const fields = { Recursive: 'true', IncludeItemTypes: 'Movie,Episode', Fields: 'ProviderIds', EnableUserData: 'true' }
      const [played, resume] = await Promise.all([
        pages({ ...fields, Filters: 'IsPlayed', SortBy: 'DatePlayed', SortOrder: 'Descending' }),
        pages({ ...fields, Filters: 'IsResumable' }).catch(() => resumeItems(viewer)),
      ])
      const seriesIds = new Set([...played, ...resume].filter((it) => it.Type === 'Episode' && it.SeriesId).map((it) => normId(it.SeriesId)))
      const series = await resolveSeries([...seriesIds], viewer)
      const out = new Map()
      for (const it of [...played, ...resume]) {
        if (!it || (it.Type !== 'Movie' && it.Type !== 'Episode')) continue
        const itemId = normId(it.Id)
        if (out.has(itemId)) continue
        const ud = it.UserData || {}
        const entry = {
          itemId,
          type: it.Type === 'Movie' ? 'movie' : 'episode',
          played: ud.Played === true,
          playedAt: dateMs(ud.LastPlayedDate) || null,
          positionMs: ticksToMs(ud.PlaybackPositionTicks),
          durationMs: lengthMs(it),
          name: it.Name || null,
        }
        if (it.Type === 'Movie') {
          entry.id = movieIdOf(it)
        } else {
          const show = series.get(normId(it.SeriesId))
          const packed = decodePackedId(it.Id)
          entry.id = show?.id || null
          entry.seriesName = it.SeriesName || show?.name || null
          entry.season = Number.isInteger(it.ParentIndexNumber) ? it.ParentIndexNumber : (packed?.season ?? null)
          entry.episode = Number.isInteger(it.IndexNumber) ? it.IndexNumber : (packed?.episode ?? null)
        }
        out.set(itemId, entry)
      }
      // Same id-for-a-name repair as readViewer, for AIOSync's reads.
      const list = [...out.values()]
      const names = require('../utils/titleNames')
      await names.fillNames(list.filter((e) => e.type === 'movie'), {
        getName: (e) => e.name, setName: (e, name) => { e.name = name }, getId: (e) => e.id, getType: () => 'movie',
      }).catch(() => {})
      await names.fillNames(list.filter((e) => e.type === 'episode'), {
        getName: (e) => e.seriesName, setName: (e, name) => { e.seriesName = name }, getId: (e) => e.id, getType: () => 'series',
      }).catch(() => {})
      return list
    },

    /**
     * Which titles this server has at all: the id of each movie and show
     * (tt123, tmdb:1) -> its item id. Only a real Jellyfin has a fixed
     * library to list; AIOStreams and AIOMetadata make any title on request,
     * so they answer null and findItem() is asked instead.
     */
    async titleIndex() {
      if (isAio) return null
      const index = new Map()
      const PAGE = 1000
      for (let start = 0; start < 200000; start += PAGE) {
        const items = await itemsQuery({ Recursive: 'true', IncludeItemTypes: 'Movie,Series', Fields: 'ProviderIds', StartIndex: String(start), Limit: String(PAGE) })
        for (const it of items) {
          const id = stremioIdFromProviderIds(it.ProviderIds) || decodePackedId(it.Id)?.base
          if (id && !index.has(id)) index.set(id, { itemId: normId(it.Id), type: it.Type === 'Series' ? 'series' : 'movie' })
        }
        if (items.length < PAGE) break
      }
      return index
    },

    /**
     * Devices this sign-in can start a title on: its own sessions in any
     * Jellyfin app that takes remote commands (the official apps included),
     * seen in the last 15 minutes. A real Jellyfin, and AIOMetadata from 4.0,
     * which passes the command on to the app; AIOStreams answers the commands
     * but does nothing with them.
     */
    async controllableSessions() {
      if (!(await takesRemoteControl(base, serverKind))) return []
      const sessions = await call(`/Sessions?${new URLSearchParams({ ControllableByUserId: userId, ActiveWithinSeconds: '900' })}`)
      return (Array.isArray(sessions) ? sessions : [])
        .filter((s) => s?.Id && s.SupportsRemoteControl && s.DeviceId !== device)
        // AIOMetadata's main sign-in sees every profile's devices; each
        // person is offered only their own.
        .filter((s) => serverKind !== 'aiometadata' || normId(s.UserId) === normId(userId))
        .map((s) => ({ id: s.Id, device: s.DeviceName || 'A device', client: s.Client || null, playing: s.NowPlayingItem?.Name || null }))
    },

    /** Starts an item on one of controllableSessions(). */
    async playOn(sessionId, itemId) {
      if (!(await takesRemoteControl(base, serverKind))) {
        throw Object.assign(new Error(serverKind === 'aiometadata'
          ? 'AIOMetadata starts a title on a device from version 4.0'
          : 'Only a Jellyfin server or AIOMetadata can start a title on a device'), { status: 400 })
      }
      await call(`/Sessions/${encodeURIComponent(sessionId)}/Playing?${new URLSearchParams({ playCommand: 'PlayNow', itemIds: itemId })}`, { method: 'POST' })
      return true
    },

    /**
     * A show's episodes by the show's item id: [{ itemId, season, episode, aired, missing }].
     * `aired`: when it came out as the server has it (ms), or null. `missing`:
     * a real Jellyfin lists it but has no file for it.
     */
    async episodesOf(seriesItemId) {
      const data = await call(`/Shows/${seriesItemId}/Episodes?${new URLSearchParams({ userId })}`)
      return (Array.isArray(data?.Items) ? data.Items : [])
        .filter((it) => Number.isInteger(it.ParentIndexNumber) && Number.isInteger(it.IndexNumber))
        .map((it) => ({
          itemId: normId(it.Id),
          season: it.ParentIndexNumber,
          episode: it.IndexNumber,
          aired: dateMs(it.PremiereDate) || null,
          missing: serverKind === 'jellyfin' && it.LocationType === 'Virtual',
        }))
    },

    /** Mark played on the date it was really watched (Jellyfin keeps it as the last-played date). */
    async setPlayedAt(itemId, at, profile = null) {
      const viewer = await viewerFor(profile)
      const date = at ? `&datePlayed=${encodeURIComponent(new Date(at).toISOString())}` : ''
      const out = await call(`/UserPlayedItems/${itemId}?userId=${viewer.userId}${date}`, { method: 'POST' }, viewer)
      // Remux marks it played but dates it now, whatever date is sent above;
      // it keeps a date given as the item's user data.
      if (at && serverKind === 'jellyfin' && (await isRemux(base))) {
        await call(`/UserItems/${itemId}/UserData?userId=${viewer.userId}`, { method: 'POST', body: { LastPlayedDate: new Date(at).toISOString() } }, viewer)
      }
      return out
    },

    /** Whether titles the server hasn't saved yet can still be found by IMDb id (Remux). */
    async findsUnseenTitles() {
      return serverKind === 'jellyfin' && isRemux(base)
    },

    /** A title the server hasn't saved yet, found and saved: its item id, or null. */
    async openUnseenTitle(stremioId, type) {
      const item = await openUnseen(splitStremioId(stremioId).base, type === 'series' ? 'Series' : 'Movie')
      return item ? normId(item.Id) : null
    },

    /** An item's runtime (ms), or 0 when the server doesn't say. */
    async runtimeMs(itemId, profile = null) {
      const viewer = await viewerFor(profile)
      const it = await call(`/Items/${itemId}?userId=${viewer.userId}`, {}, viewer).catch(() => null)
      return ticksToMs(it?.RunTimeTicks)
    },

    /** One item's played mark for the sign-in or a household profile: { played, playedAt (ms, 0 unknown), playCount }. */
    async playedState(itemId, profile = null) {
      const viewer = await viewerFor(profile)
      const ud = (await call(`/Items/${itemId}?userId=${viewer.userId}`, {}, viewer))?.UserData || {}
      return { played: ud.Played === true, playedAt: dateMs(ud.LastPlayedDate) || 0, playCount: Number(ud.PlayCount) || 0 }
    },

    /** Put a resume point on an item (0 clears it). */
    async setPosition(itemId, positionMs, profile = null, at = null) {
      const viewer = await viewerFor(profile)
      const body = { PlaybackPositionTicks: Math.max(0, Math.round(Number(positionMs) || 0)) * TICKS_PER_MS }
      if (at) body.LastPlayedDate = new Date(at).toISOString()
      return call(`/UserItems/${itemId}/UserData?userId=${viewer.userId}`, { method: 'POST', body }, viewer)
    },

    async setFavorite(itemId, favorite, profile = null) {
      const viewer = await viewerFor(profile)
      return call(`/UserFavoriteItems/${itemId}?userId=${viewer.userId}`, { method: favorite ? 'POST' : 'DELETE' }, viewer)
    },

    /** Take a title out of Continue Watching without marking it watched. */
    async clearResume(itemId, profile = null) {
      const viewer = await viewerFor(profile)
      return call(`/UserItems/${itemId}/UserData?userId=${viewer.userId}`, { method: 'POST', body: { PlaybackPositionTicks: 0 } }, viewer)
    },

    supportsLibraryWrite: true,

    // Stremio's library is Jellyfin's favourites: adding a title to the
    // library favourites it, removing one unfavourites it.
    async addLibraryItem(changes) {
      for (const change of Array.isArray(changes) ? changes : [changes]) {
        const id = change?._jf?.itemId || await this.findItem(change._id, change.type)
        if (!id) continue
        await this.setFavorite(id, change.removed !== true, change?._jf?.profile || null)
      }
      return { ok: true }
    },

    // Removing a title takes it off the device: out of favourites and out of
    // Continue Watching. What was watched stays watched.
    async removeLibraryItem(changes) {
      const library = await this.getLibrary()
      for (const change of Array.isArray(changes) ? changes : [changes]) {
        const entry = library.find((it) => it._id === change._id)
        const ids = new Set()
        if (entry?._jf?.itemId) ids.add(entry._jf.itemId)
        if (!entry) {
          const found = await this.findItem(change._id, change.type)
          if (found) ids.add(found)
        }
        const profile = entry?._jf?.profile || null
        for (const id of ids) {
          await this.setFavorite(id, false, profile).catch(() => {})
          await this.clearResume(id, profile).catch(() => {})
        }
        if (entry?._jf?.seriesId) await this.setFavorite(entry._jf.seriesId, false, profile).catch(() => {})
      }
      return { ok: true }
    },

    // Likes - no equivalent
    async getLikeStatus() { return null },
    async setLikeStatus() { return null },
  }
}

module.exports = { createJellyfinProvider, stremioIdFromProviderIds, decodePackedId, encodePackedId, ticksToMs, splitStremioId, takesRemoteControl, aiomAtLeast, UP_NEXT_MS }
