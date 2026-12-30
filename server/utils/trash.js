// Deleting something puts it in the Trash first, so a mistake costs one
// click instead of being permanent.
//
// WHY AN ARCHIVE, NOT A `deletedAt` COLUMN
// Soft-delete columns are the obvious approach and the wrong one here.
// There are ~358 existing read queries against users/addons/catalogs/groups;
// every one would need a "not deleted" filter, and a single missed filter
// silently resurrects deleted records - a failure mode that is quiet,
// data-shaped, and easy to ship. Soft-deleted rows also keep occupying their
// unique names (username, [name, accountId]), so re-creating something with
// the same name would fail with a constraint error for no visible reason.
//
// Archiving sidesteps both: the original row is genuinely deleted, so no
// existing query can be wrong and names free up immediately. Restore replays
// the archived payload. This mirrors what the account-merge undo already
// does (utils/userMerge.js archives full rows before merging, and replays
// them to reverse it).
//
// SCOPE - grown from catalogs+addons to the full destructive set: users,
// groups, group memberships, vault entries, graveyard wipes and history
// imports. The original exclusion of users assumed deleting one cascaded
// into its history; in reality the delete route removes only the User row
// and group memberships - watch history has no FK and is keyed by userId
// string, so restoring the row under its ORIGINAL id reattaches everything.
// That makes a faithful user restore cheap, provided the id is preserved
// (a restore that can't reuse the id refuses instead of half-restoring).

const { forRecord, fromRecord, keyHistory } = require('./profileKeys')

const RETENTION_DAYS = 30

/** Everything needed to rebuild an addon, including its group assignments. */
async function buildAddonPayload(prisma, accountId, addonId) {
  const addon = await prisma.addon.findFirst({ where: { id: addonId, accountId } })
  if (!addon) return null
  const groupAddons = await prisma.groupAddon.findMany({
    where: { addonId },
    select: { groupId: true, isEnabled: true },
  }).catch(() => [])
  return { addon, groupAddons }
}

async function buildCatalogPayload(prisma, accountId, listId) {
  // Self-contained: items live inline on the row (itemsJson), so the row
  // alone is a complete restore.
  const list = await prisma.customList.findFirst({ where: { id: listId, accountId } })
  return list ? { list } : null
}

/**
 * Archives then deletes. Returns the TrashItem so a caller can offer an
 * immediate "Undo" without a second lookup.
 *
 * The archive is written BEFORE the delete: if archiving fails the delete
 * does not happen, which is the safe way round.
 */
async function archiveAndDelete(prisma, accountId, kind, id) {
  const accountIdValue = accountId || 'default'

  if (kind === 'catalog') {
    const payload = await buildCatalogPayload(prisma, accountIdValue, id)
    if (!payload) throw new Error('Catalog not found')
    const trash = await prisma.trashItem.create({
      data: {
        accountId: accountIdValue,
        kind: 'catalog',
        label: payload.list.name || 'Untitled catalog',
        payload: JSON.stringify(payload),
      },
    })
    await prisma.customList.delete({ where: { id } })
    return trash
  }

  if (kind === 'addon') {
    const payload = await buildAddonPayload(prisma, accountIdValue, id)
    if (!payload) throw new Error('Addon not found')
    const trash = await prisma.trashItem.create({
      data: {
        accountId: accountIdValue,
        kind: 'addon',
        label: payload.addon.name || 'Untitled addon',
        payload: JSON.stringify(payload),
      },
    })
    await prisma.addon.delete({ where: { id } })
    return trash
  }

  throw new Error(`Unsupported trash kind: ${kind}`)
}

/**
 * Archives WITHOUT deleting, for callers that own their own delete path -
 * the addon route deletes through a transaction that also tears down
 * relations, and replacing that with a plain delete here would leave those
 * behind. Those callers archive first, then run their existing delete.
 */
async function archive(prisma, accountId, kind, id) {
  const accountIdValue = accountId || 'default'
  const payload = kind === 'addon'
    ? await buildAddonPayload(prisma, accountIdValue, id)
    : kind === 'catalog'
      ? await buildCatalogPayload(prisma, accountIdValue, id)
      : null
  if (!payload) throw new Error(`Nothing to archive for ${kind} ${id}`)

  const label = kind === 'addon'
    ? (payload.addon.name || 'Untitled addon')
    : (payload.list.name || 'Untitled catalog')

  return prisma.trashItem.create({
    data: { accountId: accountIdValue, kind, label, payload: JSON.stringify(payload) },
  })
}

async function listTrash(prisma, accountId) {
  const items = await prisma.trashItem.findMany({
    where: { accountId: accountId || 'default' },
    orderBy: { deletedAt: 'desc' },
    select: { id: true, kind: true, label: true, deletedAt: true },
  })
  // A person whose end date has passed (their membership ended, or they were
  // deleted after it did) comes back only with a new end date.
  const ended = new Map()
  const people = items.filter((i) => i.kind === 'user')
  if (people.length > 0) {
    const rows = await prisma.trashItem.findMany({ where: { id: { in: people.map((i) => i.id) } }, select: { id: true, payload: true } }).catch(() => [])
    for (const r of rows) {
      let at = null
      try { at = JSON.parse(r.payload)?.user?.expiresAt || null } catch {}
      if (at && new Date(at).getTime() <= Date.now()) ended.set(r.id, new Date(at).toISOString())
    }
  }
  return items.map((i) => ({
    ...i,
    // Surfaced so the UI can say how long is left rather than making people
    // work out the retention window themselves.
    expiresInDays: Math.max(0, RETENTION_DAYS - Math.floor((Date.now() - new Date(i.deletedAt).getTime()) / 86400000)),
    ...(ended.has(i.id) ? { membershipEnded: true, endedOn: ended.get(i.id) } : {}),
  }))
}

const DAY_MS = 86400000
const MAX_RESTORE_DAYS = 3650

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

/**
 * The end date a restore was asked to give: { days } (0 = no end date) or
 * { expiresAt } (null = no end date). undefined = nothing was asked.
 */
function chosenEnd(options) {
  if (!options || typeof options !== 'object') return undefined
  if (options.days !== undefined && options.days !== null) {
    const days = Number(options.days)
    if (!Number.isFinite(days) || days < 0 || days > MAX_RESTORE_DAYS) throw httpError(400, 'Pick a length between 1 day and 10 years, or none for no end date')
    return days === 0 ? null : new Date(Date.now() + Math.round(days) * DAY_MS)
  }
  if ('expiresAt' in options) {
    if (!options.expiresAt) return null
    const at = new Date(options.expiresAt)
    if (Number.isNaN(at.getTime())) throw httpError(400, 'That end date is not a date')
    if (at.getTime() <= Date.now()) throw httpError(400, 'The new end date has to be in the future')
    return at
  }
  return undefined
}

/**
 * Rebuilds the archived record. Keeps the ORIGINAL id where it is still
 * free, so anything else referencing it (a group assignment, a share code
 * someone already holds) keeps working after a restore.
 */
async function restoreTrashItem(prisma, accountId, trashId, options = {}) {
  const accountIdValue = accountId || 'default'
  const item = await prisma.trashItem.findFirst({ where: { id: trashId, accountId: accountIdValue } })
  if (!item) throw httpError(404, 'Already brought back, or no longer in Recently deleted')

  const payload = JSON.parse(item.payload)

  if (item.kind === 'catalog') {
    const { list } = payload
    const existing = await prisma.customList.findUnique({ where: { id: list.id } }).catch(() => null)
    // Something already took the id back - restore under a fresh one rather
    // than failing or overwriting whatever is there now.
    const data = existing ? { ...list, id: undefined } : list
    await prisma.customList.create({ data })
    await prisma.trashItem.delete({ where: { id: trashId } })
    return { kind: 'catalog', label: item.label }
  }

  if (item.kind === 'addon') {
    const { addon, groupAddons } = payload
    const existing = await prisma.addon.findUnique({ where: { id: addon.id } }).catch(() => null)
    const created = await prisma.addon.create({ data: existing ? { ...addon, id: undefined } : addon })
    // Re-attach group assignments, skipping any whose group has since been
    // deleted - best-effort, because a missing group must not block getting
    // the addon itself back.
    for (const ga of (groupAddons || [])) {
      await prisma.groupAddon.create({
        data: { groupId: ga.groupId, addonId: created.id, isEnabled: ga.isEnabled },
      }).catch(() => {})
    }
    await prisma.trashItem.delete({ where: { id: trashId } })
    return { kind: 'addon', label: item.label }
  }

  const extended = await restoreExtendedKind(prisma, accountIdValue, item, payload, options)
  if (extended) {
    await prisma.trashItem.delete({ where: { id: trashId } })
    return extended
  }

  throw new Error(`Unsupported trash kind: ${item.kind}`)
}

// A person's Trash entry going for good takes the history they left with it,
// and a Vault entry's takes its key History (kept while it could still be
// restored, since a restore brings the entry back under the same id).
async function purgePeopleIn(prisma, items) {
  const { purgePersonLeftovers } = require('./accountDeletion')
  for (const item of items) {
    if (item.kind === 'vault') {
      let entryId = null
      try { entryId = JSON.parse(item.payload)?.entry?.id || null } catch {}
      const back = entryId ? await prisma.vaultEntry.findUnique({ where: { id: entryId }, select: { id: true } }).catch(() => null) : null
      if (entryId && !back && prisma.vaultAccessLog) {
        await prisma.vaultAccessLog.deleteMany({ where: { entryId } }).catch((e) => console.error('[Trash] Could not clear the History of a deleted key:', e?.message))
      }
      continue
    }
    if (item.kind !== 'user') continue
    let userId = null
    try { userId = JSON.parse(item.payload)?.user?.id || null } catch {}
    await purgePersonLeftovers(prisma, userId).catch((e) => console.error('[Trash] Could not clear a deleted person\'s history:', e?.message))
    // Their home-page notes and the "access ends" warning marker go with them.
    if (userId) {
      try {
        const { readSync } = require('./screenTime')
        const accountId = item.accountId || 'default'
        const gone = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }).catch(() => null)
        if (!gone) {
          await require('./personMessages').forgetPersonMessages(prisma, accountId, userId)
          const { cfg } = await readSync(prisma, accountId)
          if (cfg.traxFollowCatalogs?.[userId]) await require('./traxCatalogFollow').setFollowing(prisma, accountId, userId, false)
          if (cfg.traxHideWatched?.[userId]) await require('./traxHideWatched').setOn(prisma, accountId, userId, false)
          if (cfg.expiryWarned && userId in cfg.expiryWarned) {
            await require('./accountSyncKey').updateAccountSyncKey(prisma, accountId, 'expiryWarned', (cur) => {
              const { [userId]: _gone, ...rest } = cur || {}
              return rest
            })
          }
        }
      } catch { /* leftovers that stay are harmless */ }
    }
  }
}

async function purgeTrashItem(prisma, accountId, trashId) {
  const where = { id: trashId, accountId: accountId || 'default' }
  const items = await prisma.trashItem.findMany({ where, select: { kind: true, payload: true, accountId: true } }).catch(() => [])
  await prisma.trashItem.deleteMany({ where })
  await purgePeopleIn(prisma, items)
}

/** Drops anything past the retention window. Safe to call repeatedly. */
async function purgeExpiredTrash(prisma) {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000)
  try {
    const where = { deletedAt: { lt: cutoff } }
    const people = await prisma.trashItem.findMany({ where: { ...where, kind: { in: ['user', 'vault'] } }, select: { kind: true, payload: true, accountId: true } }).catch(() => [])
    const res = await prisma.trashItem.deleteMany({ where })
    if (res.count > 0) console.log(`[Trash] Purged ${res.count} expired item(s)`)
    await purgePeopleIn(prisma, people)
  } catch (e) {
    console.error('[Trash] Purge failed:', e?.message)
  }
}

// ---------------------------------------------------------------------------
// The destructive dozen - archive builders for everything beyond addon/catalog.
// Each is called by its owning route BEFORE the destructive write, mirroring
// archive(): if archiving fails, the delete does not happen.

/**
 * User deletion. The route removes only the User row and its group
 * memberships (history has no FK - it reattaches by userId when the row
 * comes back under the same id), so the payload is small: the row, the
 * merged-provider credential rows, and which groups held the user.
 */
/** Where an id stands in a group's stored member list; -1 when it isn't there. */
function spotIn(userIdsJson, userId) {
  try { return JSON.parse(userIdsJson || '[]').indexOf(userId) } catch { return -1 }
}

/** Moves a member of a group to the place they held before (call inside the membership lock). */
async function putBackAt(prisma, groupId, userId, spot) {
  if (!Number.isInteger(spot) || spot < 0) return
  const group = await prisma.group.findUnique({ where: { id: groupId }, select: { userIds: true } }).catch(() => null)
  if (!group) return
  let ids = []
  try { ids = JSON.parse(group.userIds || '[]') } catch { return }
  if (!Array.isArray(ids) || !ids.includes(userId)) return
  const rest = ids.filter((i) => i !== userId)
  rest.splice(Math.min(spot, rest.length), 0, userId)
  if (JSON.stringify(rest) === JSON.stringify(ids)) return
  await prisma.group.update({ where: { id: groupId }, data: { userIds: JSON.stringify(rest) } })
}

async function archiveUserDelete(prisma, accountId, userId) {
  const accountIdValue = accountId || 'default'
  const user = await prisma.user.findFirst({ where: { id: userId, accountId: accountIdValue } })
  if (!user) throw new Error('User not found')
  const credentials = await prisma.userProviderCredential.findMany({ where: { userId } }).catch(() => [])
  const groups = await prisma.group.findMany({
    where: { accountId: accountIdValue, userIds: { contains: userId } },
    select: { id: true, userIds: true },
  }).catch(() => [])
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'user',
      label: user.username || user.email || 'Unnamed user',
      // groupSpots: where they stood in each group, so a restore puts them
      // back in the same place rather than at the end.
      payload: JSON.stringify({ user, credentials, groupIds: groups.map((g) => g.id), groupSpots: Object.fromEntries(groups.map((g) => [g.id, spotIn(g.userIds, userId)])) }),
    },
  })
}

async function archiveGroupDelete(prisma, accountId, groupId) {
  const accountIdValue = accountId || 'default'
  const group = await prisma.group.findFirst({ where: { id: groupId, accountId: accountIdValue } })
  if (!group) throw new Error('Group not found')
  const groupAddons = await prisma.groupAddon.findMany({
    where: { groupId },
    select: { addonId: true, isEnabled: true },
  }).catch(() => [])
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'group',
      label: group.name || 'Untitled group',
      payload: JSON.stringify({ group, groupAddons }),
    },
  })
}

/** Removing one user from one group - the smallest undoable act. */
async function archiveMembershipRemoval(prisma, accountId, groupId, userId) {
  const accountIdValue = accountId || 'default'
  const [group, user] = await Promise.all([
    prisma.group.findFirst({ where: { id: groupId, accountId: accountIdValue }, select: { id: true, name: true } }),
    prisma.user.findFirst({ where: { id: userId, accountId: accountIdValue }, select: { id: true, username: true } }),
  ])
  if (!group) throw new Error('Group not found')
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'membership',
      label: `${user?.username || userId} removed from ${group.name}`,
      payload: JSON.stringify({ groupId, userId }),
    },
  })
}

async function archiveVaultDelete(prisma, accountId, entryId) {
  const accountIdValue = accountId || 'default'
  const entry = await prisma.vaultEntry.findFirst({ where: { id: entryId, accountId: accountIdValue } })
  if (!entry) throw new Error('Vault entry not found')
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'vault',
      label: entry.name || 'Untitled entry',
      // Secrets stay encrypted exactly as stored - the archive never holds
      // plaintext, and restore writes the ciphertext back untouched.
      payload: JSON.stringify({ entry }),
    },
  })
}

/** Graveyard wipe - the episode rows and burial about to be erased. */
async function archiveGraveyardWipe(prisma, accountId, userId, showId) {
  const accountIdValue = accountId || 'default'
  const [episodes, movies, dismissals, user] = await Promise.all([
    prisma.episodeWatchHistory.findMany({ where: { accountId: accountIdValue, userId, showId } }),
    prisma.movieWatchHistory.findMany({ where: { accountId: accountIdValue, userId, itemId: showId } }).catch(() => []),
    prisma.dismissedContinueWatching.findMany({ where: { accountId: accountIdValue, userId, showId } }).catch(() => []),
    prisma.user.findFirst({ where: { id: userId }, select: { username: true } }).catch(() => null),
  ])
  const showName = episodes[0]?.showName || movies[0]?.itemName || showId
  // The record keeps rows without their profile key, and the keys beside
  // them (utils/profileKeys.js).
  const keys = {}
  const kept = { userId, showId, episodes: forRecord(episodes, keys), movies: forRecord(movies, keys), dismissals }
  if (Object.keys(keys).length) kept.profileKeys = keys
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'wipe',
      label: `${showName} wiped for ${user?.username || userId}`,
      payload: JSON.stringify(kept),
    },
  })
}

/**
 * Watch-history import - the inverse entry. Unlike every other kind this
 * records what was CREATED, and "restoring" it deletes exactly those rows.
 * The import route computes createdItemIds/createdRatingIds by diffing
 * against what existed before the run, so an undo never touches rows that
 * predate the import (the import itself never overwrites them either).
 */
async function archiveHistoryImport(prisma, accountId, userId, { createdItemIds, createdRatingIds, source }) {
  const accountIdValue = accountId || 'default'
  if (!Array.isArray(createdItemIds) || createdItemIds.length === 0) return null
  const user = await prisma.user.findFirst({ where: { id: userId }, select: { username: true } }).catch(() => null)
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'import',
      label: `${createdItemIds.length} title${createdItemIds.length === 1 ? '' : 's'} imported for ${user?.username || userId}${source ? ` (${source})` : ''}`,
      payload: JSON.stringify({ userId, createdItemIds, createdRatingIds: createdRatingIds || [] }),
    },
  })
}

/**
 * Invitation delete - the row and the requests hanging off it (the delete
 * cascades to them). Held exactly as stored, tokens included, which are
 * already encrypted at rest.
 */
async function archiveInvitationDelete(prisma, accountId, invitationId) {
  const accountIdValue = accountId || 'default'
  const invitation = await prisma.invitation.findFirst({ where: { id: invitationId, accountId: accountIdValue }, include: { requests: true } })
  if (!invitation) throw new Error('Invitation not found')
  const { requests, ...row } = invitation
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'invitation',
      label: row.name || row.inviteCode || 'Invitation',
      payload: JSON.stringify({ invitation: row, requests: requests || [] }),
    },
  })
}

/**
 * The bell's Clear. Rows a person could still miss are held: the one-off
 * stored rows Clear deletes (whole), the ones it only hides (id + read state),
 * and the bell's state as it stood. Restore puts all of it back.
 */
async function archiveBellClear(prisma, accountId) {
  const accountIdValue = accountId || 'default'
  const rows = await prisma.notification.findMany({ where: { accountId: accountIdValue } }).catch(() => [])
  const deleted = rows.filter((r) => !r.dedupeKey)
  const hidden = rows.filter((r) => r.dedupeKey && !r.dismissedAt).map((r) => ({ id: r.id, read: r.read, readAt: r.readAt }))
  const before = await prisma.bellState.findUnique({ where: { accountId: accountIdValue } }).catch(() => null)
  return prisma.trashItem.create({
    data: {
      accountId: accountIdValue,
      kind: 'bell',
      label: 'Cleared notifications',
      payload: JSON.stringify({ deleted, hidden, before: before ? { clearedBefore: before.clearedBefore, dismissed: before.dismissed, readIds: before.readIds } : null }),
    },
  })
}

/** Restore cases for the extended kinds - called from restoreTrashItem. */
async function restoreExtendedKind(prisma, accountIdValue, item, payload, options = {}) {
  if (item.kind === 'user') {
    const { credentials, groupIds, groupSpots } = payload
    let user = payload.user
    // Someone whose end date has passed would be removed again at midnight:
    // they come back only with a new end date (or none).
    const ended = !!user.expiresAt && new Date(user.expiresAt).getTime() <= Date.now()
    const end = chosenEnd(options)
    if (ended && end === undefined) throw httpError(400, 'Their membership has ended. Pick a new end date to bring them back.')
    if (end !== undefined) user = { ...user, expiresAt: end }
    const idTaken = await prisma.user.findUnique({ where: { id: user.id } }).catch(() => null)
    if (idTaken) {
      // The id is what reattaches watch history, sessions and reactions - a
      // restore under a fresh id would look complete while silently orphaning
      // all of it. Refuse instead.
      throw new Error('A user with this internal id already exists - cannot restore without detaching their history')
    }
    try {
      await prisma.user.create({ data: user })
    } catch (e) {
      if (e?.code === 'P2002') {
        // Name/email taken by a newer user - restore under a marked name.
        await prisma.user.create({ data: { ...user, username: `${user.username} (restored)`, email: user.email ? `restored-${user.email}` : user.email } })
      } else throw e
    }
    for (const cred of (credentials || [])) {
      await prisma.userProviderCredential.create({ data: cred }).catch(() => {})
    }
    // Back into their group - one group per person, so the first still there.
    const members = require('./helpers/database')
    await members.withMembershipLock(accountIdValue, async () => {
      for (const gid of (groupIds || [])) {
        try {
          if (await members.moveIntoGroup(prisma, accountIdValue, user.id, gid)) {
            await putBackAt(prisma, gid, user.id, groupSpots?.[gid]).catch(() => {})
            break
          }
        } catch { /* a vanished group must not block the user coming back */ }
      }
    })
    if (ended || end !== undefined) {
      // A fresh end date is warned about afresh.
      try {
        const { readSync } = require('./screenTime')
        const { cfg } = await readSync(prisma, accountIdValue)
        if (cfg.expiryWarned && user.id in cfg.expiryWarned) {
          await require('./accountSyncKey').updateAccountSyncKey(prisma, accountIdValue, 'expiryWarned', (cur) => {
            const { [user.id]: _gone, ...rest } = cur || {}
            return rest
          })
        }
      } catch { /* optional */ }
    }
    return { kind: 'user', label: item.label, expiresAt: end === undefined ? (user.expiresAt || null) : end }
  }

  if (item.kind === 'userstate') {
    // A per-user restore's undo: put the archived row state back IN PLACE
    // (the row exists - this kind is only written while it does) and set
    // group membership to exactly what it was.
    const { user, groupIds } = payload
    const existingRow = await prisma.user.findUnique({ where: { id: user.id } }).catch(() => null)
    if (!existingRow) throw new Error('That user no longer exists - restore them from their own Trash entry instead')
    const { id, accountId: _a, ...fields } = user
    await prisma.user.update({ where: { id: user.id }, data: fields })
    const wanted = new Set(groupIds || [])
    await require('./helpers/database').withMembershipLock(accountIdValue, async () => {
    const groups = await prisma.group.findMany({ where: { accountId: accountIdValue } })
    for (const g of groups) {
      let ids = []
      try { ids = JSON.parse(g.userIds || '[]') } catch {}
      const isMember = ids.includes(user.id)
      const shouldBe = wanted.has(g.id)
      if (shouldBe && !isMember) {
        await prisma.group.update({ where: { id: g.id }, data: { userIds: JSON.stringify([...ids, user.id]) } }).catch(() => {})
      } else if (!shouldBe && isMember) {
        await prisma.group.update({ where: { id: g.id }, data: { userIds: JSON.stringify(ids.filter((i) => i !== user.id)) } }).catch(() => {})
      }
    }
    })
    return { kind: 'userstate', label: item.label }
  }

  if (item.kind === 'group') {
    const { group, groupAddons } = payload
    const existing = await prisma.group.findUnique({ where: { id: group.id } }).catch(() => null)
    const created = await prisma.group.create({ data: existing ? { ...group, id: undefined } : group })
    for (const ga of (groupAddons || [])) {
      await prisma.groupAddon.create({
        data: { groupId: created.id, addonId: ga.addonId, isEnabled: ga.isEnabled },
      }).catch(() => {}) // an addon deleted since must not block the group
    }
    return { kind: 'group', label: item.label }
  }

  if (item.kind === 'membership') {
    const { groupId, userId } = payload
    const [group, user] = await Promise.all([
      prisma.group.findFirst({ where: { id: groupId, accountId: accountIdValue }, select: { userIds: true } }),
      prisma.user.findFirst({ where: { id: userId, accountId: accountIdValue }, select: { id: true } }),
    ])
    if (!group) throw new Error('That group no longer exists')
    if (!user) throw new Error('That user no longer exists')
    // Back into the group, and out of any they joined since: one group each.
    const members = require('./helpers/database')
    await members.withMembershipLock(accountIdValue, () => members.moveIntoGroup(prisma, accountIdValue, userId, groupId))
    return { kind: 'membership', label: item.label }
  }

  if (item.kind === 'vault') {
    const { entry } = payload
    const idTaken = await prisma.vaultEntry.findUnique({ where: { id: entry.id } }).catch(() => null)
    const data = idTaken ? { ...entry, id: undefined } : { ...entry }
    // The backup link is a real relation - if the partner entry was deleted
    // in the meantime, restoring the pointer would fail the whole create.
    if (data.backupEntryId) {
      const partner = await prisma.vaultEntry.findUnique({ where: { id: data.backupEntryId } }).catch(() => null)
      if (!partner) data.backupEntryId = null
    }
    require('./vaultFields').sanitizeRestoredEntry(data)
    await prisma.vaultEntry.create({ data })
    return { kind: 'vault', label: item.label }
  }

  if (item.kind === 'invitation') {
    const { invitation, requests } = payload
    const idTaken = await prisma.invitation.findUnique({ where: { id: invitation.id } }).catch(() => null)
    // The id is what a shared link and the invitation's server choice hang
    // on - refuse rather than hand back a look-alike.
    if (idTaken) throw new Error('An invitation with this id already exists - cannot restore it')
    const codeTaken = await prisma.invitation.findUnique({ where: { inviteCode: invitation.inviteCode } }).catch(() => null)
    if (codeTaken) throw new Error('Another invitation now uses this invite code - cannot restore it')
    await prisma.invitation.create({ data: { ...invitation, accountId: invitation.accountId || item.accountId } })
    let back = 0
    for (const r of (requests || [])) {
      try { await prisma.inviteRequest.create({ data: r }); back++ } catch { /* one that cannot come back must not block the rest */ }
    }
    return { kind: 'invitation', label: item.label, restoredRequests: back }
  }

  if (item.kind === 'bell') {
    const { deleted, hidden, before } = payload
    let back = 0
    for (const r of (deleted || [])) {
      const taken = await prisma.notification.findUnique({ where: { id: r.id } }).catch(() => null)
      if (taken) continue
      try { await prisma.notification.create({ data: { ...r, accountId: item.accountId } }); back++ } catch { /* skip a row that cannot return */ }
    }
    for (const h of (hidden || [])) {
      await prisma.notification.updateMany({ where: { id: h.id, accountId: item.accountId }, data: { dismissedAt: null, read: !!h.read, readAt: h.readAt ? new Date(h.readAt) : null } }).catch(() => {})
    }
    const data = before
      ? { clearedBefore: before.clearedBefore ? new Date(before.clearedBefore) : null, dismissed: before.dismissed || '[]', readIds: before.readIds || '[]' }
      : { clearedBefore: null, dismissed: '[]', readIds: '[]' }
    await prisma.bellState.upsert({ where: { accountId: item.accountId }, create: { accountId: item.accountId, ...data }, update: data }).catch(() => {})
    try { require('./liveEvents').emitLive(item.accountId, 'notification') } catch { /* live nudge is optional */ }
    return { kind: 'bell', label: item.label, restored: back }
  }

  if (item.kind === 'wipe') {
    const { episodes, movies, dismissals } = payload
    let restored = 0
    for (const ep of (episodes || [])) {
      try { await prisma.episodeWatchHistory.create({ data: fromRecord(ep, payload.profileKeys) }); restored++ } catch { /* re-watched since - keep the newer row */ }
    }
    for (const m of (movies || [])) {
      try { await prisma.movieWatchHistory.create({ data: fromRecord(m, payload.profileKeys) }); restored++ } catch { /* re-watched since */ }
    }
    // Rows from a record older than profile keys get theirs now.
    if (payload.userId) await keyHistory(prisma, { userIds: [payload.userId] }).catch(() => {})
    // The wipe left a tombstone dismissal behind (see wipeBuriedShow) -
    // undoing turns it back into an ordinary burial: the title returns to
    // the graveyard, not to Continue Watching.
    for (const d of (dismissals || [])) {
      const { wipedAt: _w, ...row } = d
      await prisma.dismissedContinueWatching.upsert({
        where: { accountId_userId_showId: { accountId: row.accountId, userId: row.userId, showId: row.showId } },
        create: row,
        update: { wipedAt: null },
      }).catch(() => {})
    }
    if ((dismissals || []).length === 0) {
      // Pre-tombstone wipes archived no dismissal (it had been deleted) -
      // re-bury explicitly so the undo still lands in the graveyard.
      await prisma.dismissedContinueWatching.upsert({
        where: { accountId_userId_showId: { accountId: accountIdValue, userId: payload.userId, showId: payload.showId } },
        create: { accountId: accountIdValue, userId: payload.userId, showId: payload.showId },
        update: { wipedAt: null },
      }).catch(() => {})
    }
    return { kind: 'wipe', label: item.label, restoredEpisodes: restored }
  }

  // "Remove from Activity" (utils/removeViewing.js).
  if (item.kind === 'viewing') {
    const { restored, inApps } = await require('./removeViewing').restoreViewing(prisma, payload, accountIdValue)
    try { require('./metricsCache').clearMetricsForAccount(accountIdValue) } catch { /* optional */ }
    try { require('./continueWatching').invalidateContinueWatching(accountIdValue) } catch { /* optional */ }
    return { kind: 'viewing', label: item.label, restored, inApps }
  }

  if (item.kind === 'import') {
    const { userId, createdItemIds, createdRatingIds } = payload
    const del = await prisma.movieWatchHistory.deleteMany({
      where: { accountId: accountIdValue, userId, itemId: { in: createdItemIds || [] } },
    })
    if (Array.isArray(createdRatingIds) && createdRatingIds.length > 0) {
      await prisma.titleRating.deleteMany({
        where: { accountId: accountIdValue, season: 0, itemId: { in: createdRatingIds } },
      }).catch(() => {})
    }
    return { kind: 'import', label: item.label, deletedRows: del.count }
  }

  return null
}

module.exports = {
  _test: { spotIn, putBackAt },
  archive,
  archiveAndDelete,
  archiveUserDelete,
  archiveGroupDelete,
  archiveMembershipRemoval,
  archiveVaultDelete,
  archiveInvitationDelete,
  archiveBellClear,
  archiveGraveyardWipe,
  archiveHistoryImport,
  listTrash,
  restoreTrashItem,
  purgeTrashItem,
  purgeExpiredTrash,
  RETENTION_DAYS,
}
