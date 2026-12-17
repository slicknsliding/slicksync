'use client';

// The one button a bell row can carry to fix what it is about, in both bell
// designs: Sync again (addons changed outside SlickSync), Check again (a key
// that stopped working), Retry (a failed backup). See server/utils/bellFixes.js.
//
// Pressed: a working state, then a short done line; a moment later the bell
// refetches and the row is gone, because the problem is. If the fix does not
// work the row stays, says so, and offers the button again.

import { useEffect, useRef, useState } from 'react';
import { CheckIcon } from '@heroicons/react/20/solid';
import { api, type BellFix } from '@/lib/api';
import { Button } from '@/components/ui/Button';

const WORKING: Record<BellFix['kind'], string> = { sync: 'Syncing…', key: 'Checking…', backup: 'Backing up…' };
const DONE_SHOWN_MS = 2500;

export function BellFixAction({ rowId, storedId, fix, v2 }: {
  /** The bell's own row id. */
  rowId: string;
  /** The stored notification's id on the server. */
  storedId: string;
  fix: BellFix;
  /** Newer design's buttons (v2-btn) instead of Classic's. */
  v2: boolean;
}) {
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'failed'>('idle');
  const [line, setLine] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const run = async () => {
    setState('working');
    try {
      const result = await api.runNotificationFix(storedId);
      setLine(result.line);
      if (result.ok) {
        setState('done');
        // The row is gone on the server; show the line, then let the bell refetch.
        timer.current = setTimeout(() => window.dispatchEvent(new Event('slicksync:live-notification')), DONE_SHOWN_MS);
      } else {
        setState('failed');
      }
    } catch (e) {
      setLine(e instanceof Error && e.message ? e.message : 'That did not work. Try again in a moment.');
      setState('failed');
    }
  };

  const wrap = (children: React.ReactNode) => (
    // Presses here are the button's, not the row's (the row opens a page).
    <div data-row-actions="" data-fix-row={rowId} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation(); }} className={v2 ? 'mt-2.5' : 'mt-2'}>{children}</div>
  );

  if (state === 'done') {
    return wrap(
      <p className="inline-flex items-center gap-1 text-xs font-semibold text-success" role="status">
        <CheckIcon className="w-4 h-4" />{line}
      </p>,
    );
  }

  const working = state === 'working';
  const label = working ? WORKING[fix.kind] : fix.label;
  return wrap(
    <>
      {state === 'failed' && <p className="text-xs text-warning mb-1.5" role="status">{line}</p>}
      {v2 ? (
        <button type="button" className="v2-btn v2-btn-main whitespace-nowrap" disabled={working} aria-busy={working} onClick={run}>{label}</button>
      ) : (
        <Button variant="primary" size="sm" className="h-7 text-xs px-3 whitespace-nowrap" disabled={working} aria-busy={working} onClick={run}>{label}</Button>
      )}
    </>,
  );
}
