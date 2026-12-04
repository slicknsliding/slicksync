// The lengths offered for a membership: a new invitation's, but 1 day (they fit
// one line on a computer). Used by Edit User Details, the bell's "Other
// length…" and Recently deleted's "Bring back". 0 days means no end date.
export const MEMBERSHIP_PICKS = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '1 year', days: 365 },
  { label: 'Lifetime', days: 0 },
];
