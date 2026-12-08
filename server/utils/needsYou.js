// What the Dashboard's "Needs you" tiles read, in one small answer instead of
// the full Users, Invitations and Vault lists:
//   people   every person's id and app (the Now Playing banners need the app)
//   failing  the people whose sign-in stopped, with what their tile shows
//   requests the join requests still waiting for an answer
//   vault    the active Vault entries, with only the fields the client's
//            judgeEntry (client/lib/vaultStatus.ts) reads. The rules for what
//            "needs a look" stay in that one place - the Vault page uses the
//            same function - so the two can never disagree.
// Everything is read for one account; nothing here is secret.

async function needsYou(prisma, accountId, userWhere) {
  const [users, requests, entries] = await Promise.all([
    prisma.user.findMany({
      where: userWhere,
      select: {
        id: true, username: true, email: true, providerType: true, colorIndex: true,
        avatarUrl: true, useGravatar: true, providerConnectionError: true,
      },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    }),
    prisma.inviteRequest.findMany({
      where: { accountId, status: 'pending' },
      select: { id: true, invitationId: true, username: true, email: true, status: true, createdAt: true, invitation: { select: { groupName: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.vaultEntry.findMany({
      where: { accountId, isActive: true },
      select: {
        id: true, name: true, category: true, costCycle: true, expiresAt: true, autoRenew: true,
        snoozedUntil: true, notifyDaysBefore: true, lastCheckStatus: true, lastCheckMessage: true,
        isActive: true, testType: true,
      },
      orderBy: [{ position: 'asc' }, { updatedAt: 'desc' }],
    }),
  ])

  return {
    people: users.map((u) => ({ id: u.id, providerType: u.providerType || 'stremio' })),
    failing: users.filter((u) => u.providerConnectionError).map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email,
      providerType: u.providerType || 'stremio',
      providerConnectionError: u.providerConnectionError,
      colorIndex: u.colorIndex,
      avatarUrl: u.avatarUrl,
      useGravatar: u.useGravatar === true,
    })),
    requests: requests.map(({ invitation, ...r }) => ({ ...r, groupName: invitation?.groupName || null })),
    vault: entries.map((e) => ({
      ...e,
      // Same reading of an AI entry's check type as GET /api/vault.
      testType: (e.category === 'ai' && e.testType === 'manual') ? 'openai_compatible' : e.testType,
    })),
  }
}

module.exports = { needsYou }
