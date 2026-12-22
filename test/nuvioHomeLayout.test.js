const test = require('node:test')
const assert = require('node:assert')

const { canShowOnHome, readLayoutForEdit } = require('../server/utils/nuvioHomeLayout')

const genre = (more = {}) => ({ name: 'genre', isRequired: true, options: ['Action'], ...more })

test('a catalog is offered for Home only when Nuvio would show it there', () => {
  assert.equal(canShowOnHome({}), true)
  assert.equal(canShowOnHome({ extra: [{ name: 'skip' }, { name: 'search' }] }), true)
  assert.equal(canShowOnHome({ extra: [genre()] }), false)
  assert.equal(canShowOnHome({ extra: [genre({ default: 'Action' })] }), true)
  assert.equal(canShowOnHome({ extra: [genre({ default: ' ' })] }), false)
  assert.equal(canShowOnHome({ extra: [genre({ default: false })] }), false)
  assert.equal(canShowOnHome({ extra: [{ name: 'year', isRequired: true, default: 2025 }] }), false)
  assert.equal(canShowOnHome({ extraRequired: ['calendarVideosIds'] }), false)
  assert.equal(canShowOnHome({ extra: [{ name: 'Genre', default: 'Drama' }], extraRequired: [' genre '] }), true)
  assert.equal(canShowOnHome({ showInHome: false }), false)
  assert.equal(canShowOnHome({ extra: [genre()], showInHome: true }), true)
  assert.equal(canShowOnHome({ extra: [{ name: 'search', isRequired: true }], showInHome: true }), false)
  assert.equal(canShowOnHome({ extraRequired: [' Search '], showInHome: true }), false)
})

test('the editor keeps ids with colons whole and leaves out rows Home never shows', async () => {
  const row = (catalog_id, order) => ({ addon_id: 'a', type: 'movie', catalog_id, enabled: true, order })
  const provider = {
    getHomeCatalogSettings: async (_profile, platform) => platform === 'home_catalog_shared'
      ? [{ settings_json: { items: [row('list:one:top', 0), row('hidden', 1)] } }]
      : [],
  }
  // No address, so nothing is fetched and the manifest given here is used.
  const addons = [{ manifest: { id: 'a', name: 'Addon', catalogs: [
    { type: 'movie', id: 'list:one:top', name: 'One' },
    { type: 'series', id: 'list:two:top', name: 'Two' },
    { type: 'movie', id: 'hidden', name: 'Hidden', showInHome: false },
    { type: 'movie', id: 'find', name: 'Find', extra: [{ name: 'search', isRequired: true }] },
  ] } }]

  const { items, unarranged } = await readLayoutForEdit(provider, 1, addons)
  assert.deepEqual(items.map((i) => [i.catalog_id, i.catalogName]), [['list:one:top', 'One'], ['hidden', 'Hidden']])
  assert.deepEqual(unarranged.map((i) => [i.type, i.catalog_id, i.catalogName]), [['series', 'list:two:top', 'Two']])
})

test('a link that picks a version of an addon is asked for that version', () => {
  const { manifestAddress } = require('../server/utils/validation')
  assert.equal(manifestAddress('https://a.example/x/manifest.json?viewer=lee'), 'https://a.example/x/manifest.json?viewer=lee')
  assert.equal(manifestAddress('https://a.example/x?viewer=lee'), 'https://a.example/x/manifest.json?viewer=lee')
  assert.equal(manifestAddress('https://a.example/x/v/kids/manifest.json'), 'https://a.example/x/v/kids/manifest.json')
  assert.equal(manifestAddress('https://a.example/x/'), 'https://a.example/x/manifest.json')
  assert.equal(manifestAddress(' https://a.example/x '), 'https://a.example/x/manifest.json')
})
