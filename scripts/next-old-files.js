// Page files from earlier versions, for tabs left open across an update.
//
// Every build names its scripts, styles and fonts after their contents, and
// an image only carries its own build's. A tab opened before an update still
// asks for the old names (a window it had not opened yet, a part of the page
// it had not shown yet) and got a 404 for each one, which broke that part of
// the page or forced a reload in the middle of whatever was being done.
//
// So each build's files are copied into the data folder when it starts, and a
// request for a file this build does not have is answered from that copy. The
// current build and the three before it are kept; older files are removed.
// Nothing here may ever stop the frontend: every failure is caught, said once,
// and the request goes on to Next as before.

const fs = require('fs')
const path = require('path')

const KEEP_BUILDS = 4 // this one and the three before it
const PREFIX = '/_next/static/'
const TYPES = {
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.map': 'application/json; charset=UTF-8',
  '.txt': 'text/plain; charset=UTF-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
}

/** Every file under dir, as forward-slash paths relative to it. A missing folder is an empty list. */
function listFiles(dir) {
  const out = []
  const walk = (at, rel) => {
    let entries
    try { entries = fs.readdirSync(at, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const next = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(at, e.name), next)
      else if (e.isFile()) out.push(next)
    }
  }
  walk(dir, '')
  return out
}

function readBuilds(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(list)) return []
    return list.filter((b) => b && typeof b.id === 'string' && Array.isArray(b.files))
  } catch {
    return []
  }
}

function removeEmptyFolders(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const at = path.join(dir, e.name)
    removeEmptyFolders(at)
    try { if (fs.readdirSync(at).length === 0) fs.rmdirSync(at) } catch {}
  }
}

/**
 * staticDir: this build's .next/static. storeDir: where copies are kept
 * (in the data folder, so it outlives the container). buildId: Next's own
 * name for this build.
 */
function createOldFiles({ staticDir, storeDir, buildId, log = console.log } = {}) {
  const filesDir = path.join(storeDir || '', 'files')
  const buildsFile = path.join(storeDir || '', 'builds.json')
  let current = new Set()
  let kept = new Set()
  let saidFailure = false

  const refresh = () => {
    current = new Set(listFiles(staticDir))
    kept = new Set(listFiles(filesDir))
  }
  if (staticDir && storeDir) {
    try { refresh() } catch {}
  }

  /** Copies this build's files into the store and drops what no kept build uses. */
  function keepThisBuild() {
    if (!staticDir || !storeDir || !buildId) return { ok: false, reason: 'not set up' }
    try {
      const files = listFiles(staticDir)
      if (!files.length) return { ok: false, reason: 'no page files found' }
      fs.mkdirSync(filesDir, { recursive: true })
      let copied = 0
      for (const rel of files) {
        const to = path.join(filesDir, rel)
        if (fs.existsSync(to)) continue
        fs.mkdirSync(path.dirname(to), { recursive: true })
        // Whole or not at all: a half-written copy must never be served.
        const part = `${to}.part-${process.pid}`
        fs.copyFileSync(path.join(staticDir, rel), part)
        fs.renameSync(part, to)
        copied++
      }
      const builds = readBuilds(buildsFile).filter((b) => b.id !== buildId)
      builds.push({ id: buildId, at: new Date().toISOString(), files })
      const keep = builds.slice(-KEEP_BUILDS)
      const needed = new Set()
      for (const b of keep) for (const f of b.files) needed.add(f)
      let removed = 0
      for (const rel of listFiles(filesDir)) {
        if (needed.has(rel)) continue
        try { fs.unlinkSync(path.join(filesDir, rel)); removed++ } catch {}
      }
      removeEmptyFolders(filesDir)
      const part = `${buildsFile}.part-${process.pid}`
      fs.writeFileSync(part, JSON.stringify(keep))
      fs.renameSync(part, buildsFile)
      refresh()
      return { ok: true, copied, removed, builds: keep.length }
    } catch (e) {
      if (!saidFailure) {
        saidFailure = true
        log(`Page files from this version could not be kept for tabs left open across the next update: ${e && e.message}`)
      }
      try { refresh() } catch {}
      return { ok: false, reason: e && e.message }
    }
  }

  /** The kept file a request is for, or null: only a name this build lacks and the store really holds. */
  function keptFileFor(method, url) {
    if (method !== 'GET' && method !== 'HEAD') return null
    if (typeof url !== 'string' || !url.startsWith(PREFIX)) return null
    const q = url.indexOf('?')
    let rel
    try { rel = decodeURIComponent((q < 0 ? url : url.slice(0, q)).slice(PREFIX.length)) } catch { return null }
    // The two sets hold real file names only, so a path that climbs out of
    // the folder can never match one.
    if (!rel || current.has(rel) || !kept.has(rel)) return null
    return { rel, file: path.join(filesDir, rel) }
  }

  function withOldFiles(listener) {
    return function oldFiles(req, res) {
      const hit = keptFileFor(req.method, req.url)
      if (!hit) return listener.call(this, req, res)
      fs.stat(hit.file, (err, stat) => {
        if (err || !stat.isFile()) return listener.call(this, req, res)
        res.writeHead(200, {
          'Content-Type': TYPES[path.extname(hit.rel).toLowerCase()] || 'application/octet-stream',
          'Content-Length': stat.size,
          // The same as Next gives its own: the name is the contents.
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        })
        if (req.method === 'HEAD') return res.end()
        const stream = fs.createReadStream(hit.file)
        stream.on('error', () => res.destroy())
        stream.pipe(res)
      })
    }
  }

  return { keepThisBuild, keptFileFor, withOldFiles }
}

/** Set up from where the standalone server runs (scripts/start.sh starts it in its own folder). */
function fromEnvironment() {
  const nextDir = process.env.SLICKSYNC_NEXT_DIR || path.join(process.cwd(), '.next')
  let buildId = ''
  try { buildId = fs.readFileSync(path.join(nextDir, 'BUILD_ID'), 'utf8').trim() } catch {}
  const dataDir = process.env.SLICKSYNC_DATA_DIR || '/app/data'
  if (!buildId || !fs.existsSync(path.join(nextDir, 'static')) || !fs.existsSync(dataDir)) return null
  return createOldFiles({ staticDir: path.join(nextDir, 'static'), storeDir: path.join(dataDir, 'kept-page-files'), buildId })
}

module.exports = { createOldFiles, fromEnvironment, listFiles, KEEP_BUILDS }
