# SlickSync

SlickSync is a fork of [Syncio](https://github.com/iamneur0/syncio) by **neur0** — a Stremio addon and user
management system. (Additional feature ideas credited to [AIOManager](https://github.com/Sonicx161/AIOManager) by
**Sonicx161**.) This fork adds:

- A **Nuvio** provider alongside the original Stremio provider (auth, connect, OAuth flows).
- A credential **Vault** for storing/managing account secrets.
- Live **Now Playing** + watch history via an AIOStreams proxy integration (see Watch tracking below).
- A custom **Slick** theme and full rebrand (logo, badges, UI polish) on top of upstream Syncio.

Repo: `github.com/slicknsliding/slicksync` — **public**. Never commit real credentials, personal emails,
private hostnames, or instance UUIDs — including in code comments, example values, test fixtures, or one-off
scripts. (An `archive/` folder of dead patch scripts was removed for exactly this: it leaked an email and an
instance UUID.) Use placeholders like `someuser@example.com` / `example.com` in comments and tests.
Runtime config comes from env vars — see the compose file, not the repo.

[DOCKER.md](DOCKER.md) describes the image and what runs in it; [API.md](API.md) documents the external API. [README.upstream.md](README.upstream.md) is kept as upstream credit.

## Deploy flow

The host-level VPS compose service is configured with BOTH an `image:` (a published GHCR tag) and a local
`build:` context — either pulling the published image or rebuilding locally from source produces a working
deploy, but they are two different, non-interacting paths. Since pushing a `beta-vX.Y.Z` tag publishes a real
image to GHCR (`.github/workflows/beta-release.yml`) on every tagged commit, the current, correct, and
only-needed deploy flow is the **pull path** — it does not touch the local git checkout at all, so **no
`git pull` step is needed**:

1. Edit code locally on Windows (this checkout).
2. Commit, push to GitHub (`origin` = `github.com/slicknsliding/slicksync.git`), tag `beta-vX.Y.Z`, push the tag —
   this triggers `.github/workflows/beta-release.yml`, which builds and publishes `ghcr.io/slicknsliding/slicksync:beta`.
3. Once that GitHub Actions run succeeds, on the VPS, in `/opt/docker`:
   ```
   docker compose --profile slicksync pull slicksync
   docker compose --profile slicksync up -d --force-recreate
   ```

The older `git pull` + `docker compose --profile slicksync up -d --build` sequence (run from
`/opt/docker/build/slicksync`) still works — it rebuilds the image locally from that git checkout instead of
using GHCR — but is redundant now and shouldn't be needed; don't run both paths back-to-back, since the second
one rebuilds everything again from source. Always verify a deploy actually landed the new code by checking
inside the running container (`docker exec slicksync ...`) rather than trusting compose's pull/up output alone —
`up -d --build` with no actual `build:` changes, or a stale local image cache, can both report success while
running old code.

There is no separate migration step to run by hand — see below.

Note: `docker-compose.private.yml` / `docker-compose.public.yml` in this repo (see Directory structure below) are
repo-local files for building/running standalone (`docker compose -f docker-compose.private.yml up -d --build`,
per [README.md](../README.md)) — neither defines a `slicksync` profile. The actual VPS deploy commands above target a
host-level compose file that lives outside this repo (elsewhere under `/opt/docker/`, likely orchestrating several
apps), which gates this service behind a `slicksync` profile. If the VPS deploy command ever needs to change,
check that host-level file, not the compose files checked into this repo.

## Cutting a release

1. Add an entry to the top of `client/public/changelog.json` (it renders in the app under **Changelog**).
2. Bump `version` in `package.json` to match. `node scripts/release-check.js vX.Y.Z` checks the two agree.
3. Push an annotated `vX.Y.Z` tag on `main`. `private-release.yml` and `public-release.yml` build and publish the images.

## Watch tracking: two signals, one job each

Now Playing / History / Watch Time are fed by **two independent pipelines**. Which one owns what is not arbitrary —
each was chosen because the other physically cannot do that job. Changing this split has repeatedly reintroduced
old bugs, so read this before touching it.

| Signal | Source | Owns | Why not the other |
|---|---|---|---|
| **Proxy** (`proxyStreamMonitor.js`) | Polls AIOStreams' built-in proxy stats every 30s | **Live presence only**: Now Playing + the instant "started watching" Discord notification | It sees streams open/close in real time, but is blind to anything routed outside the proxy (e.g. usenet via newznab) |
| **Native** (`sessionTracker.js`, `metricsProcessor.js`) | Polls the provider's own library/watch state every 1m | **The record**: History, duration, Watch Time — for *every* source, usenet included | The provider only checkpoints at pause/stop, so it learns of a session late and then holds it "active" for ~18min (`isActivelyWatching()`'s freshness window, `sessionTracker.js`) — useless as a liveness signal |

Rules that keep falling out of this, each fixing a real reported bug:

- **The proxy must never write watch history or durations.** A proxy connection's wall-clock lifetime is not watch
  time (AIOStreams keeps stale connections alive for hours; a 5-minute view once recorded as 22h, then accumulated
  across replays and inflated Watch Time Today to 54h). Native's `overallTimeWatched` deltas are the only real
  duration source.
- **Stremio's `state.lastWatched` stays at the moment a title was opened** (measured 2026-11-02); only `_mtime` and the position move. `stremioSaves.js` reads pause, play and the end of a video from those saves, and keeps a session open from its last real save. A change of position is what counts as a save: `_mtime` alone also moves on library edits, and it never feeds watch time.
- **Native must never be the sole basis for Now Playing.** Its freshness window kept an already-exited stream
  showing as playing for ~18 minutes (widened from 15min on 2026-07-20, see `isActivelyWatching()` in
  `sessionTracker.js` for the tuning history) — and a single pause is enough to (re)start that window, confirmed
  against real production data, so a paused-but-not-stopped session can show as "playing" for the same length of
  time. `proxyNowPlaying.js`'s `RECENTLY_CLOSED_MS` must stay comfortably above this window — it was bumped in the
  same change to keep the same margin.
- **`mergeProxyNowPlaying` reconciles them per-title, not per-user.** The proxy is authoritative only for content it
  actually carries: it replaces native's entry for a title it's carrying, and suppresses native's *stale echo* of a
  title it recently finished. A title the proxy never carried (usenet) is left alone — native is the only truth for
  it. Suppressing per-user instead blanks out unrelated usenet playback.
- **Duration merges take `max()`, not `sum()`.** Both pipelines observe the *same* minutes; summing double-counted.
- **Recording a delta and advancing the snapshot baseline must be one transaction** — a restart between them made
  the next poll re-record the identical delta.
- **`state.timeOffset`/`timeWatched` and `state.overallTimeWatched` are NOT interchangeable, despite
  `sessionTracker.js` treating them as a `??` fallback chain in several places.** `timeOffset`/`timeWatched` is a
  per-item playback position, bounded by that item's own `state.duration` — safe to read at a single point in
  time. `overallTimeWatched` is cumulative across the account's whole viewing history and can run to absurd values
  (confirmed real example in `stremioWatchedDecoder.js`: `timeOffset` ≈ the current episode's ~54min runtime,
  `overallTimeWatched` ≈ 28.6 **hours** on the same item). `metricsProcessor.js`'s `processLibraryItem` once treated
  a first-ever `overallTimeWatched` observation as "today's delta" and caused a confirmed 16.5-hour single-entry
  bug — **that incident is about `overallTimeWatched` specifically, not a blanket rule against ever reading a
  first-observed value.** `sessionTracker.js`'s session-create path now seeds `durationSeconds` from
  `state.timeOffset` (capped against `state.duration` as a safety net) precisely because that field doesn't have
  the same risk — added 2026-07-17 to fix single-sitting, no-pause watches (Nuvio/Stremio only checkpoint at
  pause/stop - true of Nuvio; Stremio also saves on a timer, see `stremioSaves.js` - so a straight-through watch produces exactly one checkpoint, and the position-delta computed
  elsewhere in this file needs a second one to produce anything at all otherwise). Do **not** extend this same
  seeding to anything that reads `overallTimeWatched` directly (including `metricsProcessor.js`'s WatchActivity
  delta computation) — that field genuinely needs two observations to diff safely.
- **WatchActivity's delta baseline is the running max `overallTimeWatched` ever seen for an item, not just the
  single most recent snapshot.** Nuvio's multi-profile merge (`providers/nuvio.js`) falls back to an empty
  progress array when one profile's `sync_pull_watch_progress` call fails transiently — if a *different* profile
  that watched the same item long ago is fetched successfully that same poll, its old frozen reading can briefly
  become the only available data for that item, then self-correct next poll. Comparing against only the prior
  snapshot treated that recovery as new watching (confirmed real case: a snapshot dropped 6543120→909494 across
  profile-fetch failures, then "recovered" to 6389553 — a value already recorded six days earlier — producing a
  bogus 5480-second/91-minute entry that inflated "Watch Time Today"). `getMaxSeen()` fixes this by
  construction: recovering to a previously-seen value can never register as progress. Added 2026-07-18; a rewatch
  that resets progress to near-zero and climbs back up is also suppressed under this rule, an accepted tradeoff
  consistent with the "one History row per title" design. `scripts/reconcile-stale-snapshot-spikes.js` flags
  already-written oversized rows from before this fix, for review.
- **Stremio watch time is read from `state.timeWatched`, not only `overallTimeWatched`.** On the Stremio app measured
  2026-11-02, `overallTimeWatched` stayed at 0 through a whole first episode and only took in a video's time when the
  title moved on to the next, so it recorded nothing. `timeWatched` (time played in the current video) grows while
  playing; `WatchSnapshot.timeWatched` keeps its per-video high-water mark, and a pass counts the larger of the two
  deltas, never their sum. First sighting of a video's counter, an episode change and a drop all add nothing.
- **Progress carried over from somewhere else books nothing; the baseline still moves to it.** Two cases in
  `processLibraryItem`: an item still exactly as Copy watch history / Keep in step wrote it (`ownWrites.isOwn`,
  checked under the login and under the person it records for), and a jump of 10+ minutes that lands within 90 s
  of the position another sign-in on the account holds for the same video in the last 2 account days
  (`carriedFromElsewhere`), unless it is in the last 10% of a known runtime (finishing puts every app at the end).
  Confirmed real case 2026-11-15: a Nuvio profile went 7m -> 1h59m two minutes after an AIOStreams-Jellyfin
  sign-in reached that spot, and the 1h52m was booked a second time. Accepted tradeoff: two people on separate
  sign-ins who stop at the same spot within 90 s - the later one processed gets nothing for that stretch.
- **A checkpoint at the end of the runtime is the one that means "stopped".** The freshness window exists
  because a checkpoint cannot tell a pause from a stop, but a position in the last 2% of `state.duration`
  (`hasReachedEnd()` in `sessionTracker.js`) is playback that ended. Such a session is still created or updated
  (duration, History), then closed on that poll instead of lingering in Now Playing for the whole window - and it
  is not reactivated while the provider keeps reporting that same final position. `metricsBuilder.js` leaves such
  a session out of Now Playing in the meantime. Pinned by `test/sessionTracker.test.js`.
- **A move of the position is worth only new ground, and never more than the real time since the last move.**
  Both counters follow it: the per-day record (`metricsProcessor.js`: high-water mark, plus the real-time cap for
  Jellyfin and for Nuvio via `state.savedAtStops`) and the session figure (`watchCredit.js`). Adding up every forward
  move booked a skipped credits sequence and a second device's older saved spot as viewing (56m shown for 28 played).
  A film played again after reaching its end starts a new high-water mark.
- **A sitting's first save counts no more than the time since its stream opened** (`streamStart.js`, both counters).
  Nuvio never reports play being pressed, so open-skip-pause looked like viewing. The opening is the EARLIEST one
  since the last save, from AIOStreams' own history (`fetchStreamHistory`), never the stream open now: players that
  read in bursts get a new stream every few minutes, and its start would cut an hour to a minute. Measured to now,
  not the device's save time. Anything not known (no stream, no history) leaves the figure as it was.
- **A card for an earlier day carries `day` (the date) and a midday-UTC `watchedAt`**, never server-local midnight: on a
  UTC server that is the evening before for anyone west of it, and the card was filed a day early.
- **Day bucketing goes through `dateUtils.js`**, never `toISOString()` (which is always UTC). See Timezone below.

## Timezone

Background pollers have no request context to infer a viewer's timezone from, so "today" is an explicit setting:
`AppAccount.sync.accountTimezone` (Settings → Privacy & Display), read via `resolveAccountTimezone()` in
[server/utils/dateUtils.js](../server/utils/dateUtils.js), defaulting to `ACCOUNT_TIMEZONE` env / `America/Los_Angeles`.
Anything deciding what day something happened must use `getAccountDateString()`.

The Settings page auto-fills this from the browser's own `Intl.DateTimeFormat().resolvedOptions().timeZone` the
first time anyone opens Settings on an account that's never had one explicitly saved (tracked via the
`accountTimezoneIsDefault` flag `GET /api/settings` returns) and immediately persists it - so in practice nobody
has to manually pick from the dropdown, but the *stored* value is still what every background job reads, per the
paragraph above. Change it manually if you ever travel or move.

## Notifications

One Discord webhook, configured once in Settings → Notifications, with per-type toggles on `AppAccount.sync`:
`notifyOnActivity` / `notifyOnSync` / `notifyOnInvite` / `notifyOnVault`. Vault alerts ride the same webhook
(`vaultMonitor.js`) — there is deliberately no separate Vault notification config. The "started watching"
notification fires from the **proxy** (instant); the native pipeline must not also send it (it fired at stop time,
which read as an end-of-watch notification).

## Posters

- Native/library items: the provider's own poster, with a Cinemeta-by-ID backfill (`libraryHelpers.js`).
- Proxy-detected items (filename-parsed title only): **strict** Cinemeta title search —
  `searchCinemetaPosterByTitle()` returns a poster *only* on an exact normalized-title match, plus an exact year
  match when the filename carries a year. No confident match ⇒ no poster, never a guessed one. A previous fuzzy
  lookup (the removed AIOMetadata integration) routinely picked the wrong same-titled film.
- Jellyfin-compatible servers: metahub for IMDb ids; titles with no IMDb id use the server's own Primary image
  (`jellyfinImages.js`), with the image tag in the address so new art is a new cache entry. `/api/img` lets those
  exact addresses through on a private server only on instances allowed to reach private addresses, and never
  follows a redirect from one.

## AIOStreams configurations: what SlickSync writes

SlickSync holds the configuration password for people added with it, and reads their configuration every 30
minutes for outside changes (`aiostreamsConfig.js`). It writes only five things, each through `writeConfig`,
preceded by `noteOutsideChanges` and followed by `rebaseline` so the write is never reported as an outside change:
profile variants (`aioProfileVariants.js`), debrid keys matching a rotated Vault key for people opted in
(`aioServiceKeys.js`), the SlickTrax link when AIOStreams watch history is turned on (`aioSlickTrax.js`), and
household users added from the household card or their PINs changed (`aioHousehold.js` - personas are matched by
id, never name, through AIOStreams' own `sha256("jellyfin-persona:<uuid>:<id>")` user id), and an earlier version
put back from the configuration's history (`aioConfigHistory.js`, keeping today's services, household users and
API keys by default). Every version seen is kept in `AioConfigSnapshot`, encrypted with the account key (it holds
debrid keys) and listed in `scripts/consolidate-encryption-keys.js`.
AIOStreams replaces the whole configuration on save, so each write changes only its own part of what it just read.
Anything new that writes to a configuration follows the same sequence and is added here and to the header of
`aiostreamsConfig.js`.

## Database: SQLite in "private" instance mode

- This deployment always runs with `INSTANCE=private`, using SQLite. The Postgres schema
  (`prisma/schema.postgres.prisma`) exists for the upstream "public" multi-tenant mode but is not used here.
- Active schema: [prisma/schema.sqlite.prisma](../prisma/schema.sqlite.prisma). The Dockerfile copies whichever
  schema matches `INSTANCE` to `prisma/schema.prisma` at build time.
- **Schema changes require an image rebuild, not a manual migration.** [scripts/start.sh](../scripts/start.sh) runs
  automatically on container boot and does `bunx prisma db push --schema ... --accept-data-loss` (skipping
  `migrate deploy`, which is Postgres-only). So: edit the sqlite schema, commit, push, `git pull` + rebuild on the
  VPS, and `db push` applies it on startup.
- DB file lives at `/app/data/sqlite.db` inside the container (mounted volume in the VPS compose file).

## Directory structure

```
server/                  Express backend (entry: server/index.js)
  routes/                One router per API area (see below)
  providers/              stremio.js, stremioAuth.js, nuvio.js, nuvioAuth.js, supabase.js, index.js
  middleware/             auth.js, accountScoping.js, errorHandler.js, userApiKey.js, validation.js
  utils/                  helpers/, handlers/, shared utility modules
client/                  Next.js frontend (App Router)
  app/(admin)/           Authenticated admin UI — see routes below
  app/(public)/          login/, invite/ — unauthenticated pages
  app/(user)/            user/ — end-user self-service pages
  components/            admin/, invite/, layout/, modals/, providers/, ui/, user/
  lib/                   hooks/, shared client-side utilities
prisma/
  schema.sqlite.prisma   Active schema for this (private) deployment
  schema.postgres.prisma Upstream "public" mode schema, unused here
  migrations/            Postgres migration history (not used for the private/SQLite path)
scripts/start.sh         Container entrypoint: picks schema by INSTANCE, runs db push, starts backend + frontend
scripts/debug-*.js       Read-only diagnostics (AIOStreams proxy stats, captured proxy sessions, watch-time rows)
scripts/*fix*|reconcile* One-off maintenance, run via `docker exec`. Dry-run by default; pass --apply to write.
                         They need DATABASE_URL passed explicitly:
                         docker exec -it -e DATABASE_URL="file:///app/data/sqlite.db" slicksync node scripts/<name>.js
Dockerfile               Multi-stage build; ARG INSTANCE=private|public selects the Prisma schema at build time
docker-compose.private.yml / docker-compose.public.yml   Standalone compose files for each mode (not what the VPS uses — see Deploy flow note above)
src/index.ts             Unused stub (empty export)
test/                    node:test regression tests (node --test test/) - not exhaustive, covers the most-patched-over-time logic
```

## Server routes (`server/routes/`, mounted in `server/index.js`)

| Mount path | File | Purpose |
|---|---|---|
| `/api/auth`, `/api/public-auth` | `publicAuth.js` | Sign-in, sessions, config export/import |
| `/api/users` | `users.js` | People: providers, sync, library, history, limits |
| `/api/groups` | `groups.js` | Groups and their addon lists |
| `/api/addons` | `addons.js` | Addon CRUD, manifests, proxy logs |
| `/api/stremio` | `stremio.js` | Stremio sign-in and account calls |
| `/api/nuvio` | `nuvio.js` | Nuvio sign-in/connect (rate-limited) |
| `/api/jellyfin` | `jellyfin.js` (+ `jellyfinHouseholdServers.js` at `/household-servers`) | Jellyfin-compatible servers and households |
| `/api/snapshots` | `snapshots.js` | Library/addon snapshots |
| `/api/vault` | `vault.js` | Credential vault |
| `/api/settings` | `settings.js` | Account and instance settings |
| `/api/automation` | `automation.js` | Automation rules and recipes |
| `/api/health` | `health.js` | Health page, build stamp |
| `/api/scrobble` | `scrobble.js` | Scrobble endpoints |
| `/api/watch-together` | `watchTogether.js` | Watch Together |
| `/api/watchlist` | `watchlist.js` | Watchlist |
| `/api/lists` | `lists.js` | Custom lists |
| `/api/follows` | `follows.js` | Follows |
| `/api/discover` | `discover.js` | Browse Cinemeta catalogs (stateless) |
| `/api/addon-directory` | `addonDirectory.js` | Addon directory |
| `/api/anime` | `anime.js` | Anime lookups |
| `/api/poster`, `/api/img` | `posters.js`, `imageCache.js` | Posters and cached images |
| `/api/qr` | `qr.js` | QR codes |
| `/api/push` | `push.js` | Web push subscriptions |
| `/api/passkeys` | `passkeys.js` | Passkeys |
| `/api/federation` | `federation.js` | Federation |
| `/api/migration` | `migration.js` | Migration codes between instances |
| `/api/superadmin` | `superadmin.js` | Operator console (public mode) |
| `/api/ext`, `/api/docs` | `externalApi.js` | External API and its docs |
| `/api/invitations` | `invitations.js` | Invitations (admin + public accept flow) |
| `/api/public-library` | `publicLibrary.js` | A person's own portal |
| `/proxy` | `proxy.js` | Addon proxying |
| `/stream` | `streamProxy.js` | Stream proxying |
| `/trax` | `traxAddon.js` | SlickTrax addon (must bypass any auth gate) |

`accountScopingMiddleware` wraps groups, users (except `/public-stats/`), addons, stremio, nuvio, jellyfin, snapshots, vault, automation and watch-together so multi-account data stays scoped.

## Client routes (`client/app/(admin)/`)

Each folder is a Next.js route segment with its own `layout.tsx` + `page.tsx`:

- `activity/` — activity feed
- `addons/` (+ `[id]`) — addon list and detail/edit
- `changelog/` — release changelog viewer
- `discover/` — browse/search Cinemeta catalogs, open a title straight in Stremio or Nuvio
- `groups/` (+ `[id]`) — group list and detail
- `invitations/` (+ `[id]`) — invitation list and detail
- `metrics/` — dashboard metrics
- `settings/` — instance/account settings
- `tasks/` — task/export tooling
- `users/` (+ `[id]`) — user list and detail
- `vault/` — credential vault UI

Other top-level route groups: `app/(public)/` (login, invite acceptance — no auth required), `app/(user)/user/`
(end-user self-service pages).
