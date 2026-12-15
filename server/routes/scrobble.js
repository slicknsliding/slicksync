const express = require('express')

// Trakt-compatible scrobble API - lets third-party players that already
// know how to scrobble to Trakt (Infuse, Kodi's Trakt plugin, various VLC/
// mobile-player integrations) write into SlickTrax's history instead, by
// pointing their "custom Trakt server" base URL at this instance and using
// a SlickSync-issued per-user API key as the bearer token. Request bodies
// deliberately mirror Trakt's own real shape ({ movie: { ids: { imdb } } }
// or { show: { ids: { imdb } }, episode: { season, number } }, progress as
// a 0-100 percentage) so an app's existing Trakt integration needs no
// changes beyond the base URL and token.
//
// /start and /pause are ephemeral, matching Trakt's own semantics - they
// don't write history, just acknowledge (a player may call them many times
// per session as progress updates). Only /stop, when progress crosses the
// same 80% "counts as watched" threshold Trakt itself uses, actually writes
// a MovieWatchHistory/EpisodeWatchHistory row, through utils/discreteWatch.js.
// That is a deliberately separate, simpler writer from metricsProcessor.js's recordMovieWatch/
// recordEpisodeWatch - those are tuned for continuous LIBRARY POLLING
// (inferring whether something is "actually watched" from partial,
// possibly-stale position data across many polls), which doesn't apply
// here: a scrobble stop is one discrete, explicit "I just finished this"
// event, not something to infer.
module.exports = ({ prisma }) => {
  const router = express.Router()

  const { createUserApiKeyMiddleware } = require('../middleware/userApiKey')
  router.use(createUserApiKeyMiddleware(prisma))
  // Scrobbling has no session-based fallback the way admin UI routes do -
  // the middleware above only sets req.appUserId on a valid key and
  // otherwise silently continues, so a missing/invalid key must be
  // rejected explicitly here rather than falling through to an
  // account-wide, no-specific-user write.
  router.use((req, res, next) => {
    if (!req.appUserId) return res.status(401).json({ error: 'invalid_grant', error_description: 'Missing or invalid API key' })
    next()
  })

  // Resolves the { movie: {...} } | { show: {...}, episode: {...} } body
  // shape into { ids, itemType, season, episode, title }. History is keyed on
  // the IMDb id (the one identifier every provider in this codebase already
  // keys on); a player that sends only a TMDb or TVDB number gets it turned
  // into the IMDb id at /stop with the account's TMDb key (scrobbleIds.js).
  const { usableIds, imdbIdFor } = require('../utils/scrobbleIds')
  const NEEDS_IDS = 'movie.ids (imdb, tmdb or tvdb) or show.ids + episode.season/number is required'
  function resolveScrobbleTarget(body) {
    const movieIds = usableIds(body?.movie?.ids)
    if (movieIds) {
      return { ids: movieIds, itemType: 'movie', title: body.movie.title || null, season: null, episode: null }
    }
    const showIds = usableIds(body?.show?.ids)
    if (showIds && body?.episode) {
      const season = Number(body.episode.season)
      const episode = Number(body.episode.number)
      if (!Number.isFinite(season) || !Number.isFinite(episode)) return null
      return { ids: showIds, itemType: 'series', title: body.show.title || null, season, episode }
    }
    return null
  }

  async function handleEphemeral(req, res) {
    const target = resolveScrobbleTarget(req.body)
    if (!target) {
      return res.status(400).json({ error: 'invalid_request', error_description: NEEDS_IDS })
    }
    const progress = Number(req.body?.progress)
    res.json({
      action: req.path.replace('/', ''),
      progress: Number.isFinite(progress) ? progress : 0,
      [target.itemType]: target.itemType === 'movie' ? req.body.movie : req.body.show,
    })
  }

  router.post('/start', handleEphemeral)
  router.post('/pause', handleEphemeral)

  const WATCHED_THRESHOLD_PERCENT = 80

  router.post('/stop', async (req, res) => {
    try {
      const target = resolveScrobbleTarget(req.body)
      if (!target) {
        return res.status(400).json({ error: 'invalid_request', error_description: NEEDS_IDS })
      }
      const progress = Number(req.body?.progress)
      const accountId = req.appAccountId || 'default'
      const userId = req.appUserId
      const watched = Number.isFinite(progress) && progress >= WATCHED_THRESHOLD_PERCENT

      if (!watched) {
        return res.json({ action: 'stop', progress: Number.isFinite(progress) ? progress : 0, [target.itemType]: target.itemType === 'movie' ? req.body.movie : req.body.show })
      }

      const found = await imdbIdFor(prisma, accountId, target.ids, target.itemType)
      if (!found.imdb) {
        const why = found.reason === 'no-key'
          ? 'Only a TMDb or TVDB id was sent; SlickSync needs a TMDb key in its Settings to match those'
          : 'Could not find an IMDb id for this title'
        return res.status(422).json({ error: 'unprocessable', error_description: why })
      }
      target.itemId = found.imdb

      // Shared with the Watch State exchange (utils/watchState.js), so the two
      // ways an outside player reports a finished title record it the same way.
      const { recordDiscreteWatch } = require('../utils/discreteWatch')
      const result = await recordDiscreteWatch(prisma, {
        accountId,
        userId,
        itemId: target.itemId,
        itemType: target.itemType,
        season: target.season,
        episode: target.episode,
        title: target.title,
        completed: true,
        watchedAt: new Date(),
        moveForward: true,
        profileLabel: 'Scrobbled',
      })
      if (!result.ok) {
        return res.status(422).json({ error: 'unprocessable', error_description: 'Could not resolve a title for this IMDb id' })
      }

      res.status(201).json({
        action: 'stop',
        progress,
        [target.itemType]: target.itemType === 'movie' ? req.body.movie : req.body.show,
      })
    } catch (error) {
      console.error('Error handling scrobble stop:', error)
      res.status(500).json({ error: 'server_error', error_description: 'Failed to record scrobble' })
    }
  })

  return router
}
