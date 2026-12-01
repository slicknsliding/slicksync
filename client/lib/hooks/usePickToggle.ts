'use client';

import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';
import { useHelperOn } from '@/lib/arrange';
import { pickRun } from '@/lib/quickHelpers';

/**
 * Picking cards on Users, Groups, Addons and Invitations: a click picks or
 * unpicks one card. With Pages and cards → Shift-click picks a range on (a
 * computer; never a TV), Shift and a click on a second card picks every card
 * from the last one clicked to it, in the order they show on the page - read
 * from the page itself, where each pickable card carries data-pick-id, so it
 * follows the grid or the list, sections, pins and hidden cards alike.
 */
export function usePickToggle(setSelected: Dispatch<SetStateAction<Set<string>>>) {
  const anchor = useRef<string | null>(null);
  const rangeOn = useHelperOn('shiftrange');
  return useCallback((id: string, e?: { shiftKey?: boolean } | null) => {
    const from = anchor.current;
    anchor.current = id;
    const run = rangeOn && e?.shiftKey && from && from !== id
      ? pickRun(Array.from(document.querySelectorAll<HTMLElement>('[data-pick-id]'), (el) => el.dataset.pickId || ''), from, id)
      : null;
    // Shift and a click also stretches the browser's text selection; drop it.
    if (run) window.getSelection()?.removeAllRanges();
    setSelected((prev) => {
      const next = new Set(prev);
      if (run) {
        for (const x of run) next.add(x);
        return next;
      }
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, [rangeOn, setSelected]);
}
