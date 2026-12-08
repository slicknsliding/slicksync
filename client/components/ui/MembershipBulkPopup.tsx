'use client';

// "Membership" in the Users selection bar: the same quick picks as Edit User
// Details (lib/membershipPicks.ts), counted from today, each with the date it
// gives. "Pick a date…" opens a date field for any other day. It opens under
// the button that asked for it; Lifetime means no end date (null).

import { useState } from 'react';
import { addDays, endOfDay } from 'date-fns';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { MEMBERSHIP_PICKS } from '@/lib/membershipPicks';

/** "Dec 14", or "Dec 7, 2027" when it is another year. */
function shortDate(d: Date, now: Date): string {
  return d.toLocaleDateString('en-US', d.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

export function MembershipBulkPopup({ anchorRef, onPick, onClose }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  /** The new end date; null = Lifetime (no end date). */
  onPick: (endsAt: Date | null) => void;
  onClose: () => void;
}) {
  const [now] = useState(() => new Date());
  const [picking, setPicking] = useState(false);
  const [date, setDate] = useState('');
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  // A date field gives yyyy-mm-dd: it ends at the close of that day, local time.
  const chosen = date ? endOfDay(new Date(`${date}T00:00:00`)) : null;

  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} width={260} align="end" label="Membership" caret closeButton={false} remote>
      <div role="menu" aria-label="Membership">
        <p className="text-xs text-muted px-1 pb-1">Ends after… counted from today</p>
        {MEMBERSHIP_PICKS.map((p) => (
          <button key={p.label} type="button" role="menuitem" className="pop-row" onClick={() => onPick(p.days === 0 ? null : addDays(new Date(), p.days))}>
            <span className="text-default">{p.label}</span>
            <span className="ml-auto text-xs text-muted">{p.days === 0 ? 'never ends' : shortDate(addDays(now, p.days), now)}</span>
          </button>
        ))}
        <div className="my-1 h-px bg-default/50" />
        {picking ? (
          <div className="px-1 pt-1">
            <input
              type="date"
              value={date}
              min={today}
              onChange={(e) => setDate(e.target.value)}
              aria-label="Membership ends on"
              className="input-base w-full"
              data-tv-initial=""
            />
            <button
              type="button"
              disabled={!chosen || Number.isNaN(chosen.getTime())}
              onClick={() => { if (chosen) onPick(chosen); }}
              className="mt-2 w-full h-9 rounded-lg text-sm font-semibold seg-on disabled:opacity-50"
            >
              {chosen && !Number.isNaN(chosen.getTime()) ? `Apply ${shortDate(chosen, now)}` : 'Apply'}
            </button>
          </div>
        ) : (
          <button type="button" role="menuitem" className="pop-row" onClick={() => setPicking(true)}>
            <span className="text-default">Pick a date…</span>
          </button>
        )}
      </div>
    </AnchoredPopup>
  );
}
