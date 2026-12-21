// Loaded before Next's standalone server (scripts/start.sh, --preload).
//
// Next hands the backend at most proxyClientMaxBodySize of a request body
// (client/next.config.ts, 55 MB - just above the largest upload the backend
// takes). A body declared bigger than that is not refused: Next stops reading
// it and the request hangs until the proxy's 60-second timeout, then comes back
// as a bare 500 - so anyone, signed in or not, could hold the frontend for a
// minute per request. This answers such a request at once with 413, by its
// declared size alone, without reading any of it. Everything at or under the
// cap goes through untouched; the backend's own limits still apply to it.
//
// It also passes on the visitor's address. A reverse proxy in front says it in
// X-Forwarded-For; opened straight on its port, nothing does, and Next's
// rewrite adds nothing, so the backend took every visitor for 127.0.0.1 (the
// Vault History, the sign-in limits). A header that is already there is left
// alone.
//
// And it answers for page files of earlier versions, which a tab left open
// across an update still asks for (see next-old-files.js).

const http = require('http')
const { fromEnvironment } = require('./next-old-files')

const CAP_BYTES = 55 * 1024 * 1024

function withVisitorAddress(listener) {
  return function visitorAddress(req, res) {
    const from = req.socket?.remoteAddress
    if (from && !req.headers['x-forwarded-for']) req.headers['x-forwarded-for'] = from
    return listener.call(this, req, res)
  }
}

function capped(listener) {
  return function bodyCap(req, res) {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > CAP_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' })
      res.end('{"message":"request entity too large"}')
      return
    }
    return listener.call(this, req, res)
  }
}

// Only where a built frontend and a data folder are (the container): null
// anywhere else, and then nothing changes.
let oldFiles = null
try { oldFiles = fromEnvironment() } catch { oldFiles = null }
// After the server is up: copying a few megabytes must not hold the start.
if (oldFiles) setTimeout(() => { try { oldFiles.keepThisBuild() } catch {} }, 5000)

const createServer = http.createServer
http.createServer = function (...args) {
  const i = args.findIndex((a) => typeof a === 'function')
  if (i >= 0) {
    const wrapped = oldFiles ? oldFiles.withOldFiles(args[i]) : args[i]
    args[i] = capped(withVisitorAddress(wrapped))
  }
  return createServer.apply(this, args)
}

module.exports = { capped, withVisitorAddress, CAP_BYTES }
