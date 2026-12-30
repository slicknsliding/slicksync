// The last answer a slow read gave, handed out at once while a newer one is
// fetched behind it. For numbers a page shows but must not wait for: one
// provider that is slow or down would otherwise hold the whole page for as
// long as its timeout.
//
// - An answer younger than `freshMs` is returned as it is.
// - An older one (up to `keepMs`) is returned too, and a new read starts in
//   the background.
// - With nothing known yet, the read is waited for, but only for `waitMs`;
//   after that `fallback` is returned and the read carries on for next time.
//
// One read per key at a time. A read that fails never throws out of here: the
// last good answer stays (or `fallback` when there is none), and the next try
// is `freshMs` later.

function createLastKnown({ freshMs, keepMs, waitMs, fallback, max = 5000 }) {
  const known = new Map() // key -> { value, at: last tried, goodAt: last answered }
  const reading = new Map() // key -> promise that never rejects

  function remember(key, entry) {
    known.delete(key)
    known.set(key, entry)
    while (known.size > max) known.delete(known.keys().next().value)
  }

  function refresh(key, read) {
    const running = reading.get(key)
    if (running) return running
    const promise = (async () => {
      let value
      try {
        value = await read()
        remember(key, { value, at: Date.now(), goodAt: Date.now() })
      } catch {
        const last = known.get(key)
        const good = last && Date.now() - last.goodAt < keepMs
        value = good ? last.value : fallback
        remember(key, { value, at: Date.now(), goodAt: good ? last.goodAt : 0 })
      } finally {
        reading.delete(key)
      }
      return value
    })()
    reading.set(key, promise)
    return promise
  }

  async function get(key, read) {
    const hit = known.get(key)
    if (hit) {
      const age = Date.now() - hit.at
      if (age < freshMs) return hit.value
      if (age < keepMs) {
        refresh(key, read)
        return hit.value
      }
      known.delete(key)
    }
    let timer
    const waited = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), waitMs) })
    try {
      return await Promise.race([refresh(key, read), waited])
    } finally {
      clearTimeout(timer)
    }
  }

  return { get, size: () => known.size }
}

module.exports = { createLastKnown }
