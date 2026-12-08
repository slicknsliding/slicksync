'use client';

// What Reload All found, said once it finishes: a toast with the counts, and a
// small popup under the button listing each addon that changed or failed.
// Shared by the Addons page and the Tasks page (both call POST
// /addons/reload-all, one server path that runs a few addons at a time).

import { CheckIcon, MinusIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { toast } from '@/components/ui/Toast';
import { useIsTV } from '@/lib/hooks/useIsTV';
import type { ReloadAllResult } from '@/lib/api';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Gained 2 catalogs: A, B" / "Lost 1 catalog: C", joined when an addon did both. */
function changeLine(r: ReloadAllResult['results'][number]): string {
  const parts: string[] = [];
  if (r.gained.length > 0) parts.push(`Gained ${plural(r.gained.length, 'catalog')}: ${r.gained.join(', ')}`);
  if (r.lost.length > 0) parts.push(`Lost ${plural(r.lost.length, 'catalog')}: ${r.lost.join(', ')}`);
  return parts.length > 0 ? parts.join('. ') : 'Updated';
}

/** The toast: "Reloaded 3 addons: 2 changed, 1 failed", or "..., nothing changed". */
export function showReloadAllToast(result: ReloadAllResult) {
  if (result.total === 0) {
    toast.success('Nothing to reload', { line: result.skipped > 0 ? 'Every addon is switched off.' : 'There are no addons yet.' });
    return;
  }
  const counts: string[] = [];
  if (result.changed > 0) counts.push(`${result.changed} changed`);
  if (result.failed > 0) counts.push(`${result.failed} failed`);
  const message = counts.length > 0
    ? `Reloaded ${plural(result.total, 'addon')}: ${counts.join(', ')}`
    : `Reloaded ${plural(result.total, 'addon')}, nothing changed`;
  if (result.failed === result.total) toast.error(message); else toast.success(message);
}

export function ReloadAllPopup({ anchorRef, result, onClose }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  result: ReloadAllResult;
  onClose: () => void;
}) {
  const isTV = useIsTV();
  const rows = result.results.filter((r) => !r.ok || r.changed);
  const sub = `Just now · all ${plural(result.total, 'addon')}, a few at a time${result.skipped > 0 ? `, ${result.skipped} switched off and skipped` : ''}`;
  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} label="Reload All" width={360} align="end" caret closeButton={false} remote>
      <div className="text-[15px] font-bold text-default">Reload All</div>
      <div className="text-xs text-subtle mt-0.5 pb-3 border-b border-default">{sub}</div>
      <ul className="mt-2.5 flex flex-col gap-2.5">
        {rows.length === 0 && (
          <li className="text-[13px] text-muted">Nothing changed.</li>
        )}
        {rows.map((r, i) => (
          <li key={`${r.name}-${i}`} className="flex items-start gap-2.5">
            {r.ok
              ? <CheckIcon className="w-4 h-4 mt-0.5 shrink-0 text-success" aria-label="Changed" />
              : <XMarkIcon className="w-4 h-4 mt-0.5 shrink-0 text-error" aria-label="Failed" />}
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-default break-words">{r.name}</div>
              <div className="text-xs text-muted break-words">{r.ok ? changeLine(r) : `Failed: ${r.reason || 'it didn’t reload'}`}</div>
            </div>
          </li>
        ))}
        {result.synced && (
          <li className="flex items-start gap-2.5 text-[13px] text-muted">
            <MinusIcon className="w-4 h-4 mt-0.5 shrink-0" aria-hidden />
            <span>Groups synced once at the end</span>
          </li>
        )}
      </ul>
      {isTV && (
        <button type="button" onClick={onClose} className="mt-3 w-full px-3 py-2 rounded-xl text-sm font-semibold text-default bg-surface-hover">
          Close
        </button>
      )}
    </AnchoredPopup>
  );
}
