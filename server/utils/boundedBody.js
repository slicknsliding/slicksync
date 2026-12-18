// Reads an upstream response's body with a size cap and a deadline. A body
// read with text() or arrayBuffer() is held whole in memory however big it is
// and however long it takes, so a server that streams without end could take
// the shared process down; this gives up at `maxBytes` or after `timeoutMs`
// and cancels the stream.

function tooBig() {
  return Object.assign(new Error('upstream body too large'), { code: 'BODY_TOO_LARGE' })
}

async function readBounded(response, { maxBytes, timeoutMs } = {}) {
  const reader = response?.body?.getReader?.()
  if (!reader) return Buffer.alloc(0)
  const declared = Number(response.headers?.get?.('content-length'))
  if (maxBytes && declared > maxBytes) {
    reader.cancel().catch(() => {})
    throw tooBig()
  }
  let timer
  const deadline = timeoutMs
    ? new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('upstream body timed out'), { code: 'BODY_TIMEOUT' })), timeoutMs)
    })
    : null
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await (deadline ? Promise.race([reader.read(), deadline]) : reader.read())
      if (done) break
      total += value.byteLength
      if (maxBytes && total > maxBytes) throw tooBig()
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } catch (e) {
    reader.cancel().catch(() => {})
    throw e
  } finally {
    clearTimeout(timer)
  }
  return Buffer.concat(chunks, total)
}

// Parses JSON bytes. Some servers start their file with a byte-order mark,
// which a fetch answer's own json() drops and JSON.parse refuses.
function parseJsonBytes(buf) {
  return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''))
}

// A JSON answer read the same way: null when it is not JSON, too big or too slow.
// (A reply with no body stream to read - not something fetch hands back -
// is asked for its JSON directly.)
async function readJsonBounded(response, { maxBytes = 5 * 1024 * 1024, timeoutMs = 20000 } = {}) {
  try {
    if (!response?.body?.getReader && typeof response?.json === 'function') return await response.json()
    return parseJsonBytes(await readBounded(response, { maxBytes, timeoutMs }))
  } catch {
    return null
  }
}

module.exports = { readBounded, readJsonBounded, parseJsonBytes }
