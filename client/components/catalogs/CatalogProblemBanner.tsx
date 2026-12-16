'use client';

import type { ReactNode } from 'react';
import type { CatalogRefreshProblem } from '@/lib/api';

// The catalog's own page, when its last unattended refresh was held back or
// failed (server/utils/catalogRefreshProblems.js). Held back carries a
// "Review refresh" button that opens the usual refresh preview; it goes away
// on its own once a refresh applies.
export function CatalogProblemBanner({ problem, action }: { problem: CatalogRefreshProblem; action?: ReactNode }) {
  const held = problem.kind === 'held';
  const line = held
    ? (problem.to
      ? `The source dropped from ${problem.from ?? 0} titles to ${problem.to}, so your list was left as it was. Review the refresh and apply it if it looks right.`
      : 'The source came back empty, so your list was left as it was. Review the refresh and apply it if it looks right.')
    : problem.body;
  return (
    <div role="status" className="flex items-center gap-3 flex-wrap rounded-xl border border-warning/40 bg-warning-muted px-4 py-3">
      <div className="flex-1 min-w-[min(100%,220px)]">
        <p className="text-sm font-semibold text-default">Needs a look: {held ? 'held back' : 'can’t update'}</p>
        <p className="text-[13px] text-muted mt-0.5 break-words">{line}</p>
      </div>
      {held && action}
    </div>
  );
}
