const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// The daily run imports the source through listImport.js; stand in for it so
// each test decides what the source returns.
const listImportPath = path.join(__dirname, '..', 'server', 'utils', 'listImport.js')
let sourceReply = async () => ({ items: [] })
require.cache[listImportPath] = {
  id: listImportPath,
  filename: listImportPath,
  loaded: true,
  exports: {
    refreshListFromSourceForAccount: (...args) => sourceReply(...args),
    detectProvider: (url) => (String(url).includes('themoviedb') ? 'tmdb' : 'mdblist'),
    resolveTmdbKeyForAccount: async () => 'k',
  },
}

const { runCatalogAutoRefresh } = require('../server/utils/catalogAutoRefresh')
const { describeFailure, readProblem } = require('../server/utils/catalogRefreshProblems')

const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `tt${i}`, type: 'movie', name: `T${i}` }))

function fakePrisma(list, sync = {}) {
  const bell = []
  return {
    bell,
    list,
    customList: {
      findMany: async () => [list],
      update: async ({ data }) => Object.assign(list, data),
    },
    appAccount: { findUnique: async () => ({ sync: JSON.stringify(sync) }), findMany: async () => [] },
    notificationDigestEntry: { create: async () => ({}) },
    notification: {
      upsert: async ({ create }) => (bell.push(create), create),
      create: async ({ data }) => (bell.push(data), data),
    },
  }
}

const catalog = (extra = {}) => ({
  id: 'c1', accountId: 'acc', name: 'Top Anime', autoRefresh: true, autoRefreshFrequency: 'daily',
  importSourceUrl: 'https://mdblist.com/lists/x/top-anime', smartRuleJson: null,
  itemsJson: JSON.stringify(items(120)), refreshProblem: null, ...extra,
})

test('a source that shrank a lot is held back, told once, and the old list kept', async () => {
  const p = fakePrisma(catalog())
  sourceReply = async () => ({ items: items(61) })
  await runCatalogAutoRefresh(p)
  await runCatalogAutoRefresh(p)
  assert.equal(JSON.parse(p.list.itemsJson).length, 120)
  const problem = readProblem(p.list.refreshProblem)
  assert.equal(problem.kind, 'held')
  assert.equal(problem.from, 120)
  assert.equal(problem.to, 61)
  assert.equal(problem.short, 'Held back, review it')
  assert.equal(p.bell.length, 1)
  assert.equal(p.bell[0].title, 'Catalog “Top Anime” was held back')
  assert.equal(p.bell[0].body, 'Its source shrank a lot, so your old list was kept. Review it.')
  assert.equal(p.bell[0].url, '/catalogs/c1')
  assert.equal(p.bell[0].type, 'catalog')
})

test('a failing key says so once a problem, and once more when it updates again', async () => {
  const p = fakePrisma(catalog({ importSourceUrl: 'https://www.themoviedb.org/list/1' }))
  sourceReply = async () => { throw new Error('TMDb request failed: 401 Invalid API key') }
  await runCatalogAutoRefresh(p)
  await runCatalogAutoRefresh(p)
  assert.equal(readProblem(p.list.refreshProblem).short, 'Can’t update: TMDb key')
  assert.equal(p.bell.length, 1)
  assert.equal(p.bell[0].title, 'Catalog “Top Anime” can’t update')
  assert.equal(p.bell[0].body, 'Its TMDb key stopped working. Fix the key and it picks up again.')

  sourceReply = async () => ({ items: items(118) })
  await runCatalogAutoRefresh(p)
  assert.equal(p.list.refreshProblem, null)
  assert.equal(JSON.parse(p.list.itemsJson).length, 118)
  assert.equal(p.bell.length, 2)
  assert.equal(p.bell[1].title, 'Catalog “Top Anime” is updating again')
})

test('a different problem is a new notice', async () => {
  const p = fakePrisma(catalog())
  sourceReply = async () => ({ items: items(10) })
  await runCatalogAutoRefresh(p)
  sourceReply = async () => { throw new Error('fetch failed: ETIMEDOUT') }
  await runCatalogAutoRefresh(p)
  assert.equal(readProblem(p.list.refreshProblem).short, 'Can’t update: source unreachable')
  assert.equal(p.bell.length, 2)
})

test('with Catalog update problems off the card is still marked, with no notice', async () => {
  const p = fakePrisma(catalog(), { notifyOnCatalogProblems: false })
  sourceReply = async () => ({ items: [] })
  await runCatalogAutoRefresh(p)
  assert.equal(readProblem(p.list.refreshProblem).body, 'Its source came back empty, so your old list was kept. Review it.')
  assert.equal(p.bell.length, 0)
})

test('a refresh that simply works stays quiet', async () => {
  const p = fakePrisma(catalog())
  sourceReply = async () => ({ items: items(121) })
  await runCatalogAutoRefresh(p)
  assert.equal(p.list.refreshProblem, null)
  assert.equal(p.bell.length, 0)
})

test('failures in plain words', () => {
  const list = { smartRuleJson: null }
  assert.deepEqual(describeFailure(new Error('The source URL saved for this catalog is no longer recognized'), list, 'tmdb').short, 'source link')
  assert.equal(describeFailure(new Error('MDBList returned 404'), list, 'mdblist').short, 'source not found')
  assert.equal(describeFailure(new Error('No Trakt client id configured'), list, 'trakt').short, 'Trakt key')
  assert.equal(describeFailure(null, { smartRuleJson: '{}' }, null, { noKey: true }).short, 'TMDb key')
})
