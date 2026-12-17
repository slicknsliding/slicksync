// AIOMetadata's People page reads every household user's tag list
// (JellyfinUser.tags) and fails to open on a user without one - which is how
// users added from SlickSync's household card were saved. Every SlickSync save
// now gives each user a list, and the 30-minute look mends configurations
// already saved without one, once.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { withTagLists, writeConfig } = require('../server/utils/aiometadataHousehold')
const { mendTagLists } = require('../server/utils/aiometadataConfig')

const UUID = '11111111-2222-4333-8444-555555555555'

async function fakeAiometadata(t, config) {
  const app = express()
  app.use(express.json())
  const saves = []
  app.post('/api/config/load/:uuid', (req, res) => res.json({ config }))
  app.put('/api/config/update/:uuid', (req, res) => {
    saves.push(req.body.config)
    res.json({ success: true })
  })
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  return { access: { base: `http://127.0.0.1:${server.address().port}`, uuid: UUID, password: 'pw' }, saves }
}

test('a user without a tag list gets an empty one; lists already there stay', () => {
  const config = { jellyfinUserName: 'Main', jellyfinUsers: [{ id: 'kid', name: 'Kid', pin: '1234' }, { id: 'mum', name: 'Mum', tags: ['family'], hiddenTags: ['horror'] }, { id: 'odd', name: 'Odd', tags: null }] }
  const { config: out, mended } = withTagLists(config)
  assert.equal(mended, 2)
  assert.deepEqual(out.jellyfinUsers, [
    { id: 'kid', name: 'Kid', pin: '1234', tags: [] },
    { id: 'mum', name: 'Mum', tags: ['family'], hiddenTags: ['horror'] },
    { id: 'odd', name: 'Odd', tags: [] },
  ])
  assert.equal(out.jellyfinUserName, 'Main')
  assert.equal(config.jellyfinUsers[0].tags, undefined, 'the configuration read is left as it was')
})

test('nothing to mend: the same configuration back', () => {
  const config = { jellyfinUsers: [{ id: 'mum', name: 'Mum', tags: [] }] }
  assert.deepEqual(withTagLists(config), { config, mended: 0 })
  assert.deepEqual(withTagLists({ addonName: 'x' }), { config: { addonName: 'x' }, mended: 0 })
  assert.equal(withTagLists(null).mended, 0)
})

test('every save gives each household user a tag list', async (t) => {
  const { access, saves } = await fakeAiometadata(t, {})
  await writeConfig(access, { jellyfinUsers: [{ id: 'kid', name: 'Kid' }], catalogs: [] })
  assert.deepEqual(saves[0].jellyfinUsers, [{ id: 'kid', name: 'Kid', tags: [] }])
  assert.deepEqual(saves[0].catalogs, [])
})

test('the look mends a configuration saved without tag lists, once', async (t) => {
  const broken = { jellyfinUsers: [{ id: 'kid', name: 'Kid' }] }
  const { access, saves } = await fakeAiometadata(t, broken)
  const person = { id: 'p1', username: 'Kid', accountId: 'default', jellyfinServerUrl: `${access.base}/jellyfin/${UUID}`, aioConfigId: UUID }
  const prisma = {} // the rebaseline after the save may fail; the save stands
  assert.equal(await mendTagLists(prisma, person, access, broken, 'default|one'), true)
  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0].jellyfinUsers, [{ id: 'kid', name: 'Kid', tags: [] }])
  // An AIOMetadata that drops the list again isn't written every look.
  assert.equal(await mendTagLists(prisma, person, access, broken, 'default|one'), false)
  assert.equal(saves.length, 1)
})

test('the look leaves a configuration alone when every user has a tag list', async (t) => {
  const fine = { jellyfinUsers: [{ id: 'kid', name: 'Kid', tags: [] }] }
  const { access, saves } = await fakeAiometadata(t, fine)
  const person = { id: 'p2', username: 'Kid', accountId: 'default', jellyfinServerUrl: `${access.base}/jellyfin/${UUID}`, aioConfigId: UUID }
  assert.equal(await mendTagLists({}, person, access, fine, 'default|two'), false)
  assert.equal(saves.length, 0)
})
