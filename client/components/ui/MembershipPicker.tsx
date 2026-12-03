'use client';

// The lengths popup shared by the bell's "Other length…" (add time to someone's
// end date), the bell's and Recently deleted's "Bring back" (a new end date for
// someone whose membership ended). It opens under the button that asked for it
// (AnchoredPopup); `inline` draws the same thing in place instead, for the
// bell's panel on a TV, where the remote moves between the panel's own controls.
//
// The picks are the ones Edit User Details offers (lib/membershipPicks.ts);
// Lifetime means no end date.

import { useState } from 'react';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { Button } from '@/components/ui/Button';
import { MEMBERSHIP_PICKS } from '@/lib/membershipPicks';

const DAY_MS = 86400000;

/** "January 1, 2027" for `days` after `from`; Lifetime is no end date. */
export function endsOnLabel(from: Date, days: number): string {
  if (days === 0) return 'No end date.';
  const at = new Date(from.getTime() + days * DAY_MS);
  return `Ends ${at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}.`;
}

export function MembershipPickPopup({
  anchorRef, title, from, note, confirmLabel, busy = false, inline = false, onConfirm, onClose,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  /** "Bring Priya back for" */
  title: string;
  /** What the picked length is counted from: now, or the current end date. */
  from: Date;
  /** A line after the date, e.g. what happens to their addons. */
  note?: string;
  confirmLabel: string;
  busy?: boolean;
  inline?: boolean;
  /** The picked length in days; 0 = no end date. */
  onConfirm: (days: number) => void;
  onClose: () => void;
}) {
  const [days, setDays] = useState(30);

  const body = (
    <div>
      <div className="flex flex-wrap gap-1.5 mt-3" role="group" aria-label="Lengths">
        {MEMBERSHIP_PICKS.map((p) => {
          const on = days === p.days;
          return (
            <button
              key={p.label}
              type="button"
              aria-pressed={on}
              onClick={() => setDays(p.days)}
              className={on ? 'px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors seg-on' : 'px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors seg-off-subtle'}
            >
              {p.label}
            </button>
          );
        })}
      </div>
      <p className="text-xs text-muted mt-3">{endsOnLabel(from, days)}{note ? ` ${note}` : ''}</p>
      <div className="flex justify-end gap-2 mt-3">
        {inline && <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onClose}>Cancel</Button>}
        <Button variant="primary" size="sm" className="whitespace-nowrap" isLoading={busy} onClick={() => onConfirm(days)}>{confirmLabel}</Button>
      </div>
    </div>
  );

  if (inline) {
    return (
      <div className="mt-2 rounded-xl p-3 border border-default" style={{ background: 'var(--color-surface)' }} role="group" aria-label={title}>
        <p className="text-sm font-semibold text-default">{title}</p>
        {body}
      </div>
    );
  }
  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} width={340} align="start" label={title} caret closeButton={false} title={title}>
      {body}
    </AnchoredPopup>
  );
}
