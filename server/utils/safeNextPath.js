// Where to send someone after they sign in again: the page they were on.
// Only an address inside SlickSync is ever accepted - never an outside link -
// and an admin address never serves a member's sign-in (or the reverse).
// The same rules are in client/lib/safeNextPath.ts; test/safeNextPath.test.js
// runs one table of cases against both.
//
// area 'admin': any page of the admin side. area 'user': the member area (/user...).
// Returns the path (with its query) to go to, or null to use the usual landing page.

const PLACEHOLDER_ORIGIN = 'http://slicksync.invalid'
// Pages with no sign-in behind them, and the sign-in pages themselves.
const NOT_A_DESTINATION = ['/login', '/register', '/superadmin', '/invite', '/u', '/api', '/_next']
// Control characters are exactly what this refuses.
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\\\u0000-\u001f\u007f]/

function safeNextPath(raw, area = 'admin') {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) return null
  // One slash, then not another slash or a backslash (which browsers read as one).
  if (raw[0] !== '/' || raw[1] === '/' || raw[1] === '\\') return null
  if (BAD_CHARS.test(raw)) return null
  // The same checks on what it decodes to ('/%2F%2Fevil.com', '/%5Cevil.com').
  let decoded
  try { decoded = decodeURIComponent(raw) } catch { return null }
  if (/^\/[/\\]/.test(decoded) || BAD_CHARS.test(decoded)) return null
  let url
  try { url = new URL(raw, PLACEHOLDER_ORIGIN) } catch { return null }
  if (url.origin !== PLACEHOLDER_ORIGIN) return null
  const path = url.pathname
  if (path.startsWith('//')) return null
  const lower = path.toLowerCase()
  if (NOT_A_DESTINATION.some((p) => lower === p || lower.startsWith(`${p}/`))) return null
  const member = lower === '/user' || lower.startsWith('/user/')
  if ((area === 'user') !== member) return null
  return path + url.search
}

module.exports = { safeNextPath }
