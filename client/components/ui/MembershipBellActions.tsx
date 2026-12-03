'use client';

// The buttons on the bell's membership rows, in both bell designs:
//   "Sam's membership ends in 3 days"  ->  Add 30 days · Other length…
//   "Priya's membership ended"         ->  Bring back
// Add 30 days moves the end date through the same route Edit User Details uses;
// Other length… and Bring back open the lengths popup (MembershipPicker). Once
// it is done the row says what happened instead of offering the buttons again
// (kept for the session, so closing and reopening the bell does not offer a
// second 30 days).

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { toast } from '@/components/ui/Toast';
import { Button } from '@/components/ui/Button';
import { MembershipPickPopup, endsOnLabel } from '@/components/ui/MembershipPicker';
import { MEMBERSHIP_PICKS } from '@/lib/membershipPicks';

export type MembershipRowData = {
  membership: 'ending' | 'ended';
  userId: string;
  name?: string;
  trashId?: string;
};

/** The row's own data (a JSON string on the stored notification), when it is a membership row. */
export function parseMembership(raw: string | null | undefined): MembershipRowData | undefined {
  if (!raw) return undefined;
  try {
    const d = JSON.parse(raw);
    if ((d?.membership === 'ending' || d?.membership === 'ended') && typeof d.userId === 'string') return d as MembershipRowData;
  } catch { /* not ours */ }
  return undefined;
}

const finished = new Map<string, string>();
const DAY_MS = 86400000;

const longDate = (d: Date) => d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

export function MembershipBellActions({ rowId, data, v2, inline = false }: {
  rowId: string;
  data: MembershipRowData;
  /** Newer design's buttons (v2-btn) instead of Classic's. */
  v2: boolean;
  /** Draw the lengths in place instead of as a popup (the bell's panel on a TV). */
  inline?: boolean;
}) {
  const [done, setDone] = useState<string | null>(() => finished.get(rowId) || null);
  const [open, setOpen] = useState<'other' | 'back' | null>(null);
  const [busy, setBusy] = useState(false);
  // What the lengths count from: the person's current end date (Other length…) or now (Bring back).
  const [from, setFrom] = useState<Date>(() => new Date());
  const otherRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const name = data.name || 'them';

  // On a TV, once it is done the buttons are gone: the remote stays on this row.
  useEffect(() => {
    if (!done || !inline) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    wrapRef.current?.closest<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true });
  }, [done, inline]);

  const finish = (line: string) => {
    finished.set(rowId, line);
    setDone(line);
    setOpen(null);
  };

  // Newer design: the v2 buttons; Classic: the shared Button, sized like the Accept / Reject pair.
  const primary = 'v2-btn v2-btn-main whitespace-nowrap';
  const secondary = 'v2-btn whitespace-nowrap';

  // The person's end date as it stands now, not as it was when the row was written.
  const currentEnd = async (): Promise<Date | null | undefined> => {
    const user = await api.getUser(data.userId);
    return user.expiresAt ? new Date(user.expiresAt) : null;
  };

  const extend = async (days: number) => {
    setBusy(true);
    try {
      const end = await currentEnd();
      if (days === 0) {
        await api.updateUser(data.userId, { expiresAt: null });
        finish(`${name} no longer has an end date.`);
      } else {
        const base = end && end.getTime() > Date.now() ? end : new Date();
        const next = new Date(base.getTime() + days * DAY_MS);
        await api.updateUser(data.userId, { expiresAt: next.toISOString() });
        finish(`Added ${MEMBERSHIP_PICKS.find((p) => p.days === days)?.label || `${days} days`}. Ends ${longDate(next)}.`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (/not found/i.test(message)) finish(`${name} is no longer here.`);
      else toast.error(message || 'Could not change the end date');
    } finally {
      setBusy(false);
    }
  };

  const openOther = async () => {
    if (open === 'other') { setOpen(null); return; }
    setBusy(true);
    try {
      const end = await currentEnd();
      setFrom(end && end.getTime() > Date.now() ? end : new Date());
      setOpen('other');
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (/not found/i.test(message)) finish(`${name} is no longer here.`);
      else toast.error(message || 'Could not read their end date');
    } finally {
      setBusy(false);
    }
  };

  const bringBack = async (days: number) => {
    setBusy(true);
    try {
      await api.restoreFromTrash(data.trashId || '', { days });
      finish(`Brought back. ${endsOnLabel(new Date(), days)}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      // Brought back from Recently deleted already, or it has gone from there.
      if (/already brought back|no longer in recently deleted/i.test(message)) finish('Already brought back, or no longer in Recently deleted.');
      else toast.error(message || 'Could not bring them back');
    } finally {
      setBusy(false);
    }
  };

  const wrap = (children: React.ReactNode) => (
    // Presses here are the buttons', not the row's - but Escape goes on, so the
    // lengths popup (rendered from here) still hears it and closes.
    <div ref={wrapRef} data-row-actions="" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }} className={v2 ? 'mt-2.5' : 'mt-2'}>{children}</div>
  );

  if (done) {
    return wrap(<p className="text-xs text-muted" role="status">{done}</p>);
  }

  if (data.membership === 'ending') {
    return wrap(
      <>
        <div className={v2 ? 'flex flex-wrap gap-1.5' : 'flex items-center gap-2'}>
          {v2 ? (
            <button type="button" className={primary} disabled={busy} onClick={() => extend(30)}>Add 30 days</button>
          ) : (
            <Button variant="primary" size="sm" className="h-7 text-xs px-3 whitespace-nowrap" disabled={busy} onClick={() => extend(30)}>Add 30 days</Button>
          )}
          {v2 ? (
            <button ref={otherRef} type="button" className={secondary} disabled={busy} aria-haspopup="dialog" aria-expanded={open === 'other'} onClick={openOther}>Other length…</button>
          ) : (
            <Button ref={otherRef} variant="secondary" size="sm" className="h-7 text-xs px-3 whitespace-nowrap" disabled={busy} aria-haspopup="dialog" aria-expanded={open === 'other'} onClick={openOther}>Other length…</Button>
          )}
        </div>
        {open === 'other' && (
          <MembershipPickPopup
            anchorRef={otherRef}
            title={`Add time for ${name}`}
            from={from}
            confirmLabel="Add"
            busy={busy}
            inline={inline}
            onConfirm={extend}
            onClose={() => setOpen(null)}
          />
        )}
      </>,
    );
  }

  return wrap(
    <>
      <div className={v2 ? 'flex flex-wrap gap-1.5' : 'flex items-center gap-2'}>
        {v2 ? (
          <button ref={backRef} type="button" className={primary} disabled={busy} aria-haspopup="dialog" aria-expanded={open === 'back'} onClick={() => { setFrom(new Date()); setOpen(open === 'back' ? null : 'back'); }}>Bring back</button>
        ) : (
          <Button ref={backRef} variant="primary" size="sm" className="h-7 text-xs px-3 whitespace-nowrap" disabled={busy} aria-haspopup="dialog" aria-expanded={open === 'back'} onClick={() => { setFrom(new Date()); setOpen(open === 'back' ? null : 'back'); }}>Bring back</Button>
        )}
      </div>
      {open === 'back' && (
        <MembershipPickPopup
          anchorRef={backRef}
          title={`Bring ${name} back for`}
          from={from}
          note="Their addons go back on at the next sync."
          confirmLabel="Bring back"
          busy={busy}
          inline={inline}
          onConfirm={bringBack}
          onClose={() => setOpen(null)}
        />
      )}
    </>,
  );
}
