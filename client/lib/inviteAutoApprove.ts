/** The line under the "Let people in right away" row: a warning until the
 *  invitation has a use limit or an end date, then what that limit means.
 *  The server refuses the switch without one, so the window waits for it too. */
export function autoApproveNote(maxUses: number | undefined, expiresAt: string | undefined | null): { warn: boolean; text: string } {
  if (maxUses && maxUses > 0) {
    return { warn: false, text: `Up to ${maxUses} ${maxUses === 1 ? 'person' : 'people'}, then the link stops letting anyone in.` };
  }
  if (expiresAt) {
    return { warn: false, text: `Until ${new Date(expiresAt).toLocaleString()}, then the link stops letting anyone in.` };
  }
  return { warn: true, text: 'Set Max uses or an end date above first. Without one, anyone who gets the link is in.' };
}
