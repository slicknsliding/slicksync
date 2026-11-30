'use client';

import { useEffect } from 'react';
import { setUnreadCount } from '@/lib/tabTitle';

// "(3) SlickSync" in the browser tab while notifications are waiting.
//
// The tab's name is held in lib/tabTitle.ts, which also shows a running Sync
// All ("Syncing 3 of 6 · SlickSync"): the count stays in front of whichever
// it is, and the two never write over each other. See there for how a page's
// own title and the combined one are kept apart.

export function useUnreadTitle(count: number) {
  useEffect(() => {
    setUnreadCount(count);
    return () => setUnreadCount(0);
  }, [count]);
}
