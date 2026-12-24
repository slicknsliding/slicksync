// "Also mark it unwatched in <app>" on Remove from Activity
// (utils/removeViewing.js), for Stremio, Nuvio, Jellyfin and AIOStreams.
//
// Unlike AIOMetadata (removeViewingApps.js), these apps keep one watched mark
// per film or episode, not each viewing. So the switch can only take the mark
// away: the film (or that episode) turns unwatched in the app, along with any
// earlier watch it stood for. The question says so when SlickSync's own
// history has the title on another day (otherDay).
//
// What each does, and how the Trash puts it back:
//   - Stremio: the library item's watched flags (a film) or that episode's
//     bit (watchCopy/stremioWatched.js). The item as it was is kept: the Trash
//     puts it back exactly, or - when the item changed since (they watched
//     more of the show) - only the mark again.
//   - Nuvio: the watched entry on the profile it was watched on is deleted;
//     the Trash adds it back with its date.
//   - Jellyfin, AIOStreams: the item is marked unplayed for the sign-in or the
//     household profile it was watched on; the Trash marks it played on its
//     date again (AIOStreams through a dated stop, as Copy watch history does).
// Only the watched mark changes: resume points and the library stay as they are.

const { showVideos, nuvioId, markPlayedOn } = require('./watchCopy/adapters')
const { readWatched, writeWatched } = require('./watchCopy/stremioWatched')
const { plainId, userIdOf } = require('./profileKeys')

const NAMES = { stremio: 'Stremio', nuvio: 'Nuvio', jellyfin: 'Jellyfin', aiostreams: 'AIOStreams' }
const KEYS = Object.keys(NAMES)

const msOf = (v) => {
  if (v == null || v === '') return 0
  const n = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(n) ? n : 0
}
const numOrNull = (v) => (v == null || v === '' ? null : Number(v))

function defaultDeps(accountId) {
  return require('./removeViewingApps').defaultDeps(accountId)
}

/** Season and episode from an episode's id (tt123:1:2), or null. */
function episodeOf(videoId) {
  const parts = String(videoId || '').split(':')
  if (parts.length < 3) return null
  const season = Number(parts[parts.length - 2])
  const episode = Number(parts[parts.length - 1])
  return Number.isInteger(season) && Number.isInteger(episode) ? { season, episode } : null
}

/** Their sign-in a switch is for, or null (one per app: their own and the ones a merge gave them). */
function rowFor(rows, key) {
  if (key === 'stremio') return rows.stremio?.stremioAuthKey ? rows.stremio : null
  if (key === 'nuvio') return rows.nuvio?.nuvioRefreshToken ? rows.nuvio : null
  const j = rows.jellyfin
  if (!j?.jellyfinToken) return null
  const kind = j.jellyfinServerKind || 'jellyfin'
  return (key === 'jellyfin' && kind === 'jellyfin') || (key === 'aiostreams' && kind === 'aiostreams') ? j : null
}

async function signInsOf(prisma, accountId, userId) {
  return (await require('./watchCopy').personWithSignIns(prisma, accountId, userId)).rows
}

function plainError(e) {
  const m = String(e?.message || '')
  if (e?.code === 'PROVIDER_AUTH_EXPIRED' || e?.status === 401 || /authenticat|unauthori[sz]ed|invalid auth|session does not exist|not signed in/i.test(m)) {
    return 'that sign-in needs reconnecting'
  }
  return m || 'it did not answer'
}

/** The switches this person's sign-ins can have: [{ key, name }]. Read from SlickSync alone. */
async function marksFor(prisma, accountId, userId) {
  try {
    const rows = await signInsOf(prisma, accountId, userId)
    return KEYS.filter((key) => rowFor(rows, key)).map((key) => ({ key, name: NAMES[key] }))
  } catch {
    return []
  }
}

/**
 * Another day SlickSync has them watching this title (that episode, for a
 * show) - the latest, as YYYY-MM-DD - or null. Marking it unwatched in the
 * app takes that watch away there too, so the question names it.
 */
async function otherDay(prisma, accountId, userId, { itemId, videoId = null, day } = {}) {
  if (!itemId || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null
  const rows = await prisma.watchActivity.findMany({
    where: { accountId, userId, itemId, watchTimeSeconds: { gt: 0 }, ...(videoId ? { videoId } : {}) },
    select: { date: true },
    orderBy: { date: 'desc' },
    take: 60,
  })
  for (const r of rows) {
    const d = new Date(r.date).toISOString().slice(0, 10)
    if (d !== day) return d
  }
  return null
}

// ---------------------------------------------------------------- per app

// The Nuvio profile a viewing was watched on. Nuvio knows its profiles by name
// alone, so it is looked up by the name the viewing carries, also when the
// viewing names a household profile by its id (utils/profileKeys.js). A name
// Nuvio doesn't have is their own profile.
async function nuvioProfileOf(provider, row, name) {
  const own = Number(row.nuvioProfileId) > 0 ? Number(row.nuvioProfileId) : 1
  if (!name) return own
  const list = await provider.getProfiles().catch(() => [])
  const want = String(name).trim().toLowerCase()
  const hit = list.find((p) => String(p?.name || '').trim().toLowerCase() === want)
  const index = Number(hit?.profile_index ?? hit?.profileIndex)
  return Number.isInteger(index) && index > 0 ? index : own
}

// A household profile on an AIOStreams sign-in. A viewing that has the
// profile's key names it by its id on the server ("id:<user id>",
// utils/profileKeys.js): that user is asked, whatever it is called now, and
// one that isn't signed in is refused by the server instead of the main
// profile being marked. The sign-in's own user is the main profile.
// A viewing without a key goes by the name it carries, as before: one of
// theirs that isn't signed in keeps its name, so it is refused too, and any
// other label (a source, a profile renamed before it had a key) is the main
// sign-in.
async function jellyfinProfileOf(prisma, row, userId, label, deps) {
  if (!label || (row.jellyfinServerKind || 'jellyfin') === 'jellyfin') return null
  const id = userIdOf(label)
  if (id) return id === plainId(row.jellyfinUserId) ? null : label
  const tracked = await require('./jellyfinProfiles').trackedProfiles(prisma, (t, o) => deps.decrypt(t, o), userId).catch(() => null)
  if (tracked?.some((p) => p.name === label)) return label
  let theirs
  try {
    theirs = await prisma.jellyfinProfile.findFirst({ where: { ownerUserId: userId, name: label }, select: { id: true } })
  } catch {
    throw new Error('Could not load the household profiles')
  }
  return theirs ? label : null
}

const sameEpisode = (w, ep) => (ep
  ? numOrNull(w.season) === ep.season && numOrNull(w.episode) === ep.episode
  : w.season == null && w.episode == null)

// Each returns what the Trash needs to put the mark back, null when the app
// had no watched mark for it, or { failed } with a reason.
const TAKE = {
  async stremio(provider, { itemId, videoId, deps }) {
    const library = await provider.getLibrary()
    const item = (Array.isArray(library) ? library : []).find((it) => it?._id === itemId)
    if (!item) return null
    const before = JSON.parse(JSON.stringify(item))
    const next = JSON.parse(JSON.stringify(item))
    const st = next.state = next.state || {}
    if (!videoId) {
      if (!((Number(st.timesWatched) || 0) > 0 || (Number(st.flaggedWatched) || 0) > 0)) return null
      st.timesWatched = 0
      st.flaggedWatched = 0
    } else {
      const ids = await showVideos(itemId, deps.fetch)
      if (!ids) return { failed: 'Stremio has no episode list for this show' }
      const set = readWatched(st.watched, ids)
      if (!set.has(videoId)) return null
      set.delete(videoId)
      st.watched = writeWatched(set, ids)
    }
    next._mtime = new Date(deps.now || Date.now()).toISOString()
    await provider.addLibraryItem([next])
    return { id: itemId, videoId: videoId || null, before, mtime: next._mtime }
  },

  async nuvio(provider, { row, itemId, ep, profileName }) {
    const profileId = await nuvioProfileOf(provider, row, profileName)
    const state = await provider.getWatchState(profileId)
    const found = (state?.watched || []).filter((w) => nuvioId(w) === itemId && sameEpisode(w, ep))
    if (!found.length) return null
    // An entry Nuvio keeps under a bare "tmdb"/"kitsu" id can't be deleted by
    // its key without touching others like it.
    if (found.some((w) => w.content_id !== itemId)) return { failed: 'Nuvio keeps this title in a way SlickSync can’t change' }
    await provider.deleteWatchedItems(profileId, [{ content_id: itemId, ...(ep ? { season: ep.season, episode: ep.episode } : {}) }])
    const w = found.reduce((a, b) => (msOf(b.watched_at) > msOf(a.watched_at) ? b : a))
    return {
      profileId,
      entry: {
        content_id: itemId, content_type: w.content_type || (ep ? 'series' : 'movie'), title: w.title || '',
        season: ep ? ep.season : null, episode: ep ? ep.episode : null, watched_at: msOf(w.watched_at) || null,
      },
    }
  },

  async jellyfin(provider, { prisma, row, userId, itemId, videoId, profileLabel, deps }) {
    const profile = await jellyfinProfileOf(prisma, row, userId, profileLabel, deps)
    const id = await provider.findItem(videoId || itemId, videoId ? 'series' : 'movie')
    if (!id) return null
    const was = await provider.playedState(id, profile)
    if (!was.played) return null
    await provider.setPlayed(id, false, profile)
    return { itemId: id, at: was.playedAt || null, profile }
  },
}

// Each returns how many marks it put back.
const PUT = {
  async stremio(provider, record, deps) {
    const library = await provider.getLibrary()
    const cur = (Array.isArray(library) ? library : []).find((it) => it?._id === record.id)
    const now = new Date(deps.now || Date.now()).toISOString()
    let back
    if (!cur || cur._mtime === record.mtime) {
      back = { ...record.before, _mtime: now }
    } else {
      // Changed since (they watched more): keep that, and only mark it again.
      back = JSON.parse(JSON.stringify(cur))
      const st = back.state = back.state || {}
      if (!record.videoId) {
        st.timesWatched = Math.max(1, Number(st.timesWatched) || 0)
        st.flaggedWatched = 1
      } else {
        const ids = await showVideos(record.id, deps.fetch)
        if (!ids) return 0
        const set = readWatched(st.watched, ids)
        if (set.has(record.videoId)) return 1
        set.add(record.videoId)
        st.watched = writeWatched(set, ids)
      }
      back._mtime = now
    }
    await provider.addLibraryItem([back])
    return 1
  },

  async nuvio(provider, record) {
    const e = record.entry
    await provider.pushWatchedItems(record.profileId, [{ ...e, watched_at: e.watched_at || Date.now() }])
    // Nuvio can refuse an entry dated before it was last deleted; sent again
    // dated now, so the restore lands.
    const state = await provider.getWatchState(record.profileId).catch(() => null)
    const ep = e.season != null ? { season: e.season, episode: e.episode } : null
    if (state && !(state.watched || []).some((w) => w.content_id === e.content_id && sameEpisode(w, ep))) {
      await provider.pushWatchedItems(record.profileId, [{ ...e, watched_at: Date.now() }])
    }
    return 1
  },

  async jellyfin(provider, record) {
    await markPlayedOn(provider, record.itemId, record.at, record.profile)
    // AIOStreams refuses an event older than the title's own last activity
    // (the unplayed mark): marked played now instead.
    const st = await provider.playedState(record.itemId, record.profile).catch(() => null)
    if (st && !st.played) await provider.setPlayedAt(record.itemId, null, record.profile)
    return 1
  },
}
const handlerKey = (key) => (key === 'aiostreams' ? 'jellyfin' : key)

/**
 * Marks the viewing's title (or episode) unwatched in one of their apps.
 * Returns { key, name, outcome, message?, record? } - outcome 'unwatched',
 * 'none' (it wasn't marked watched there), 'unavailable' or 'failed';
 * `record` is what the Trash needs to put it back.
 *
 * `profileLabel` is the profile the viewing was recorded under, a household
 * profile by its id where the viewing has one; `profileName` is the name the
 * viewing carries, for Nuvio (the label itself when only a name is known).
 */
async function takeBack(prisma, accountId, userId, key, { itemId, videoId = null, profileLabel = null, profileName = profileLabel } = {}, deps = defaultDeps(accountId)) {
  const name = NAMES[key]
  const out = (outcome, extra = {}) => ({ key, name, outcome, ...extra })
  try {
    const row = rowFor(await signInsOf(prisma, accountId, userId), key)
    if (!row) return out('unavailable')
    const ep = videoId ? episodeOf(videoId) : null
    if (videoId && !ep) return out('none')
    const provider = deps.createProvider(row, { prisma })
    if (!provider) return out('failed', { message: 'that sign-in needs reconnecting' })
    const done = await TAKE[handlerKey(key)](provider, { prisma, accountId, userId, row, itemId, videoId, ep, profileLabel, profileName, deps })
    if (!done) return out('none')
    if (done.failed) return out('failed', { message: done.failed })
    return out('unwatched', { record: { key, userId, ...done } })
  } catch (e) {
    return out('failed', { message: plainError(e) })
  }
}

/** From the Trash: puts back the mark takeBack took away. Returns how many. */
async function putBack(prisma, accountId, record, deps = defaultDeps(accountId)) {
  if (!NAMES[record?.key]) return 0
  const row = rowFor(await signInsOf(prisma, accountId, record.userId), record.key)
  const provider = row && deps.createProvider(row, { prisma })
  if (!provider) return 0
  return PUT[handlerKey(record.key)](provider, record, deps)
}

module.exports = { marksFor, otherDay, takeBack, putBack, KEYS, NAMES }
