// Applying an update from inside the app, for operators who opt into it.
//
// The NOTIFY half of "one-click updates" already existed before this file:
// versionCheck.js compares running-vs-latest, the Health page's Version
// card shows it, and updateCheckNotifier.js pushes it. What was missing is
// actually doing something about it without SSHing into the box.
//
// Why this is opt-in and off by default: applying an update needs the
// Docker socket, and a container with the Docker socket mounted can do
// anything the host's Docker daemon can - which is effectively root on the
// host. That is a real, permanent security trade the operator must choose
// deliberately, not something a feature switches on for them. Without the
// socket, this module still does the genuinely useful, zero-risk half:
// reports what version is available and hands over the exact command.
//
// The update itself is deliberately ordered so the risky step is last and
// the recoverable state is established first:
//   1. Back up (the existing backup path, including any off-site target)
//   2. Pull the new image - network work only, nothing running changes; a
//      failed or interrupted pull leaves the current container untouched
//   3. Recreate the container from the new image
//
// Step 3 can't be done by this process directly: recreating the container
// kills the process issuing the request halfway through. So it is handed
// to a short-lived helper container that runs `docker compose up -d` for
// this container's own compose project and then exits - the same technique
// Watchtower uses, minus running a permanent extra service. The compose
// project/working-dir come from the labels Compose already writes onto
// every container it creates.

const http = require('http')

const DOCKER_SOCKET = process.env.DOCKER_SOCKET_PATH || '/var/run/docker.sock'
const HELPER_IMAGE = process.env.SLICKSYNC_UPDATE_HELPER_IMAGE || 'docker:cli'

// Minimal Docker Engine API client over the unix socket - no dockerode
// dependency for what amounts to four calls.
function dockerRequest(method, path, body, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null
    const req = http.request({
      socketPath: DOCKER_SOCKET,
      method,
      path,
      headers: {
        'content-type': 'application/json',
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
      timeout: timeoutMs,
    }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(data ? JSON.parse(data) : null) } catch { resolve(data) }
        } else {
          reject(new Error(`Docker API ${method} ${path} -> ${res.statusCode}: ${String(data).slice(0, 300)}`))
        }
      })
    })
    req.on('timeout', () => { req.destroy(new Error('Docker API request timed out')) })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/** What this instance can actually do about an update right now. Safe to
 * call always - never throws, never changes anything. */
async function getUpdateCapability() {
  const result = {
    socketAvailable: false,
    canSelfUpdate: false,
    containerId: null,
    containerName: null,
    image: null,
    runningImageId: null,
    composeProject: null,
    composeWorkingDir: null,
    reason: '',
  }
  try {
    // Reading our own container: /proc/self/mountinfo and hostname both lie
    // in some runtimes, so ask Docker to identify the container whose id
    // matches this host's hostname (Compose sets it to the container id).
    const hostname = require('os').hostname()
    const info = await dockerRequest('GET', `/containers/${hostname}/json`, null, { timeoutMs: 5000 })
    result.socketAvailable = true
    result.containerId = info?.Id || hostname
    result.containerName = (info?.Name || '').replace(/^\//, '') || null
    result.image = info?.Config?.Image || null
    result.runningImageId = info?.Image || null
    const labels = info?.Config?.Labels || {}
    result.composeProject = labels['com.docker.compose.project'] || null
    result.composeWorkingDir = labels['com.docker.compose.project.working_dir'] || null

    if (!result.composeProject || !result.composeWorkingDir) {
      result.reason = 'This container was not created by Docker Compose, so it cannot be recreated automatically.'
    } else {
      result.canSelfUpdate = true
    }
  } catch (e) {
    result.reason = socketProblem(e)
  }
  return result
}

/** What to tell the operator when the Docker socket can't be used. The image
 * runs as a normal user, so a mounted socket is refused (EACCES) unless the
 * container also carries the socket's group - "not mounted" would send them
 * looking for the wrong fix. */
function socketProblem(e) {
  const msg = String(e?.message || e || '')
  if (/EACCES|EPERM/.test(msg)) return 'The Docker socket is mounted, but SlickSync isn\'t allowed to use it. Add the socket\'s group to the container (group_add); the guide shows how.'
  if (/ENOENT/.test(msg)) return 'The Docker socket is not mounted into this container.'
  return `Could not talk to Docker: ${msg}`
}

/**
 * An image reference split into the name Docker pulls and its tag. The tag is
 * whatever follows the LAST colon after the last slash, so a registry address
 * with a port ("myserver:5000/slicksync:beta") keeps its port in the name. A
 * digest reference is kept whole.
 */
function splitImageRef(ref) {
  const s = String(ref || '')
  if (s.includes('@')) return { name: s, tag: '' }
  const slash = s.lastIndexOf('/')
  const colon = s.lastIndexOf(':')
  return colon > slash ? { name: s.slice(0, colon), tag: s.slice(colon + 1) || 'latest' } : { name: s, tag: 'latest' }
}

/** Pulls the newest image for this container's tag. Network-only: nothing
 * running is touched, so this is safe to offer even without self-update. */
async function pullLatestImage(image) {
  if (!image) throw new Error('No image name to pull')
  const { name, tag } = splitImageRef(image)
  const path = `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag || 'latest')}`
  await dockerRequest('POST', path, null, { timeoutMs: 900000 })
  return { pulled: `${name}:${tag || 'latest'}` }
}

/** The helper image is not part of SlickSync's own install, and creating a
 * container through the API never pulls: a host that has never had it would
 * fail the update at the very last step. Fetch it first when it is missing. */
async function ensureHelperImage(request = dockerRequest) {
  try {
    await request('GET', `/images/${encodeURIComponent(HELPER_IMAGE)}/json`, null, { timeoutMs: 10000 })
    return { pulled: false }
  } catch { /* not on this host yet */ }
  const { name, tag } = splitImageRef(HELPER_IMAGE)
  await request('POST', `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag)}`, null, { timeoutMs: 300000 })
  return { pulled: true }
}

/** Writes the notes the next boot reads before an update restarts this
 * container, and returns how to take them back when the restart never
 * happens: no note for the next boot is left (it would read as a rollback),
 * and the previous rollback point and image-tidy proof are put back as they
 * were, so "Roll back to the previous version" still means the one before. */
function writeUpdateNotes(dataDir, { rollback, pending }, fs = require('fs')) {
  const path = require('path')
  const files = {
    rollback: path.join(dataDir, 'update-rollback.json'),
    pending: path.join(dataDir, 'pending-update-check.json'),
    proof: path.join(dataDir, PROOF_FILE),
  }
  const read = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } }
  const before = { rollback: read(files.rollback), proof: read(files.proof) }
  try {
    fs.writeFileSync(files.rollback, JSON.stringify(rollback))
    fs.writeFileSync(files.pending, JSON.stringify(pending))
    try { fs.unlinkSync(files.proof) } catch { /* none */ }
  } catch { /* best-effort */ }
  return function undo() {
    try { fs.unlinkSync(files.pending) } catch { /* gone */ }
    for (const k of ['rollback', 'proof']) {
      try {
        if (before[k] == null) fs.unlinkSync(files[k])
        else fs.writeFileSync(files[k], before[k])
      } catch { /* none to remove */ }
    }
  }
}

/** Backs up, pulls, then hands the recreate to a detached helper container.
 * Resolves as soon as the helper is running - this process is about to be
 * replaced by the recreate, so there is nothing to wait for. */
async function performSelfUpdate(prisma, opts = {}) {
  const cap = await getUpdateCapability()
  if (!cap.canSelfUpdate) {
    const err = new Error(cap.reason || 'Self-update is not available on this instance')
    err.status = 400
    throw err
  }

  // 1. Backup first. A failure here aborts the update - updating without a
  // fallback is exactly the situation backups exist to prevent.
  try {
    const { performBackupOnce } = require('./backup')
    await performBackupOnce(prisma, opts.backupOpts || {})
  } catch (e) {
    const err = new Error(`Refusing to update: the pre-update backup failed (${e?.message || e})`)
    err.status = 500
    throw err
  }

  // 2. The way back: the image this container runs right now. It survives
  // the pull as an untagged image, and retagging it over the compose tag is
  // a complete rollback with no compose-file edits.
  const imageIdOfTag = async () => {
    try { return (await dockerRequest('GET', `/images/${encodeURIComponent(cap.image)}/json`, null, { timeoutMs: 10000 }))?.Id || null } catch { return null }
  }
  const oldImageId = cap.runningImageId || await imageIdOfTag() // best-effort: the update must not depend on it
  const fs = require('fs')
  const path = require('path')
  const dataDir = path.join(process.cwd(), 'data')
  const fromVersion = (() => { try { return require('../../package.json')?.version || null } catch { return null } })()
  const fromBuild = process.env.APP_VERSION || null
  // The release being installed, so a rollback can be remembered against it.
  let toVersion = versionKey(opts.toVersion)
  if (!toVersion) {
    try { toVersion = versionKey((await require('./versionCheck').getVersionStatus()).latestRelease) } catch { toVersion = null }
  }

  // 3. Pull. Still non-destructive - on failure the running container is
  // untouched and the operator is exactly where they started.
  await pullLatestImage(cap.image)

  // Nothing newer under this tag (a pinned version, or no new build yet):
  // stop here. Restarting into the same image would disconnect everyone for
  // nothing, and the next boot could not tell it from a rollback.
  const newImageId = await imageIdOfTag()
  if (oldImageId && newImageId && newImageId === oldImageId) {
    return { started: false, upToDate: true, image: cap.image, note: 'Already up to date: there was nothing newer to install.' }
  }
  await ensureHelperImage()

  // Written to the data volume so they survive the recreate that is about
  // to replace this process; the next boot reads them (handleUpdateVerdict).
  const undoNotes = writeUpdateNotes(dataDir, {
    rollback: { image: cap.image, oldImageId, fromVersion, fromBuild, toVersion, at: new Date().toISOString() },
    pending: { fromVersion, fromBuild, oldImageId, toVersion, at: new Date().toISOString(), auto: !!opts.auto },
  }, fs)

  // 4. Recreate via a helper that outlives us - and, when rollback info
  // exists, the helper is also the WATCHDOG: it polls the recreated
  // container's health, and if it never comes healthy within the window it
  // retags the OLD image over the compose tag and recreates again. That is
  // the piece no in-container code can provide (a crashed replacement runs
  // nothing); the detached helper with the socket is the one process
  // guaranteed to still be alive.
  const service = cap.composeProject && cap.image ? (process.env.SLICKSYNC_COMPOSE_SERVICE || 'slicksync') : 'slicksync'
  const name = cap.containerName || ''
  const healthGate = oldImageId && name
    ? `ok=0; for i in $(seq 1 24); do sleep 5; st=$(docker inspect -f '{{.State.Health.Status}}' ${name} 2>/dev/null || echo missing); if [ "$st" = healthy ]; then ok=1; break; fi; done; if [ "$ok" != 1 ]; then docker tag ${oldImageId} ${cap.image}; docker compose up -d --no-deps ${service}; fi`
    : 'true'
  let helper
  try {
    helper = await dockerRequest('POST', '/containers/create', {
      Image: HELPER_IMAGE,
      Cmd: ['sh', '-c', `sleep 2; docker compose up -d --no-deps ${service}; ${healthGate}`],
      WorkingDir: cap.composeWorkingDir,
      HostConfig: {
        AutoRemove: true,
        Binds: [
          `${DOCKER_SOCKET}:/var/run/docker.sock`,
          `${cap.composeWorkingDir}:${cap.composeWorkingDir}`,
        ],
      },
    })
    await dockerRequest('POST', `/containers/${helper.Id}/start`, null, { timeoutMs: 15000 })
  } catch (e) {
    // Nothing restarted: take the notes back (see writeUpdateNotes).
    undoNotes()
    throw e
  }

  return {
    started: true,
    helperId: helper.Id,
    image: cap.image,
    rollbackArmed: !!(oldImageId && name),
    note: 'Update started - this instance will restart momentarily. If the new version fails its health check within two minutes, the previous image is restored automatically.',
  }
}

/** Manual rollback to the image recorded before the last update. */
async function performRollback() {
  const fs = require('fs')
  const path = require('path')
  const file = path.join(process.cwd(), 'data', 'update-rollback.json')
  let info = null
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  if (!info?.oldImageId || !info?.image) {
    const err = new Error('No rollback point recorded - one is written automatically before each self-update')
    err.status = 400
    throw err
  }
  const cap = await getUpdateCapability()
  if (!cap.canSelfUpdate) {
    const err = new Error(cap.reason || 'Self-update is not available on this instance')
    err.status = 400
    throw err
  }
  const service = process.env.SLICKSYNC_COMPOSE_SERVICE || 'slicksync'
  await ensureHelperImage()
  const { name: repo, tag } = splitImageRef(info.image)
  try {
    await dockerRequest('POST', `/images/${encodeURIComponent(info.oldImageId)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag || 'latest')}`, null, { timeoutMs: 15000 })
  } catch (e) {
    const err = new Error(`The previous image is no longer available locally (${e?.message || e}) - it may have been pruned`)
    err.status = 409
    throw err
  }
  // Leave a verdict marker so the next boot says what happened and the
  // release being left is skipped by the automatic update until a newer one is out.
  try {
    const runningVersion = (() => { try { return require('../../package.json')?.version || null } catch { return null } })()
    fs.writeFileSync(path.join(process.cwd(), 'data', 'pending-update-check.json'), JSON.stringify({ fromVersion: info.fromVersion || null, toBuild: info.fromBuild || null, toImageId: info.oldImageId, rolledBackVersion: versionKey(runningVersion), manualRollback: true, at: new Date().toISOString() }))
    try { fs.unlinkSync(path.join(process.cwd(), 'data', PROOF_FILE)) } catch { /* none */ }
  } catch { /* best-effort */ }
  const helper = await dockerRequest('POST', '/containers/create', {
    Image: HELPER_IMAGE,
    Cmd: ['sh', '-c', `sleep 2; docker compose up -d --no-deps ${service}`],
    WorkingDir: cap.composeWorkingDir,
    HostConfig: {
      AutoRemove: true,
      Binds: [`${DOCKER_SOCKET}:/var/run/docker.sock`, `${cap.composeWorkingDir}:${cap.composeWorkingDir}`],
    },
  })
  await dockerRequest('POST', `/containers/${helper.Id}/start`, null, { timeoutMs: 15000 })
  return { started: true, rollingBackTo: info.fromVersion || 'previous image', note: 'Rollback started - this instance will restart on the previous image momentarily.' }
}

// ---------------------------------------------------------------------------
// Looking after itself: skip a rolled-back release, wait for a stream, tidy
// old images, and say what happened last.
// ---------------------------------------------------------------------------

const PROOF_FILE = 'update-proof.json'
// A night the update may be put off because someone is watching. After this
// many held nights in a row the next night updates anyway: the update takes a
// minute or two, a backup comes first, and the watchdog covers a bad release,
// whereas a household that watches every evening would otherwise never update.
const MAX_HELD_NIGHTS = 3
// A held update looks again each hour for this many hours after its hour (a
// film that ends at 5 does not push the update a whole day).
const HELD_RETRY_HOURS = 4
const PROVE_AFTER_MS = 10 * 60 * 1000
const PROVE_TRIES = 4

const dataDirPath = () => require('path').join(process.cwd(), 'data')

/** "v1.114.0" / "beta-v1.114.0" / "1.114.0" -> "1.114.0"; null for anything else. */
function versionKey(raw) {
  const parsed = raw ? require('./versionCheck').parseVersion(String(raw)) : null
  return parsed ? parsed.join('.') : null
}
const isNewerKey = (a, b) => {
  const { parseVersion, isNewer } = require('./versionCheck')
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  return !!(pa && pb && isNewer(pa, pb))
}

function parseSync(raw) {
  let cfg = raw
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg) } catch { cfg = null } }
  return cfg && typeof cfg === 'object' ? cfg : {}
}

/** Merges `patch` into the account's settings JSON (undefined values remove a key). */
async function patchAccountSync(prisma, accountId, patch) {
  let account = accountId ? await prisma.appAccount.findFirst({ where: { id: accountId }, select: { id: true, sync: true } }) : null
  if (!account) account = await prisma.appAccount.findFirst({ select: { id: true, sync: true } })
  if (!account) return null
  const next = { ...parseSync(account.sync), ...patch }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
  await prisma.appAccount.update({ where: { id: account.id }, data: { sync: JSON.stringify(next) } })
  return next
}

const recordResult = (prisma, accountId, result, extra = {}) =>
  patchAccountSync(prisma, accountId, { lastAutoUpdateResult: { ...result, at: new Date().toISOString() }, ...extra })

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * The one status line for the card. kind is one of updated | skipped | held |
 * upToDate | failed. Returns null when nothing has happened yet.
 */
function describeResult(result, now = new Date(), zone = null) {
  if (!result || typeof result !== 'object' || !result.kind) return null
  const { dayKeyIn, hourIn } = require('./zonedClock')
  const v = result.version ? `v${result.version}` : null
  const at = new Date(result.at || now)
  const diffDays = Math.round((Date.parse(`${dayKeyIn(now, zone)}T00:00:00Z`) - Date.parse(`${dayKeyIn(at, zone)}T00:00:00Z`)) / 86400000)
  const hour = hourIn(at, zone)
  const night = hour < 6 || hour >= 21
  const when = (diffDays <= 0 && night && hour < 12) || (diffDays === 1 && night && hour >= 21)
    ? 'last night'
    : diffDays <= 0 ? 'today' : diffDays === 1 ? 'yesterday'
      : `on ${MONTHS[Number(dayKeyIn(at, zone).slice(5, 7)) - 1]} ${Number(dayKeyIn(at, zone).slice(8, 10))}`
  switch (result.kind) {
    case 'updated': return v ? `Updated to ${v} ${when}` : `Updated ${when}`
    case 'skipped': return v ? `Skipped ${v}: it was rolled back` : 'Last update was rolled back'
    case 'held': return 'Held: someone was watching'
    case 'upToDate': return 'Up to date'
    case 'failed': return result.reason === 'backup' ? 'Update did not start: the backup did not finish' : 'Update did not start'
    default: return null
  }
}

/** What the settings API returns for the card: the status line and the zone the hour is read in. */
function autoUpdateView(syncCfg, now = new Date()) {
  const cfg = parseSync(syncCfg)
  const zone = require('./zonedClock').zoneFromConfig(cfg)
  const r = cfg.lastAutoUpdateResult
  return {
    autoUpdateTimezone: zone, // null = the hour is read on the server's clock
    autoUpdateStatus: r && r.kind
      ? { kind: r.kind, line: describeResult(r, now, zone), at: r.at || null, version: r.version ? `v${r.version}` : null, heldNights: r.heldNights || 0 }
      : null,
  }
}

// ---- Image tidy-up ---------------------------------------------------------

/** The repository part of an image reference: no tag, no digest. */
function repoOf(ref) {
  if (!ref || typeof ref !== 'string') return null
  const noDigest = ref.split('@')[0]
  const slash = noDigest.lastIndexOf('/')
  const colon = noDigest.lastIndexOf(':')
  return colon > slash ? noDigest.slice(0, colon) : noDigest
}

/**
 * Removes SlickSync's own images that are OLDER than the previous one. Never
 * the running image, never the previous one (the one-click rollback target),
 * never anything a container still uses, never an image that also carries
 * another repository's name, never a locally built image (no repo tag or
 * digest). Needs both ids; without them it removes nothing.
 */
async function pruneOldImages({ docker = dockerRequest, image, runningImageId, previousImageId } = {}) {
  const repo = repoOf(image)
  const out = { removed: [], kept: 0, reason: null }
  if (!repo || !runningImageId || !previousImageId) { out.reason = 'missing ids'; return out }
  const images = (await docker('GET', '/images/json')) || []
  const previous = images.find((i) => i.Id === previousImageId)
  if (!previous) { out.reason = 'previous image not found'; return out }
  const containers = (await docker('GET', '/containers/json?all=true')) || []
  const inUse = new Set(containers.map((c) => c.ImageID).filter(Boolean))
  const isOurs = (i) => {
    const refs = [...(i.RepoTags || []).filter((t) => t && t !== '<none>:<none>'), ...(i.RepoDigests || []).filter((d) => d && d !== '<none>@<none>')]
    return refs.length > 0 && refs.every((r) => repoOf(r) === repo)
  }
  for (const i of images) {
    if (!i || !i.Id || i.Id === runningImageId || i.Id === previousImageId) continue
    if (!isOurs(i) || inUse.has(i.Id) || !(i.Created < previous.Created)) { out.kept++; continue }
    try {
      await docker('DELETE', `/images/${encodeURIComponent(i.Id)}`, null, { timeoutMs: 30000 })
      out.removed.push(i.Id)
    } catch { out.kept++ } // in use or shared: Docker refuses, so it stays
  }
  return out
}

/**
 * Called once the new version has run for a while. If its own container
 * reports healthy it tidies the old images and drops the "still proving"
 * marker; otherwise it leaves the marker so a later look can try again.
 */
async function proveAndPrune({ docker = dockerRequest, dataDir = dataDirPath(), fs = require('fs'), hostname = require('os').hostname() } = {}) {
  const path = require('path')
  const proofFile = path.join(dataDir, PROOF_FILE)
  if (!fs.existsSync(proofFile)) return { done: true, reason: 'nothing to prove' }
  let info
  try { info = await docker('GET', `/containers/${hostname}/json`, null, { timeoutMs: 10000 }) } catch (e) { return { done: false, reason: `docker: ${e?.message || e}` } }
  const health = info?.State?.Health?.Status
  const healthy = health ? health === 'healthy' : info?.State?.Running === true
  if (!healthy) return { done: false, reason: 'not healthy yet' }
  let previousImageId = null
  try { previousImageId = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-rollback.json'), 'utf8'))?.oldImageId || null } catch { /* none */ }
  let pruned = { removed: [], kept: 0, reason: 'no previous image recorded' }
  try { pruned = await pruneOldImages({ docker, image: info?.Config?.Image, runningImageId: info?.Image, previousImageId }) } catch (e) { pruned.reason = `prune failed: ${e?.message || e}` }
  try { fs.unlinkSync(proofFile) } catch { /* gone */ }
  if (pruned.removed.length) console.log(`[AutoUpdate] Removed ${pruned.removed.length} old image(s) older than the previous version`)
  return { done: true, pruned }
}

function scheduleProvenPrune(opts = {}) {
  let tries = 0
  const look = async () => {
    tries++
    let r = null
    try { r = await proveAndPrune(opts) } catch { /* try again */ }
    if (!(r && r.done) && tries < PROVE_TRIES) setTimeout(look, opts.delayMs ?? PROVE_AFTER_MS)
  }
  setTimeout(look, opts.delayMs ?? PROVE_AFTER_MS)
}

// ---- What happened to the last update -------------------------------------

/**
 * Read at boot (see index.js). The process that boots after an update leaves
 * a marker for says what happened: updated, or rolled back (by the watchdog,
 * or by hand). A rollback remembers the release it left so the automatic
 * update skips it until a newer one appears. Returns the verdict, or null.
 */
/** The image this container runs, or null (no Docker socket, or Docker did not answer). */
async function readOwnImageId({ docker = dockerRequest, hostname = require('os').hostname() } = {}) {
  try { return (await docker('GET', `/containers/${hostname}/json`, null, { timeoutMs: 5000 }))?.Image || null } catch { return null }
}

// A build name that says which build it is ("v1.114.0", "beta-v1.113.0-9");
// a local build reports "dev", which says nothing.
const realBuild = (b) => !!b && b !== 'dev'

async function handleUpdateVerdict(prisma, accountId, { nowVersion, nowBuild = process.env.APP_VERSION || null, ownImageId = readOwnImageId, notify, dataDir = dataDirPath(), fs = require('fs'), schedulePrune = scheduleProvenPrune, startedAt = Date.now() - process.uptime() * 1000 } = {}) {
  const path = require('path')
  const markerFile = path.join(dataDir, 'pending-update-check.json')
  const proofFile = path.join(dataDir, PROOF_FILE)
  const now = versionKey(nowVersion)
  const say = (n) => (typeof notify === 'function' ? Promise.resolve(notify(n)).catch(() => {}) : null)
  let info = null
  if (fs.existsSync(markerFile)) {
    try { info = JSON.parse(fs.readFileSync(markerFile, 'utf8')) } catch { info = null }
    // This check runs some seconds into boot, and the app already answers by
    // then: an update or rollback pressed in that window writes its marker
    // before this reads it. That marker belongs to the process that boots
    // NEXT; read here it would announce a rollback that never happened.
    if (info && Date.parse(info.at || '') > startedAt) return null
    try { fs.unlinkSync(markerFile) } catch { /* gone */ }
  }
  const hasProof = fs.existsSync(proofFile)
  const running = info || hasProof ? await ownImageId() : null

  // Is this process that image / build / version? true, false, or null when
  // nothing can tell. The running image decides first: two builds can carry
  // the same version number (beta builds, a rebuilt release), so a version
  // that did not change does not mean the update did not happen. The build
  // name comes next, then the bare version for markers written before either.
  const isThis = (imageId, build, version) => {
    if (imageId && running) return running === imageId
    if (realBuild(build) && realBuild(nowBuild)) return nowBuild === build
    if (now && versionKey(version)) return now === versionKey(version)
    return null
  }
  // How a version reads in a note: its build name when it has one, else v + the version.
  const shown = (build, version) => (realBuild(build) ? build : versionKey(version) ? `v${versionKey(version)}` : null)

  const rolledBack = async (leftVersion, fromVersion, fromBuild, { manual }) => {
    const left = versionKey(leftVersion)
    await recordResult(prisma, accountId, { kind: 'skipped', version: left, from: versionKey(fromVersion) }, left ? { skippedVersion: left } : {})
    const back = shown(fromBuild, fromVersion) || 'the previous version'
    const rest = left ? ` Automatic updates will skip v${left} and try again when a newer release is out.` : ''
    await say(manual
      ? { type: 'task', title: 'Rolled back', body: `SlickSync is running ${back} again.${rest}` }
      : { type: 'task', title: 'Update rolled back', body: `The new version${left ? ` (v${left})` : ''} did not pass its health check, so SlickSync went back to ${back}. It is running normally on the old version.${rest || ' Check the release notes before updating again.'}` })
    return { kind: 'rolledBack', manual, left }
  }

  if (info) {
    if (info.manualRollback) {
      if (isThis(info.toImageId, info.toBuild, info.fromVersion) === false) return null // the rollback never happened
      return rolledBack(info.rolledBackVersion, info.fromVersion, info.toBuild, { manual: true })
    }
    if (isThis(info.oldImageId, info.fromBuild, info.fromVersion) === false) {
      try { fs.writeFileSync(proofFile, JSON.stringify({ fromVersion: versionKey(info.fromVersion), toVersion: now, fromBuild: info.fromBuild || null, toBuild: nowBuild || null, fromImageId: info.oldImageId || null, toImageId: running, at: new Date().toISOString() })) } catch { /* best-effort */ }
      await recordResult(prisma, accountId, { kind: 'updated', version: now, from: versionKey(info.fromVersion), auto: !!info.auto }, { skippedVersion: undefined })
      await say({ type: 'task', title: `Updated to ${shown(nowBuild, nowVersion) || nowVersion}`, body: `Self-update from ${shown(info.fromBuild, info.fromVersion) || 'the previous version'} completed and the new version passed its health check.` })
      schedulePrune()
      return { kind: 'updated', version: now }
    }
    return rolledBack(info.toVersion, info.fromVersion, info.fromBuild, { manual: false })
  }

  // No marker. The new version may have booted, read its marker, and failed
  // afterwards: the watchdog then brings the old one back with nothing left to
  // read. The "still proving" file catches that.
  if (hasProof) {
    let proof = null
    try { proof = JSON.parse(fs.readFileSync(proofFile, 'utf8')) } catch { proof = null }
    const age = proof ? Date.now() - Date.parse(proof.at || '') : Infinity
    if (proof && isThis(proof.fromImageId, proof.fromBuild, proof.fromVersion) === true && age < 60 * 60 * 1000) {
      try { fs.unlinkSync(proofFile) } catch { /* gone */ }
      return rolledBack(proof.toVersion, proof.fromVersion, proof.fromBuild, { manual: false })
    }
    if (proof && isThis(proof.toImageId, proof.toBuild, proof.toVersion) === true && age < 7 * 86400000) { schedulePrune(); return null }
    try { fs.unlinkSync(proofFile) } catch { /* stale */ }
  }
  return null
}

// ---- The alarm clock --------------------------------------------------------

/** Whether anyone is watching right now (Now Playing, paused streams not counted). */
async function someoneIsWatching(prisma, accountId) {
  try {
    const list = await require('./metricsBuilder').liveNowPlaying(prisma, accountId)
    return Array.isArray(list) && list.some((np) => np && np.paused !== true)
  } catch {
    return false // never let a failed lookup hold an update back
  }
}

/**
 * One look at whether to update now. Pure of timers so it can be tested:
 * `deps` injects the clock, the release lookup, Docker capability, Now Playing
 * and the update itself. Returns what it decided.
 */
async function autoUpdateTick(prisma, deps = {}) {
  const { hourIn, dayKeyIn, isHourNow, zoneFromConfig, HOUR_MS } = require('./zonedClock')
  const now = deps.now ? new Date(deps.now) : new Date()
  const account = await prisma.appAccount.findFirst({ select: { id: true, sync: true } })
  if (!account) return { action: 'no-account' }
  const cfg = parseSync(account.sync)
  if (cfg.autoUpdateEnabled !== true) return { action: 'off' }

  const zone = zoneFromConfig(cfg)
  const hour = Number.isInteger(cfg.autoUpdateHour) ? cfg.autoUpdateHour : 4
  const fresh = isHourNow(now, hour, zone)
  const elapsed = (hourIn(now, zone) - hour + 24) % 24
  const occurrence = dayKeyIn(fresh ? now : new Date(now.getTime() - elapsed * HOUR_MS), zone)
  const heldHere = cfg.autoUpdateHeldKey === occurrence
  if (!fresh && !(heldHere && elapsed >= 1 && elapsed <= HELD_RETRY_HOURS)) return { action: 'not-time' }
  const last = cfg.lastAutoUpdateAt ? new Date(cfg.lastAutoUpdateAt).getTime() : 0
  if (now.getTime() - last < 20 * 60 * 60 * 1000) return { action: 'recent' }

  const status = await (deps.getVersionStatus || (() => require('./versionCheck').getVersionStatus()))()
  const latest = versionKey(status?.latestRelease)
  const held = { autoUpdateHeldNights: undefined, autoUpdateHeldKey: undefined }
  if (!status?.updateAvailable) {
    await recordResult(prisma, account.id, { kind: 'upToDate' }, held)
    return { action: 'up-to-date' }
  }
  if (cfg.skippedVersion && !isNewerKey(latest, cfg.skippedVersion)) {
    await recordResult(prisma, account.id, { kind: 'skipped', version: versionKey(cfg.skippedVersion) })
    return { action: 'skipped', version: cfg.skippedVersion }
  }
  const cap = await (deps.getCapability || getUpdateCapability)()
  if (!cap.canSelfUpdate) return { action: 'cannot' }

  const watching = await (deps.isWatching || (() => someoneIsWatching(prisma, account.id)))()
  const nights = Number(cfg.autoUpdateHeldNights) || 0
  const capReached = nights >= MAX_HELD_NIGHTS && !heldHere
  if (watching && !capReached) {
    const heldNights = heldHere ? nights : nights + 1
    await recordResult(prisma, account.id, { kind: 'held', version: latest, heldNights }, { autoUpdateHeldNights: heldNights, autoUpdateHeldKey: occurrence })
    return { action: 'held', heldNights }
  }

  // Record the attempt BEFORE starting - this process is about to be
  // replaced, and the stamp stops a rolled-back instance from retrying the
  // same release an hour later. A newer release than the skipped one clears it.
  await patchAccountSync(prisma, account.id, { lastAutoUpdateAt: now.toISOString(), skippedVersion: undefined, ...held })
  console.log('[AutoUpdate] Newer release available - starting scheduled self-update')
  try {
    const started = await (deps.performSelfUpdate || performSelfUpdate)(prisma, { auto: true, toVersion: latest })
    // The pull brought nothing newer under this image's tag (a pinned version,
    // or no new build on this channel yet): nothing was restarted.
    if (started && started.upToDate) {
      await recordResult(prisma, account.id, { kind: 'upToDate' })
      return { action: 'up-to-date' }
    }
    return { action: 'started', version: latest }
  } catch (e) {
    await recordResult(prisma, account.id, { kind: 'failed', version: latest, reason: /backup/i.test(e?.message || '') ? 'backup' : 'other' }).catch(() => {})
    throw e
  }
}

let autoUpdateTimer = null

/**
 * Opt-in scheduled self-update. Hourly tick (see autoUpdateTick): fires only
 * when the account turned it on, the account's own clock (Timezone setting;
 * the server's when none is set) matches the chosen hour, a newer release that
 * was not rolled back exists, nobody is watching (up to MAX_HELD_NIGHTS
 * nights), and no attempt was made in the last 20 hours. Backup-first, the
 * watchdog and the boot verdict are performSelfUpdate itself.
 */
function scheduleAutoUpdate(prisma, { INSTANCE_TYPE } = {}) {
  if (INSTANCE_TYPE === 'public') return // update-apply is denied there too
  if (autoUpdateTimer) clearInterval(autoUpdateTimer)
  const tick = async () => {
    try { await autoUpdateTick(prisma) } catch (e) { console.warn('[AutoUpdate] tick failed:', e?.message) }
  }
  autoUpdateTimer = setInterval(tick, 60 * 60 * 1000)
  setTimeout(tick, 5 * 60 * 1000) // first look 5 minutes after boot, not instantly
}

module.exports = {
  getUpdateCapability, pullLatestImage, performSelfUpdate, performRollback, scheduleAutoUpdate,
  autoUpdateTick, handleUpdateVerdict, autoUpdateView, describeResult, pruneOldImages, proveAndPrune, repoOf, versionKey,
  splitImageRef, ensureHelperImage, writeUpdateNotes, socketProblem,
  MAX_HELD_NIGHTS,
}
