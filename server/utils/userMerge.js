// Account merge: absorb a second provider's account (Stremio<->Nuvio, same
// real person) into an existing User row, rather than leaving them as two
// permanently separate entries. See prisma/schema.sqlite.prisma's
// UserProviderCredential model comment and the plan this was built from for
// the full "why a side table, not a bigger User row" reasoning.
//
// All exports take a Prisma client (or transaction client) as their first
// arg so mergeUsers/undoMerge can run their write path inside a single
// $transaction.
//
// Undo is a best-effort structural reversal, not a time machine: it splits
// the two accounts back apart and restores each side's original rows, but
// any NEW watching recorded on the merged account between the merge and the
// undo rides along with whichever row it landed on - there is no way to
// tell "this delta happened before/after the merge" after the fact.

const fs = require('fs')
const path = require('path')
const { forRecord, fromRecord, keyHistory } = require('./profileKeys')

// Merging moves a person's whole history row by row, and Prisma closes an
// interactive transaction after five seconds by default - a person with a
// year of history ran out of time, the transaction rolled back and the merge
// failed every time. These get the room they need.
const LONG_TRANSACTION = { timeout: 10 * 60 * 1000, maxWait: 30 * 1000 }
// A long transaction that also changes group members: it holds the
// household's membership queue (helpers/database.js) for its whole length,
// so no other membership change reads the list before this one commits.
function runMembershipTransaction(prisma, accountId, fn) {
  return require('./helpers/database').withMembershipLock(accountId, () => runLongTransaction(prisma, fn))
    // Who is who changed: Keep my apps in step lists its profiles afresh.
    .finally(() => require('./watchCopy/inStep').forget(accountId || require('./config').DEFAULT_ACCOUNT_ID))
}

function runLongTransaction(prisma, fn) {
  return prisma.$transaction(fn, LONG_TRANSACTION)
}

/**
 * Counts + warnings for the merge confirmation modal, before anything is
 * actually touched.
 */
async function getMergePreview(prisma, survivorId, donorId, accountId) {
  // Both people must belong to the caller's account: a bare id lookup would
  // let one household read or absorb another's people.
  if (!accountId) throw new Error('Account not found')
  const [survivor, donor] = await Promise.all([
    prisma.user.findFirst({ where: { id: survivorId, accountId }, select: { id: true, username: true, providerType: true, jellyfinServerKind: true, accountId: true } }),
    prisma.user.findFirst({ where: { id: donorId, accountId }, select: { id: true, username: true, providerType: true, jellyfinServerKind: true, accountId: true } }),
  ])
  if (!survivor) throw new Error('Survivor user not found')
  if (!donor) throw new Error('Donor user not found')
  if (survivor.providerType === donor.providerType) {
    throw new Error('Both accounts use the same provider - merge is for pairing two different providers')
  }
  // A Nuvio profile other than the main one shares its login with the main
  // person. Absorbed into another provider's user it would lose which
  // profile it is, and every sync would then write that user's addons into
  // the main profile's list. Profiles are combined from Nuvio profiles on the Users page.
  const donorProfile = await prisma.user.findFirst({ where: { id: donorId, accountId }, select: { nuvioProfileId: true } })
  if (donor.providerType === 'nuvio' && Number(donorProfile?.nuvioProfileId || 1) > 1) {
    throw new Error('This is one profile of a shared Nuvio account. Combine profiles from Nuvio profiles on the Users page instead')
  }
  // A person holds one sign-in per app. The donor brings every sign-in it
  // has - its own and any an earlier merge gave it - so none may already be
  // on the survivor.
  const [survivorSignIns, donorSignIns] = await Promise.all([signInsOf(prisma, survivor), signInsOf(prisma, donor)])
  const clash = [...donorSignIns.keys()].find((type) => survivorSignIns.has(type))
  if (clash) {
    throw new Error(`Both people already have a ${survivorSignIns.get(clash)} sign-in. A person keeps one sign-in per app: undo one of the earlier merges first`)
  }

  const [movieCount, episodeCount, sessionCount, snapshotCount, survivorGroup, donorGroup] = await Promise.all([
    prisma.movieWatchHistory.count({ where: { userId: donorId } }),
    prisma.episodeWatchHistory.count({ where: { userId: donorId } }),
    prisma.watchSession.count({ where: { userId: donorId } }),
    prisma.watchSnapshot.count({ where: { userId: donorId } }),
    prisma.group.findFirst({ where: { accountId: survivor.accountId, userIds: { contains: survivorId } }, select: { id: true, name: true } }),
    prisma.group.findFirst({ where: { accountId: survivor.accountId, userIds: { contains: donorId } }, select: { id: true, name: true } }),
  ])

  return {
    survivor: { id: survivor.id, username: survivor.username, providerType: survivor.providerType },
    donor: { id: donor.id, username: donor.username, providerType: donor.providerType },
    movieCount,
    episodeCount,
    sessionCount,
    snapshotCount,
    survivorGroupName: survivorGroup?.name || null,
    donorGroupName: donorGroup?.name || null,
    // The merge deliberately does NOT auto-add the survivor to the donor's
    // group - that would silently change which addons the absorbed provider
    // receives. Surfaced here so the admin can decide via normal group
    // management afterward instead.
    groupsDiffer: !!(donorGroup && (!survivorGroup || donorGroup.id !== survivorGroup.id)),
    // Every sign-in the survivor ends up with.
    signIns: [...new Set([...survivorSignIns.values(), ...donorSignIns.values()])],
  }
}

const APP_NAME = { stremio: 'Stremio', nuvio: 'Nuvio', jellyfin: 'Jellyfin' }
const KIND_NAME = { aiostreams: 'AIOStreams', aiometadata: 'AIOMetadata' }
const appName = (type, kind) => (type === 'jellyfin' && KIND_NAME[kind]) || APP_NAME[type] || type

/**
 * A person's sign-ins, app -> name: their own login and each one a merge gave
 * them. A sign-in SlickSync made for a household Jellyfin server isn't
 * counted - a merged-in login of the same app takes its place.
 */
async function signInsOf(prisma, user) {
  const out = new Map([[user.providerType || 'stremio', appName(user.providerType || 'stremio', user.jellyfinServerKind)]])
  const credentials = await prisma.userProviderCredential.findMany({ where: { userId: user.id } }).catch(() => [])
  for (const c of credentials) if (!c.origin && !out.has(c.providerType)) out.set(c.providerType, appName(c.providerType, c.jellyfinServerKind))
  return out
}

/**
 * The merge Undo reverses: the newest one. A sign-in the donor brought along
 * from an earlier merge of its own is older, and goes back with its donor.
 */
function newestMerge(prisma, survivorId) {
  return prisma.userProviderCredential.findFirst({ where: { userId: survivorId, origin: null }, orderBy: { createdAt: 'desc' } })
}

function readArchive(dataDir, file) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'backup', 'merges', file), 'utf8')) } catch { return null }
}

/**
 * The configuration a merged-in AIOStreams or AIOMetadata sign-in was added
 * with: { aioConfigId, aioConfigPassword } (the password as it is stored),
 * both null when SlickSync can't tell. A merge keeps the sign-in alone; the
 * configuration password stays on the absorbed person's row in that merge's
 * record, which Undo merge puts back - so it is read from there, and nothing
 * is written on the person it was merged into.
 */
const mergedConfigs = new Map() // the record's path -> what it holds of the absorbed sign-in
function configOfMerged(credential, accountId, { dataDir = path.join(process.cwd(), 'data') } = {}) {
  const none = { aioConfigId: null, aioConfigPassword: null }
  const file = credential?.mergeArchivePath
  if (!file || !credential.donorId || file !== path.basename(file)) return none
  const key = path.join(dataDir, 'backup', 'merges', file)
  let held = mergedConfigs.get(key)
  if (!held) {
    const archive = readArchive(dataDir, file)
    if (!archive?.donor) return none // not kept: a record that can't be read now may be readable later
    const d = archive.donor
    held = { donorId: archive.donorId, accountId: d.accountId, jellyfinServerUrl: d.jellyfinServerUrl, jellyfinUserId: d.jellyfinUserId, aioConfigId: d.aioConfigId || null, aioConfigPassword: d.aioConfigPassword || null }
    mergedConfigs.set(key, held)
    if (mergedConfigs.size > 200) mergedConfigs.delete(mergedConfigs.keys().next().value)
  }
  // Only the record of this very sign-in: that person of this account, that
  // server, that user.
  if (held.donorId !== credential.donorId || held.accountId !== accountId || !held.jellyfinUserId || held.jellyfinUserId !== credential.jellyfinUserId || held.jellyfinServerUrl !== credential.jellyfinServerUrl) return none
  return { aioConfigId: held.aioConfigId, aioConfigPassword: held.aioConfigPassword }
}

/**
 * Merges made before Dec 16 2026 left the donor's own merged-in sign-ins,
 * and its AIOStreams/AIOMetadata household, under the donor's id - which no
 * longer exists, so nothing read them again: merging a Stremio+Nuvio person
 * into their Jellyfin person lost the Stremio sign-in. Each goes to the
 * person the donor was merged into (following merges of merges), unless that
 * person already has a sign-in for that app. Safe to run at every start.
 */
async function rehomeLeftSignIns(prisma) {
  const credentials = await prisma.userProviderCredential.findMany()
  const profiles = prisma.jellyfinProfile ? await prisma.jellyfinProfile.findMany({ select: { id: true, ownerUserId: true, ownUserId: true, jellyfinUserId: true } }) : []
  const ids = new Set([...credentials.map((c) => c.userId), ...profiles.flatMap((p) => [p.ownerUserId, p.ownUserId].filter(Boolean))])
  const people = new Map((await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, providerType: true } })).map((u) => [u.id, u]))
  // Who absorbed whom: a merge's credential names its donor.
  const absorbedBy = new Map(credentials.filter((c) => !c.origin && c.donorId).map((c) => [c.donorId, c.userId]))
  const resolve = (id) => {
    const seen = new Set()
    let at = id
    while (!people.has(at)) {
      if (seen.has(at) || !absorbedBy.has(at)) return null
      seen.add(at)
      at = absorbedBy.get(at)
    }
    return at === id ? null : at
  }
  const held = (userId) => new Set([people.get(userId)?.providerType, ...credentials.filter((c) => c.userId === userId).map((c) => c.providerType)])
  let moved = 0
  for (const c of credentials) {
    if (people.has(c.userId)) continue
    const to = resolve(c.userId)
    if (!to) continue
    if (held(to).has(c.providerType)) {
      console.warn(`[merge] A left-behind ${c.providerType} sign-in wasn't put back: that person already has one`)
      continue
    }
    await prisma.userProviderCredential.update({ where: { id: c.id }, data: { userId: to } })
    c.userId = to
    moved += 1
  }
  for (const p of profiles) {
    const owner = people.has(p.ownerUserId) ? null : resolve(p.ownerUserId)
    const own = p.ownUserId && !people.has(p.ownUserId) ? resolve(p.ownUserId) : null
    if (owner && profiles.some((q) => q.ownerUserId === owner && q.jellyfinUserId === p.jellyfinUserId)) continue
    if (!owner && !own) continue
    await prisma.jellyfinProfile.update({ where: { id: p.id }, data: { ...(owner ? { ownerUserId: owner } : {}), ...(own ? { ownUserId: own } : {}) } })
    if (owner) p.ownerUserId = owner
    if (own) p.ownUserId = own
    moved += 1
  }
  if (moved) console.log(`[merge] Put ${moved} left-behind sign-in(s) and profile(s) back on the people they were merged into`)
  return moved
}

/**
 * Is there anything to undo for this survivor, and can it actually be
 * reversed (vs. a pre-undo-support merge with no archive on file)?
 */
async function getUndoInfo(prisma, survivorId, accountId, { dataDir = path.join(process.cwd(), 'data') } = {}) {
  if (!accountId || !await prisma.user.findFirst({ where: { id: survivorId, accountId }, select: { id: true } })) return null
  // A sign-in made for a Jellyfin server on the Addons page isn't a merge.
  const credential = await newestMerge(prisma, survivorId)
  if (!credential) return null
  // The donor's User row is gone by the time this is called (that's the
  // whole point of the merge) - its username only still exists in the
  // archive file, never in a live `user` query.
  const archiveFullPath = credential.mergeArchivePath
    ? path.join(dataDir, 'backup', 'merges', credential.mergeArchivePath)
    : null
  let donor = null
  if (archiveFullPath && fs.existsSync(archiveFullPath)) {
    try {
      donor = JSON.parse(fs.readFileSync(archiveFullPath, 'utf8')).donor || null
    } catch { /* leave null - undoable still reflects the file existing */ }
  }
  return {
    providerType: credential.providerType,
    donorUsername: donor?.username || null,
    donorEmail: donor?.email || null,
    donorAvatarUrl: donor?.avatarUrl || null,
    // The archive holds the donor's whole row, so its Gravatar choice is in there.
    donorUseGravatar: donor?.useGravatar === true,
    donorColorIndex: donor?.colorIndex ?? null,
    undoable: !!(credential.donorId && archiveFullPath && fs.existsSync(archiveFullPath)),
  }
}

// What makes two rows "the same title" in each table that has a unique key.
const NATURAL_KEY = {
  movieWatchHistory: (r) => ({ accountId: r.accountId, userId: r.userId, itemId: r.itemId }),
  episodeWatchHistory: (r) => ({ accountId: r.accountId, userId: r.userId, videoId: r.videoId }),
  watchSnapshot: (r) => ({ accountId: r.accountId, userId: r.userId, itemId: r.itemId, date: r.date }),
  watchSession: (r) => ({ accountId: r.accountId, userId: r.userId, itemId: r.itemId }),
  dismissedContinueWatching: (r) => ({ accountId: r.accountId, userId: r.userId, showId: r.showId }),
  watchedMark: (r) => ({ accountId: r.accountId, userId: r.userId, videoId: r.videoId }),
}

// One consistent tie-break across every collision-prone table: keep
// whichever row is more recent. WatchSession additionally prefers an
// isActive row over a finished one (a live session is a stronger signal
// than an old completed one, regardless of which started more recently).
function pickSurvivorRow(existing, incoming, recencyField, { preferActive = false } = {}) {
  if (preferActive && existing.isActive !== incoming.isActive) {
    return existing.isActive ? existing : incoming
  }
  const existingTime = new Date(existing[recencyField]).getTime()
  const incomingTime = new Date(incoming[recencyField]).getTime()
  return incomingTime >= existingTime ? incoming : existing
}

// Re-points every donor row in a table to the survivor's userId, resolving
// a per-row collision (both accounts already have a row for the same
// natural key) via pickSurvivorRow instead of letting the unique constraint
// throw. Every donor row (win or lose) is recorded into `archive.donorRows`
// before anything is touched, and any survivor row that loses a collision
// is recorded into `archive.overwrittenSurvivorRows` before it's deleted -
// together these are exactly what undoMerge() needs to put both accounts
// back the way they were.
// WatchSnapshot's counters are BigInt on Postgres, which JSON can't write.
const bigintAsText = (key, value) => (typeof value === 'bigint' ? value.toString() : value)
async function migrateTable(tx, modelName, survivorId, donorId, recencyField, findUniqueKey, { preferActive = false, archive }) {
  const donorRows = await tx[modelName].findMany({ where: { userId: donorId } })
  // The record keeps rows without their profile key, and the keys beside
  // them (utils/profileKeys.js).
  const keys = (archive.profileKeys = archive.profileKeys || {})
  archive.donorRows[modelName] = forRecord(donorRows, keys)
  for (const row of donorRows) {
    const existing = await tx[modelName].findFirst({ where: findUniqueKey(row) })
    if (!existing) {
      await tx[modelName].update({ where: { id: row.id }, data: { userId: survivorId } })
      continue
    }
    const winner = pickSurvivorRow(existing, row, recencyField, { preferActive })
    if (winner.id === row.id) {
      // The donor's row wins - archive + delete the survivor's existing one, then move the donor's row over.
      archive.overwrittenSurvivorRows[modelName] = archive.overwrittenSurvivorRows[modelName] || []
      archive.overwrittenSurvivorRows[modelName].push(...forRecord([existing], keys))
      await tx[modelName].delete({ where: { id: existing.id } })
      await tx[modelName].update({ where: { id: row.id }, data: { userId: survivorId } })
    } else {
      // The survivor's existing row wins - just drop the donor's duplicate (already archived above).
      await tx[modelName].delete({ where: { id: row.id } })
    }
  }
}

/**
 * Runs the actual merge in one transaction. Returns a summary for logging/
 * the API response. Throws (aborting the transaction) on any validation
 * failure - nothing partial is left behind either way.
 */
async function mergeUsers(prisma, survivorId, donorId, accountId, { dataDir = path.join(process.cwd(), 'data') } = {}) {
  const preview = await getMergePreview(prisma, survivorId, donorId, accountId)

  const donorFull = await prisma.user.findFirst({ where: { id: donorId, accountId } })
  if (!donorFull) throw new Error('Donor user not found')

  const existingSecondary = await prisma.userProviderCredential.findUnique({
    where: { userId_providerType: { userId: survivorId, providerType: donorFull.providerType } },
  })
  if (existingSecondary && !existingSecondary.origin) throw new Error(`Survivor already has a ${donorFull.providerType} account absorbed`)

  // Archive filename is decided up front so the UserProviderCredential row
  // can point at it from the moment it's created, inside the same
  // transaction - no second write needed to link them after the fact.
  const archiveDir = path.join(dataDir, 'backup', 'merges')
  fs.mkdirSync(archiveDir, { recursive: true })
  const archiveFilename = `${donorId}-${Date.now()}.json`
  const archivePath = path.join(archiveDir, archiveFilename)

  // Filled in by migrateTable/the dismissed/activity passes below as they
  // run, then written to disk once the transaction has actually committed -
  // this IS the recovery data undoMerge() reads back, not just a debug log.
  const archive = { donorRows: {}, overwrittenSurvivorRows: {}, donorGroupIds: [], movedCredentialIds: [], droppedDonorCredentials: [], movedProfileIds: [], separatedProfileIds: [] }

  await runMembershipTransaction(prisma, donorFull.accountId, async (tx) => {
    // What the donor was kept in step with goes along with their sign-in.
    // First, while each still holds only their own sign-ins: that is how the
    // survivor's own are told apart, and left out of a row that comes with the donor.
    await require('./watchCopy/keepInStep').rehome(tx, accountId, donorId, survivorId)

    const survivorCredentials = await tx.userProviderCredential.findMany({ where: { userId: survivorId } })
    const donorCredentials = await tx.userProviderCredential.findMany({ where: { userId: donorId } })
    // A sign-in SlickSync made for a household Jellyfin server gives way to
    // the person's own login being merged in; the server's next sync sees
    // they have one and doesn't make it again.
    if (existingSecondary?.origin) await tx.userProviderCredential.delete({ where: { id: existingSecondary.id } })
    // 1. Absorb the donor's credentials as a secondary provider on the survivor.
    await tx.userProviderCredential.create({
      data: {
        userId: survivorId,
        providerType: donorFull.providerType,
        stremioAuthKey: donorFull.stremioAuthKey,
        nuvioRefreshToken: donorFull.nuvioRefreshToken,
        nuvioUserId: donorFull.nuvioUserId,
        jellyfinServerUrl: donorFull.jellyfinServerUrl,
        jellyfinServerId: donorFull.jellyfinServerId,
        jellyfinServerKind: donorFull.jellyfinServerKind,
        jellyfinUserId: donorFull.jellyfinUserId,
        jellyfinUserName: donorFull.jellyfinUserName,
        jellyfinToken: donorFull.jellyfinToken,
        donorId,
        mergeArchivePath: archiveFilename,
      },
    })

    // 1b. The sign-ins the donor holds from merges of its own come along.
    // Left on the donor's id they were never read again - a Stremio+Nuvio
    // person merged into their Jellyfin person lost the Stremio sign-in. One
    // per app: a sign-in SlickSync made for a household server gives way on
    // either side (getMergePreview already refused two real ones).
    for (const c of donorCredentials) {
      const mine = survivorCredentials.find((s) => s.providerType === c.providerType)
      const survivorHasOne = preview.survivor.providerType === c.providerType || (mine && !mine.origin)
      if (c.origin && (survivorHasOne || mine)) {
        archive.droppedDonorCredentials.push(c)
        await tx.userProviderCredential.delete({ where: { id: c.id } })
        continue
      }
      if (survivorHasOne) throw new Error(`Both people already have a ${appName(c.providerType, c.jellyfinServerKind)} sign-in`)
      if (mine?.origin) await tx.userProviderCredential.delete({ where: { id: mine.id } })
      await tx.userProviderCredential.update({ where: { id: c.id }, data: { userId: survivorId } })
      archive.movedCredentialIds.push(c.id)
    }

    // 1c. The household on the donor's AIOStreams/AIOMetadata sign-in
    // follows that sign-in, and a household profile that was separated into
    // the donor is now the survivor's.
    const donorHoldsJellyfin = donorFull.providerType === 'jellyfin' || donorCredentials.some((c) => c.providerType === 'jellyfin' && !c.origin)
    if (donorHoldsJellyfin && tx.jellyfinProfile) {
      const taken = new Set((await tx.jellyfinProfile.findMany({ where: { ownerUserId: survivorId }, select: { jellyfinUserId: true } })).map((r) => r.jellyfinUserId))
      const owned = (await tx.jellyfinProfile.findMany({ where: { ownerUserId: donorId }, select: { id: true, jellyfinUserId: true } })).filter((r) => !taken.has(r.jellyfinUserId))
      const separated = await tx.jellyfinProfile.findMany({ where: { ownUserId: donorId }, select: { id: true } })
      archive.movedProfileIds = owned.map((r) => r.id)
      archive.separatedProfileIds = separated.map((r) => r.id)
      if (owned.length) await tx.jellyfinProfile.updateMany({ where: { id: { in: archive.movedProfileIds } }, data: { ownerUserId: survivorId } })
      if (separated.length) await tx.jellyfinProfile.updateMany({ where: { id: { in: archive.separatedProfileIds } }, data: { ownUserId: survivorId } })
    }

    // 2. WatchActivity has no unique constraint - straight re-point, no collisions possible.
    const donorActivityRows = await tx.watchActivity.findMany({ where: { userId: donorId } })
    archive.donorRows.watchActivity = donorActivityRows
    await tx.watchActivity.updateMany({ where: { userId: donorId }, data: { userId: survivorId } })

    // 3. Collision-prone tables - one consistent "most recent wins" tie-break.
    await migrateTable(tx, 'movieWatchHistory', survivorId, donorId, 'watchedAt', (row) => ({
      userId: survivorId, accountId: row.accountId, itemId: row.itemId,
    }), { archive })
    await migrateTable(tx, 'episodeWatchHistory', survivorId, donorId, 'watchedAt', (row) => ({
      userId: survivorId, accountId: row.accountId, videoId: row.videoId,
    }), { archive })
    await migrateTable(tx, 'watchSnapshot', survivorId, donorId, 'date', (row) => ({
      userId: survivorId, accountId: row.accountId, itemId: row.itemId, date: row.date,
    }), { archive })
    await migrateTable(tx, 'watchSession', survivorId, donorId, 'startTime', (row) => ({
      userId: survivorId, accountId: row.accountId, itemId: row.itemId,
    }), { archive, preferActive: true })
    // "Already finished" marks follow the history they sit beside.
    if (tx.watchedMark) {
      await migrateTable(tx, 'watchedMark', survivorId, donorId, 'at', (row) => ({
        userId: survivorId, accountId: row.accountId, videoId: row.videoId,
      }), { archive })
    }

    // 4. DismissedContinueWatching - union semantics, not pick-one: the fact
    // "this show is dismissed" survives either way, so on collision just
    // drop the donor's duplicate rather than picking a "winner". Survivor's
    // own row is never touched/deleted here, so nothing to archive for it.
    const dismissedRows = await tx.dismissedContinueWatching.findMany({ where: { userId: donorId } })
    archive.donorRows.dismissedContinueWatching = dismissedRows
    for (const row of dismissedRows) {
      const existing = await tx.dismissedContinueWatching.findFirst({
        where: { userId: survivorId, accountId: row.accountId, showId: row.showId },
      })
      if (existing) {
        await tx.dismissedContinueWatching.delete({ where: { id: row.id } })
      } else {
        await tx.dismissedContinueWatching.update({ where: { id: row.id }, data: { userId: survivorId } })
      }
    }

    // 5. Remove the donor from whatever group it belonged to - deliberately
    // NOT adding the survivor to that group too, see getMergePreview's
    // groupsDiffer comment.
    archive.donorGroupIds = await require('./helpers/database').dropFromAllGroups(tx, donorFull.accountId, donorId)

    // 6. The donor row itself is retired - its full state is captured in
    // `donor` below, written to the archive file right after this commits.
    await tx.user.delete({ where: { id: donorId } })
  })

  // Written after the transaction commits (not before) since the archive
  // now includes the actual collision outcomes decided during the
  // transaction itself - there's no separate dry-run pass to keep in sync.
  fs.writeFileSync(archivePath, JSON.stringify({
    mergedAt: new Date().toISOString(),
    survivorId,
    donorId,
    donor: donorFull,
    ...archive,
  }, bigintAsText, 2))

  return { ...preview, archivePath }
}

/**
 * Reverses a merge: recreates the donor User row (same id as before) and
 * every row it owned, restores any survivor row that was overwritten during
 * the merge's collision resolution, re-adds the donor to its original
 * group(s), and drops the survivor's absorbed UserProviderCredential.
 *
 * Best-effort, not a perfect time-reversal - see the module comment at the
 * top of this file for what that means in practice.
 */
async function undoMerge(prisma, survivorId, accountId, { dataDir = path.join(process.cwd(), 'data') } = {}) {
  if (!accountId || !await prisma.user.findFirst({ where: { id: survivorId, accountId }, select: { id: true } })) {
    throw new Error('No merged account found on this user to undo')
  }
  const credential = await newestMerge(prisma, survivorId)
  if (!credential) throw new Error('No merged account found on this user to undo')
  if (!credential.donorId || !credential.mergeArchivePath) {
    throw new Error('This merge predates undo support and has no archive to reverse it from')
  }

  const archiveFullPath = path.join(dataDir, 'backup', 'merges', credential.mergeArchivePath)
  if (!fs.existsSync(archiveFullPath)) {
    throw new Error('Merge archive file is missing on disk - cannot undo safely')
  }
  const archive = JSON.parse(fs.readFileSync(archiveFullPath, 'utf8'))
  const { donorId, donor, donorRows = {}, overwrittenSurvivorRows = {}, donorGroupIds = [] } = archive
  // The archive recreates a whole user row: it must be for this account.
  if (donor.accountId !== accountId) throw new Error('Merge archive belongs to another account - refusing to undo')
  if (donorId !== credential.donorId) {
    throw new Error('Archive file does not match this account\'s recorded merge - refusing to undo')
  }

  const collidingUser = await prisma.user.findUnique({ where: { id: donorId } })
  if (collidingUser) {
    throw new Error('A user with the original donor id already exists - cannot undo safely')
  }

  // The sign-ins the donor brought along from merges of its own go back with
  // it. Merges made before Dec 16 2026 didn't list them (they were left
  // behind, and put back on the survivor later): a sign-in whose own merge
  // was into the donor is the donor's.
  const giveBack = new Set(archive.movedCredentialIds || [])
  for (const c of await prisma.userProviderCredential.findMany({ where: { userId: survivorId, origin: null } })) {
    if (c.id !== credential.id && c.mergeArchivePath && readArchive(dataDir, c.mergeArchivePath)?.survivorId === donorId) giveBack.add(c.id)
  }

  await runMembershipTransaction(prisma, donor.accountId, async (tx) => {
    // 1. Recreate the donor's own User row exactly as it was.
    const { id: _donorId, ...donorFields } = donor
    await tx.user.create({ data: { id: donorId, ...donorFields } })

    // 1b. Its other sign-ins go back to it; one SlickSync had made for a
    // household server is made again, unless it has one for that app now.
    const given = giveBack.size ? await tx.userProviderCredential.findMany({ where: { id: { in: [...giveBack] }, userId: survivorId } }) : []
    if (given.length) await tx.userProviderCredential.updateMany({ where: { id: { in: given.map((c) => c.id) } }, data: { userId: donorId } })
    for (const c of archive.droppedDonorCredentials || []) {
      if (await tx.userProviderCredential.findFirst({ where: { OR: [{ id: c.id }, { userId: donorId, providerType: c.providerType }] } })) continue
      await tx.userProviderCredential.create({ data: { ...c, userId: donorId } })
    }

    // 1c. The household follows the AIOStreams/AIOMetadata sign-in back.
    // Older merges didn't list it: when the survivor is left without a
    // Jellyfin sign-in of any kind, whatever household it holds is the donor's.
    const donorHoldsJellyfin = donor.providerType === 'jellyfin' || given.some((c) => c.providerType === 'jellyfin')
    if (donorHoldsJellyfin && tx.jellyfinProfile) {
      if (archive.movedProfileIds) {
        if (archive.movedProfileIds.length) await tx.jellyfinProfile.updateMany({ where: { id: { in: archive.movedProfileIds }, ownerUserId: survivorId }, data: { ownerUserId: donorId } })
        if (archive.separatedProfileIds?.length) await tx.jellyfinProfile.updateMany({ where: { id: { in: archive.separatedProfileIds }, ownUserId: survivorId }, data: { ownUserId: donorId } })
      } else {
        const survivorRow = await tx.user.findUnique({ where: { id: survivorId }, select: { providerType: true } })
        const keepsOne = survivorRow?.providerType === 'jellyfin' ||
          await tx.userProviderCredential.findFirst({ where: { userId: survivorId, providerType: 'jellyfin', NOT: { id: credential.id } } })
        if (!keepsOne) {
          await tx.jellyfinProfile.updateMany({ where: { ownerUserId: survivorId }, data: { ownerUserId: donorId } })
          await tx.jellyfinProfile.updateMany({ where: { ownUserId: survivorId }, data: { ownUserId: donorId } })
        }
      }
    }

    // 2. Every donor-owned row from the collision-prone tables + dismissed:
    // still live under the survivor (it won its collision, or had none) ->
    // point it back; hard-deleted (it lost a collision) -> recreate it.
    const donorOwnedTables = ['movieWatchHistory', 'episodeWatchHistory', 'watchSnapshot', 'watchSession', 'dismissedContinueWatching', 'watchedMark']
    //
    // The donor's old id may already hold a row for the same title: while
    // merged, the absorbed login is read under that id and keeps its own
    // progress baselines there (activityMonitor.js). That row is the newer
    // reading of the same login, so it stays and the archived copy goes.
    // Checked first rather than caught: on Postgres a failed write inside a
    // transaction aborts the whole transaction, caught or not.
    for (const modelName of donorOwnedTables) {
      for (const row of donorRows[modelName] || []) {
        const stillLive = await tx[modelName].findUnique({ where: { id: row.id } })
        const clash = await tx[modelName].findFirst({ where: { ...NATURAL_KEY[modelName]({ ...row, userId: donorId }), NOT: { id: row.id } } })
        if (stillLive) {
          if (clash) await tx[modelName].delete({ where: { id: row.id } })
          else await tx[modelName].update({ where: { id: row.id }, data: { userId: donorId } })
        } else if (!clash) {
          const { id: rowId, ...rowFields } = row
          await tx[modelName].create({ data: fromRecord({ id: rowId, ...rowFields, userId: donorId }, archive.profileKeys) })
        }
      }
    }

    // 3. Recreate any survivor row that was deleted as the losing side of a
    // collision during the merge - it's fully gone from the live tables, so
    // this is always a create, never an update - unless the survivor has
    // since recorded the same title again, which then stays.
    for (const modelName of Object.keys(overwrittenSurvivorRows)) {
      for (const row of overwrittenSurvivorRows[modelName]) {
        const stillLive = await tx[modelName].findUnique({ where: { id: row.id } })
        if (stillLive) continue
        if (NATURAL_KEY[modelName] && await tx[modelName].findFirst({ where: NATURAL_KEY[modelName](row) })) continue
        await tx[modelName].create({ data: fromRecord(row, archive.profileKeys) })
      }
    }

    // 4. WatchActivity - no collisions ever happened here, straight point-back.
    for (const row of donorRows.watchActivity || []) {
      await tx.watchActivity.updateMany({ where: { id: row.id }, data: { userId: donorId } })
    }

    // 5. Re-add the donor to whichever group(s) it originally belonged to.
    // One group per person: back into the first of them still there.
    for (const groupId of donorGroupIds) {
      if (await require('./helpers/database').moveIntoGroup(tx, donor.accountId, donorId, groupId)) break
    }

    // 6. The survivor no longer has this provider absorbed.
    await tx.userProviderCredential.delete({ where: { id: credential.id } })
  })

  // Rows put back from a record older than profile keys get theirs now.
  await keyHistory(prisma, { userIds: [survivorId, donorId] }).catch(() => {})

  // Mark the archive consumed so it can't accidentally be replayed against
  // a second, unrelated merge that happens to reuse this same file later.
  try { fs.renameSync(archiveFullPath, `${archiveFullPath}.undone`) } catch { /* non-fatal - undo already committed */ }

  return { donorId, donorUsername: donor.username, donorProviderType: donor.providerType }
}

module.exports = {
  bigintAsText,
  runMembershipTransaction,
  getMergePreview, getUndoInfo, mergeUsers, undoMerge,
  // Shared with nuvioProfiles.js, which merges profile people the same way.
  pickSurvivorRow, migrateTable, runLongTransaction, NATURAL_KEY,
  rehomeLeftSignIns, signInsOf, configOfMerged,
}
