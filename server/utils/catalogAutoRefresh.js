// Daily-ticking re-pull of every CustomList with autoRefresh:true, keeping
// an imported catalog (TMDb/MDBList list URL) in sync with its source
// automatically instead of only ever on a manual "Refresh" click. Reuses
// refreshListFromSourceForAccount - the exact same fetch-and-diff logic the
// manual route uses - so this never drifts from what a human-triggered
// refresh would do; it just always applies (that's the whole point of
// opting in), where the manual route shows a diff first.
//
// autoRefreshFrequency ('daily' default, or 'weekly') is applied by simply
// skipping a list on ticks where it isn't due yet, rather than running a
// second weekly timer - one scheduler, per-list gating.

let refreshTimer = null
const INTERVAL_HOURS = 24
const WEEKLY_MIN_GAP_MS = 7 * 24 * 60 * 60 * 1000

// An unattended refresh must not wipe or gut a catalog because the source (or
// a lookup in front of it) had a bad day: an empty result, or one more than
// 30% smaller than what the catalog holds now, is left for a person to look
// at via the manual Refresh, which shows the diff first.
const MAX_AUTO_SHRINK = 0.3
function shouldApplyRefresh(currentCount, freshCount) {
  if (freshCount <= 0) return false
  if (currentCount > 0 && freshCount < currentCount * (1 - MAX_AUTO_SHRINK)) return false
  return true
}

async function runCatalogAutoRefresh(prisma) {
  try {
    const { refreshListFromSourceForAccount, detectProvider } = require('./listImport')
    // Held back or can't update: kept on the catalog and told once - see
    // catalogRefreshProblems.js.
    const problems = require('./catalogRefreshProblems')
    // Two kinds of self-updating catalog ride this same tick: URL-imported
    // ones (re-pull the source) and Smart Catalogs (re-evaluate the stored
    // rule). Both are opt-in via autoRefresh; which one a list is depends on
    // whether it carries a source URL or a rule.
    // Accounts switched off in the Superadmin panel are left out.
    const switchedOff = await require('./helpers/database').disabledAccountIds(prisma)
    const lists = (await prisma.customList.findMany({
      where: {
        autoRefresh: true,
        OR: [{ importSourceUrl: { not: null } }, { smartRuleJson: { not: null } }],
      },
    })).filter((list) => !switchedOff.has(list.accountId))
    let ok = 0
    let skipped = 0
    for (const list of lists) {
      if (list.autoRefreshFrequency === 'weekly' && list.lastAutoRefreshAt) {
        const sinceLast = Date.now() - new Date(list.lastAutoRefreshAt).getTime()
        if (sinceLast < WEEKLY_MIN_GAP_MS) { skipped++; continue }
      }
      try {
        if (list.smartRuleJson) {
          const { refreshSmartCatalog } = require('./smartCatalogs')
          const { resolveTmdbKeyForAccount } = require('./listImport')
          const tmdbKey = await resolveTmdbKeyForAccount(prisma, list.accountId)
          let failure = null
          const result = await refreshSmartCatalog(prisma, list.accountId, list, tmdbKey, { onError: (e) => { failure = e } })
          // null = could not evaluate (no key, TMDb down). The catalog keeps
          // whatever it already had rather than being emptied.
          if (result) {
            ok++
            await problems.clearProblem(prisma, list)
          } else {
            skipped++
            if (failure || !tmdbKey) await problems.recordProblem(prisma, list, problems.failedProblem(problems.describeFailure(failure, list, null, { noKey: !tmdbKey })))
          }
          continue
        }
        let fetched
        try {
          fetched = await refreshListFromSourceForAccount(prisma, list.accountId, list)
        } catch (err) {
          console.warn(`[CatalogAutoRefresh] Failed for list ${list.id} (${list.name}):`, err?.message || err)
          let provider = null
          try { provider = detectProvider(list.importSourceUrl) } catch {}
          await problems.recordProblem(prisma, list, problems.failedProblem(problems.describeFailure(err, list, provider)))
          continue
        }
        const { items } = fetched
        let currentCount = 0
        try { const cur = JSON.parse(list.itemsJson || '[]'); currentCount = Array.isArray(cur) ? cur.length : 0 } catch {}
        if (!shouldApplyRefresh(currentCount, items.length)) {
          console.warn(`[CatalogAutoRefresh] Not applying refresh for list ${list.id} (${list.name}): ${items.length} items from the source vs ${currentCount} now`)
          skipped++
          await problems.recordProblem(prisma, list, problems.heldProblem(currentCount, items.length))
          continue
        }
        await prisma.customList.update({
          where: { id: list.id },
          data: { itemsJson: JSON.stringify(items), lastAutoRefreshAt: new Date() },
        })
        ok++
        await problems.clearProblem(prisma, list)
      } catch (err) {
        console.warn(`[CatalogAutoRefresh] Failed for list ${list.id} (${list.name}):`, err?.message || err)
      }
    }
    if (lists.length > 0) console.log(`[CatalogAutoRefresh] ${ok}/${lists.length} catalogs refreshed${skipped > 0 ? ` (${skipped} not due yet)` : ''}`)
  } catch (err) {
    console.warn('[CatalogAutoRefresh] Run failed:', err?.message || err)
  }
}

function scheduleCatalogAutoRefresh(prisma) {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  const intervalMs = INTERVAL_HOURS * 60 * 60 * 1000
  // Run once shortly after boot (staggered well past the other boot-time
  // schedulers), then daily.
  setTimeout(() => runCatalogAutoRefresh(prisma), 90 * 1000)
  refreshTimer = setInterval(() => runCatalogAutoRefresh(prisma), intervalMs)
  console.log(`[CatalogAutoRefresh] Scheduled every ${INTERVAL_HOURS}h`)
}

module.exports = { scheduleCatalogAutoRefresh, runCatalogAutoRefresh, shouldApplyRefresh }
