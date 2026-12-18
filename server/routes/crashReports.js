// POST /api/crash-report: a page that broke reports itself (app/error.tsx).
//
// Open to anyone who can reach the app, signed in or not, so it takes very
// little: a tiny body, a strict per-address limit (index.js), and the caps in
// utils/screenCrashes.js. On a private install every report is the one
// account's; on a public one it belongs to the account of whoever is signed
// in (the admin's session, or a person's own page), and one from nobody is
// dropped. It always answers 204, so it tells a caller nothing.
const express = require('express')
const { recordCrash } = require('../utils/screenCrashes')

module.exports = function crashReports({ prisma, INSTANCE_TYPE, DEFAULT_ACCOUNT_ID, JWT_SECRET, parseCookies, cookieName, extractBearerToken, verifyAccountToken, PRIVATE_AUTH_ENABLED = require('../utils/config').PRIVATE_AUTH_ENABLED }) {
  const router = express.Router()

  // On a private install with sign-in on, the gate sets req.appAccountId for a
  // signed-in admin; a portal person's picture cookie counts too. Anyone else is
  // anonymous: their report is kept but cannot notify or evict (screenCrashes.js).
  async function signedIn(req) {
    if (req.appAccountId) return true
    try {
      const { portalImageCookie, PORTAL_IMAGE_COOKIE } = require('../utils/portalImageCookie')
      const acc = await portalImageCookie.account((parseCookies(req) || {})[PORTAL_IMAGE_COOKIE], JWT_SECRET, prisma)
      return !!acc && acc === (DEFAULT_ACCOUNT_ID || 'default')
    } catch { return false }
  }

  async function accountFor(req) {
    if (INSTANCE_TYPE !== 'public') return DEFAULT_ACCOUNT_ID || 'default'
    const cookies = parseCookies(req) || {}
    const tries = [
      [cookies[cookieName('sfm_at')], ['access']],
      [cookies[cookieName('sfm_rt')], ['refresh']],
      [extractBearerToken(req), ['access']],
    ]
    for (const [token, kinds] of tries) {
      if (!token) continue
      try {
        const accId = verifyAccountToken(token, kinds, JWT_SECRET).accId
        const acct = await prisma.appAccount.findUnique({ where: { id: accId }, select: { id: true, disabled: true } })
        if (acct && !acct.disabled) return acct.id
      } catch { /* not this one */ }
    }
    try {
      const { portalImageCookie, PORTAL_IMAGE_COOKIE } = require('../utils/portalImageCookie')
      return await portalImageCookie.account(cookies[PORTAL_IMAGE_COOKIE], JWT_SECRET, prisma)
    } catch { return null }
  }

  router.post('/', async (req, res) => {
    try {
      const accountId = await accountFor(req)
      const body = req.body && typeof req.body === 'object' ? req.body : {}
      if (accountId) {
        const anonymous = INSTANCE_TYPE !== 'public' && !!PRIVATE_AUTH_ENABLED && !(await signedIn(req))
        await recordCrash(prisma, accountId, {
          kind: body.kind,
          page: body.page,
          version: body.version,
          client: body.client,
        }, { ua: req.get('user-agent') || '', anonymous })
      }
    } catch (e) {
      console.warn('[ScreenCrashes] Report not kept:', e?.message)
    }
    res.status(204).end()
  })

  return router
}
