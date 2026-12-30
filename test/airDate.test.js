// client/lib/airDate.ts: an air date with no time is a calendar day, the same
// day in every timezone; one with a time is that moment.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

function compiled() {
  const clientDir = path.join(__dirname, '..', 'client')
  let ts
  try { ts = require(require.resolve('typescript', { paths: [clientDir] })) } catch { return null }
  const source = fs.readFileSync(path.join(clientDir, 'lib', 'airDate.ts'), 'utf8')
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
}

const code = compiled()
const opts = { skip: !code }

// The timezone is fixed when a process starts, so each one gets its own.
function inZone(tz, body) {
  const out = execFileSync(process.execPath, ['-e', `const exports = {};\n${code}\nconsole.log(JSON.stringify((() => {${body}})()))`], { env: { ...process.env, TZ: tz }, encoding: 'utf8' })
  return JSON.parse(out)
}

const ZONES = ['America/Los_Angeles', 'America/New_York', 'UTC', 'Asia/Tokyo', 'Pacific/Auckland']

for (const tz of ZONES) {
  test(`a date with no time keeps its day and shows no time (${tz})`, opts, () => {
    const seen = inZone(tz, `
      return ['2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00Z', '2026-12-24', '2026-12-24T00:00:07.000Z', '2026-12-24T00:00:59Z'].map((iso) => {
        const at = airMoment(iso)
        return [at.getFullYear(), at.getMonth() + 1, at.getDate(), hasAirTime(at)]
      })`)
    for (const s of seen) assert.deepEqual(s, [2026, 12, 24, false])
  })

  test(`counts whole days to a date with no time (${tz})`, opts, () => {
    const said = inZone(tz, `
      const at = airMoment('2026-12-24T00:00:00.000Z')
      return [[21, 23], [22, 1], [23, 23], [24, 9]].map(([d, h]) => untilAir(at, new Date(2026, 11, d, h).getTime()))`)
    assert.deepEqual(said, ['in 3 days', 'in 2 days', 'Tomorrow', 'Out now'])
  })
}

test('a date with a time stays that moment', opts, () => {
  const [ms, day, hour, said, bad] = inZone('America/Los_Angeles', `
    const at = airMoment('2026-12-25T02:00:00.000Z')
    return [at.getTime(), at.getDate(), at.getHours(), untilAir(at, at.getTime() - 5 * 3600000), Number.isNaN(airMoment('').getTime())]`)
  assert.equal(ms, Date.parse('2026-12-25T02:00:00.000Z'))
  assert.deepEqual([day, hour, said, bad], [24, 18, 'in 5 h', true])
})
