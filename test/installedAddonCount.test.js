const test = require('node:test')
const assert = require('node:assert')
const { installedAddonCount, getUserAddons } = require('../server/utils/sync')

test('the installed count reads a provider answer and the older list answer', () => {
  assert.equal(installedAddonCount({ success: true, addons: { addons: [{}, {}, {}] } }), 3)
  assert.equal(installedAddonCount({ success: true, addons: [{}, {}] }), 2)
  assert.equal(installedAddonCount({ success: true, addons: { addons: [], unsupported: true } }), 0)
  assert.equal(installedAddonCount({ success: false, addons: [] }), 0)
  assert.equal(installedAddonCount(null), 0)
})

test('the count of what getUserAddons returns through a provider is the number installed', async () => {
  const createProvider = () => ({ getAddons: async () => ({ addons: [{ transportUrl: 'a' }, { transportUrl: 'b' }] }) })
  const result = await getUserAddons({ id: 'p1' }, {}, { decrypt: () => '', StremioAPIClient: null, createProvider })
  assert.equal(result.success, true)
  assert.equal(installedAddonCount(result), 2)
})
