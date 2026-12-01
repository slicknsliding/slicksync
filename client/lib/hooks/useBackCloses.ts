'use client';

// Pages and cards → Back closes the open window (the rules and the listening:
// lib/backCloses). Every window calls useBackCloses(isOpen, onClose). Off on a
// TV, where the remote's Back already closes a window first.

import { useEffect, useRef } from 'react';
import { useHelperOn } from '@/lib/arrange';
import { openWindowEntry } from '@/lib/backCloses';

/** While `isOpen`, Back closes this window instead of leaving the page. */
export function useBackCloses(isOpen: boolean, onClose: () => void) {
  const on = useHelperOn('back');
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });
  useEffect(() => {
    if (!isOpen || !on) return;
    return openWindowEntry(() => closeRef.current()) ?? undefined;
  }, [isOpen, on]);
}
