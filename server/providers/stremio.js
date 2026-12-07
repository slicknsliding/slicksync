/**
 * Stremio provider — wraps StremioAPIClient.
 * This is a thin pass-through. The existing normalization logic from sync.js
 * is moved here so it's encapsulated in the provider.
 */

const { StremioAPIClient } = require('stremio-api-client')

function createStremioProvider({ authKey }) {
  const client = new StremioAPIClient({
    endpoint: 'https://api.strem.io',
    authKey
  })

  return {
    type: 'stremio',

    // --- Addon Transport ---

    async getAddons() {
      const collection = await client.request('addonCollectionGet', {})

      // Reading never writes to a person's account. This runs for every
      // status badge and background check, and an account whose list came
      // back as null once (a degraded answer from Stremio, not necessarily an
      // empty account) used to be overwritten with an empty one by the read
      // itself. Null is treated as "no addons" below; the next sync writes a
      // proper list.
      //
      // Normalization logic from sync.js:16-62 — handles null, non-array, corrupted responses
      const rawAddons = collection?.addons !== undefined ? collection.addons : collection
      let addonsArray = []
      if (rawAddons !== null && rawAddons !== undefined) {
        if (Array.isArray(rawAddons)) {
          addonsArray = rawAddons
        } else if (typeof rawAddons === 'object') {
          addonsArray = Object.values(rawAddons)
        }
      }

      const addons = addonsArray.map((addon) => {
        const manifest = addon?.manifest
        if (manifest && typeof manifest === 'object') {
          const { manifestUrl, ...restManifest } = manifest
          return { ...addon, manifest: restManifest, transportName: '' }
        }
        return { ...addon, transportName: '' }
      })

      if (!Array.isArray(addons)) return { addons: [] }
      return { addons }
    },

    async setAddons(addons) {
      await client.request('addonCollectionSet', { addons })
    },

    // Stremio's API has no call that adds one addon (addonCollectionAdd
    // answers with no result and changes nothing - seen on a real account),
    // so this reads the list and writes it back, as Stremio's apps do. An
    // addon already there is updated where it sits.
    async addAddon(url, manifest) {
      const { addons } = await this.getAddons()
      const entry = { transportUrl: url, transportName: '', manifest, flags: {} }
      const at = addons.findIndex((a) => a?.transportUrl === url)
      const next = at === -1 ? [...addons, entry] : addons.map((a, i) => (i === at ? { ...a, manifest } : a))
      await client.request('addonCollectionSet', { addons: next })
    },

    async clearAddons() {
      await client.request('addonCollectionSet', { addons: [] })
    },

    // --- Content ---

    async getLibrary() {
      const items = await client.request('datastoreGet', {
        collection: 'libraryItem',
        ids: [],
        all: true
      })
      return items
    },

    // Just these titles, for reading a viewing more often than a whole library.
    async getLibraryItems(ids) {
      return client.request('datastoreGet', { collection: 'libraryItem', ids, all: false })
    },

    // Which titles exist and when each last changed: [[id, mtimeMs], ...].
    // Stremio's own apps ask this first and pull only what is newer
    // (stremio-core update_library.rs: datastoreMeta, then datastoreGet with
    // ids and all:false). utils/stremioLibraryCache.js treats any surprise in
    // the answer as "read everything".
    async getLibraryMeta() {
      return client.request('datastoreMeta', { collection: 'libraryItem' })
    },

    // A short, non-secret name for this sign-in, so a cached library is never
    // handed to a different key.
    libraryCacheId: require('crypto').createHash('sha256').update(String(authKey || '')).digest('hex').slice(0, 16),

    // Capability flag: Stremio supports library writes via datastorePut
    supportsLibraryWrite: true,

    async addLibraryItem(changes) {
      await client.request('datastorePut', {
        collection: 'libraryItem',
        changes
      })
    },

    async removeLibraryItem(changes) {
      await client.request('datastorePut', {
        collection: 'libraryItem',
        changes
      })
    },

    async getLikeStatus(mediaId, mediaType) {
      const res = await fetch(
        `https://likes.stremio.com/api/get_status?authToken=${encodeURIComponent(authKey)}&mediaId=${encodeURIComponent(mediaId)}&mediaType=${encodeURIComponent(mediaType)}`,
        { signal: AbortSignal.timeout(10000) }
      )
      if (!res.ok) return null
      return await res.json()
    },

    async setLikeStatus(mediaId, mediaType, status) {
      await fetch('https://likes.stremio.com/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authToken: authKey, mediaId, mediaType, status }),
        signal: AbortSignal.timeout(10000),
      })
    },

    // Raw client access for edge cases during migration
    get client() { return client }
  }
}

module.exports = { createStremioProvider }
