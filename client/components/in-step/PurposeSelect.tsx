'use client';

import { usePurpose } from '@/lib/arrange';
import type { Purpose } from '@/lib/arrange-core';

/** Settings: the answer to the first question, changed. */
export function PurposeSelect({ className }: { className: string }) {
  const { purpose, setPurpose } = usePurpose();
  return (
    <select value={purpose || 'household'} onChange={(e) => setPurpose(e.target.value as Purpose)} aria-label="What SlickSync is for" className={className}>
      <option value="in-step">Keep my apps in step</option>
      <option value="household">Run a household</option>
    </select>
  );
}
