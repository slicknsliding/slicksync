'use client';

import { useEffect, useState } from 'react';
import { getCurrentFocusKey } from '@noriginmedia/norigin-spatial-navigation';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { ARROWS, controls, tvModalOpen, useTVModal } from './useTVModal';

// TV only: the bar of actions that floats at the bottom of a list while
// things are selected (Sync, Membership, Delete on Users). Its buttons were
// never remote stops, so a selection could be made but nothing done with it.
//
// The bar sits over the list, fixed to the screen, so it cannot be a stop the
// library measures like the others: it would be "below" every card in the
// bottom row and take Down away from the rest of the list. Instead Down from
// the last stop on the page, where Down did nothing, moves the remote into
// the bar. There it moves between the bar's buttons as in a window
// (useTVModal); Back or Escape returns to the stop it came from, and so does
// clearing the selection.

/** Whether any remote stop or area other than `here` lies below it. An area
 *  with nothing to press in it is not a stop (TVControlZone), so it does not
 *  count: Users keeps an empty one per profile list under the cards. */
function anythingBelow(here: Element, bar: HTMLElement | null): boolean {
  const bottom = here.getBoundingClientRect().bottom;
  return Array.from(document.querySelectorAll<HTMLElement>('[data-tv-stop], [data-tv-zone]')).some((el) =>
    el !== here && !here.contains(el) && !el.contains(here)
    && !bar?.contains(el) && !el.closest('[inert]')
    && el.getClientRects().length > 0
    && el.getBoundingClientRect().top >= bottom - 4
    && (!el.hasAttribute('data-tv-zone') || controls(el).length > 0));
}

/** `shown`: the bar is on screen. Returns whether the remote is in it. */
export function useTVSelectionBar(shown: boolean, barRef: React.RefObject<HTMLElement | null>): boolean {
  const isTV = useIsTV();
  const [inBar, setInBar] = useState(false);
  const active = isTV && shown && inBar;
  useTVModal(active, barRef, () => setInBar(false), true);

  // The bar went away (selection cleared, or an action finished it) with the
  // remote in it: start outside next time.
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    if (!shown && inBar) setInBar(false);
  }

  useEffect(() => {
    if (!isTV || !shown || inBar) return;
    const onKey = (e: KeyboardEvent) => {
      // A remote area that moved within itself already took this press.
      if (ARROWS[e.key] !== 'down' || e.defaultPrevented || tvModalOpen()) return;
      let key = '';
      try { key = getCurrentFocusKey(); } catch {}
      if (!key) return;
      const here = document.querySelector(`[data-tv-key="${CSS.escape(key)}"]`);
      if (!here || barRef.current?.contains(here) || anythingBelow(here, barRef.current)) return;
      e.stopPropagation();
      e.preventDefault();
      setInBar(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isTV, shown, inBar, barRef]);

  return active;
}
