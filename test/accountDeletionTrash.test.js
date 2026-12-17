// Deleting an account takes the sign-ins of people waiting in Recently
// deleted too, and the legacy delete route runs the same full deletion.
const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { deleteAccountCascade } = require('../server/utils/accountDeletion')

function fakePrisma({ trash = [], users = [{ id: 'live1' }] } = {}) {
  const ops = []
  const base = {
    appAccount: {
      findUnique: async () => ({ id: 'acc1', uuid: 'u' }),
      delete: (a) => ({ table: 'appAccount', where: a.where }),
    },
    user: {
      findMany: async ({ where }) => (where.id ? users.filter((u) => where.id.in.includes(u.id)) : users),
      deleteMany: ({ where }) => ({ table: 'user', where }),
    },
    trashItem: {
      findMany: async () => trash,
      deleteMany: ({ where }) => ({ table: 'trashItem', where }),
    },
    $transaction: async (list) => { ops.push(...list) },
  }
  const prisma = new Proxy(base, { get: (t, k) => t[k] || { deleteMany: ({ where }) => ({ table: k, where }) } })
  return { prisma, ops }
}

test('the credentials of people in Recently deleted go with the account', async () => {
  const trash = [
    { kind: 'user', payload: JSON.stringify({ user: { id: 'gone1' } }) },
    { kind: 'catalog', payload: JSON.stringify({ list: { id: 'x' } }) },
    { kind: 'user', payload: '{bad' },
  ]
  const { prisma, ops } = fakePrisma({ trash })
  require('../server/utils/backup').removeAccountBackups = () => {}
  await deleteAccountCascade(prisma, 'acc1')
  const creds = ops.filter((o) => o.table === 'userProviderCredential')
  const ids = creds.flatMap((o) => o.where.userId.in)
  assert.ok(ids.includes('live1'))
  assert.ok(ids.includes('gone1'))
  assert.ok(ops.some((o) => o.table === 'watchActivity' && o.where.userId?.in?.includes('gone1')))
})

test('someone restored and living in another account keeps everything, and when that cannot be checked nothing is deleted', async () => {
  require('../server/utils/backup').removeAccountBackups = () => {}
  const trash = [{ kind: 'user', payload: JSON.stringify({ user: { id: 'restored' } }) }]
  // findMany by id finds them in any account; by account it lists only live1.
  const { prisma, ops } = fakePrisma({ trash })
  prisma.user.findMany = async ({ where }) => (where.id ? [{ id: 'restored' }] : [{ id: 'live1' }])
  await deleteAccountCascade(prisma, 'acc1')
  assert.ok(!ops.some((o) => o.where?.userId?.in?.includes('restored')))

  const second = fakePrisma({ trash })
  second.prisma.user.findMany = async ({ where }) => { if (where.id) throw new Error('database busy'); return [{ id: 'live1' }] }
  await assert.rejects(() => deleteAccountCascade(second.prisma, 'acc1'), /database busy/)
  assert.equal(second.ops.length, 0)
})

test('the legacy DELETE /account runs the full deletion and removes the backups', async (t) => {
  const backup = require('../server/utils/backup')
  const removed = []
  const saved = backup.removeAccountBackups
  backup.removeAccountBackups = (id) => removed.push(id)
  t.after(() => { backup.removeAccountBackups = saved })
  const { prisma, ops } = fakePrisma()
  const { issueAccessToken, issueRefreshToken, cookieName, parseCookies, verifyAccountToken } = require('../server/utils/auth')
  const router = require('../server/routes/publicAuth')({
    prisma, INSTANCE_TYPE: 'public', PRIVATE_AUTH_ENABLED: false, DEFAULT_ACCOUNT_ID: 'default',
    issueAccessToken, issueRefreshToken, cookieName, isProdEnv: () => false, parseCookies, verifyAccountToken,
  })
  const app = express()
  app.use((req, _res, next) => { req.appAccountId = 'acc1'; next() })
  app.use('/api/public-auth', router)
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public-auth/account`, { method: 'DELETE' })
  assert.equal(res.status, 200)
  assert.deepEqual(removed, ['acc1'])
  assert.ok(ops.some((o) => o.table === 'vaultEntry'))
  assert.ok(ops.some((o) => o.table === 'appAccount'))
})
