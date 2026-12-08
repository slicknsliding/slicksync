// Reload All: one pass over a person's addons that says what changed.
//
// Both Reload All buttons (Addons page, Tasks page) call POST /addons/reload-all,
// which hands the addons to runReloadAll. Three at a time, but never two at
// the same host at the same moment (several addons often live on one server,
// and hitting it three times at once is how a reload gets refused). Each addon
// ends as one result the page can print: changed or not, the catalogs it
// gained and lost, or a plain reason it failed.

const CONCURRENCY = 3
const TIMEOUT_MS = 15000

// What went wrong, in words a person can read. An address this server will not
// connect to already carries a plain sentence (addressProblem), so anything
// that does not look like a network or HTTP failure is passed through
// without the technical prefix.
function plainReason(err, timeoutMs = TIMEOUT_MS) {
  const raw = String(err?.message || err || '')
  const text = raw.replace(/^Failed to fetch addon manifest:\s*/i, '').trim()
  const name = String(err?.name || '')
  const code = String(err?.code || err?.cause?.code || '')
  if (name === 'TimeoutError' || name === 'AbortError' || /aborted due to timeout|timed out|timeout/i.test(text)) {
    return `it didn’t answer within ${Math.round(timeoutMs / 1000)} seconds`
  }
  if (/^HTTP \d+/i.test(text)) return 'it answered with an error'
  // The server closed the connection before it answered.
  if (/socket hang up|other side closed|connection (was )?(closed|terminated)/i.test(text)) return 'it stopped answering'
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed/i.test(`${code} ${text}`)) {
    return 'it couldn’t be reached'
  }
  if (/Unexpected token|is not valid JSON|JSON/i.test(text)) return 'it answered with something that isn’t an addon'
  if (/^Failed to resolve addon URL/i.test(text)) return 'its address couldn’t be read'
  return text || 'it didn’t reload'
}

// The host a request would go to, used only to keep two requests off the
// same server at once. An unreadable address gets a key of its own.
function hostKey(url, fallback) {
  try { return new URL(url).host.toLowerCase() } catch { return `?${fallback}` }
}

// "Name (type)" catalog labels from reloadAddon's diffs -> the bare names.
function catalogNames(list) {
  return (Array.isArray(list) ? list : []).map((l) => String(l).replace(/\s*\([^()]*\)\s*$/, '').trim() || String(l))
}

// Runs `run(item)` for every item, `limit` at a time, never two items with the
// same key together. `run` must not throw.
function runPool(items, limit, keyOf, run) {
  return new Promise((resolve) => {
    const pending = [...items]
    const busy = new Set()
    let active = 0
    const pump = () => {
      while (active < limit) {
        const at = pending.findIndex((it) => !busy.has(keyOf(it)))
        if (at < 0) break
        const [item] = pending.splice(at, 1)
        const key = keyOf(item)
        busy.add(key)
        active++
        run(item).finally(() => { busy.delete(key); active--; pump() })
      }
      if (pending.length === 0 && active === 0) resolve()
    }
    pump()
  })
}

/**
 * addons: rows with { id, name, isActive, manifestUrl } and `url` (the
 *   decrypted address, for host spacing only; never returned).
 * reload(addon): reloads one addon, resolving to reloadAddon's result.
 * Returns { results, skipped, changedIds } with results in the addons' order.
 */
async function runReloadAll(addons, reload, { concurrency = CONCURRENCY, timeoutMs = TIMEOUT_MS } = {}) {
  const skipped = addons.filter((a) => !a.isActive || !a.manifestUrl).length
  const todo = addons.filter((a) => a.isActive && a.manifestUrl)
  const byId = new Map()
  await runPool(todo, concurrency, (a) => hostKey(a.url, a.id), async (a) => {
    try {
      const r = await reload(a)
      if (r?.skipped) { byId.set(a.id, { id: a.id, name: a.name, ok: true, changed: false, gained: [], lost: [] }); return }
      byId.set(a.id, {
        id: a.id, name: a.name, ok: true, changed: !!r?.changed,
        gained: catalogNames(r?.diffs?.addedCatalogs), lost: catalogNames(r?.diffs?.removedCatalogs),
      })
    } catch (e) {
      byId.set(a.id, { id: a.id, name: a.name, ok: false, changed: false, gained: [], lost: [], reason: plainReason(e, timeoutMs) })
    }
  })
  const results = todo.map((a) => byId.get(a.id))
  return { results, skipped, changedIds: results.filter((r) => r.ok && r.changed).map((r) => r.id) }
}

module.exports = { runReloadAll, plainReason, catalogNames, CONCURRENCY, TIMEOUT_MS }
