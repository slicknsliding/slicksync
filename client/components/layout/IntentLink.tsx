'use client';

import Link from 'next/link';
import { forwardRef, useState, type ComponentProps } from 'react';
import { useIsTV } from '@/lib/hooks/useIsTV';

// A link that waits to be reached for. A plain <Link> fetches its page, and
// runs that page's code, as soon as the link is on screen - so opening any
// page also loaded every page in the menu (measured on the dashboard: about
// 35 extra scripts, 2 MB with the charts library, and 20 extra requests, on a
// phone too), and a list fetched a page for every card in view. This one
// waits for a pointer over it, keyboard focus, or a finger down. A TV has
// none of those, so there it behaves as a plain link.
export const IntentLink = forwardRef<HTMLAnchorElement, ComponentProps<typeof Link>>(function IntentLink(
  { onPointerEnter, onFocus, onTouchStart, ...rest },
  ref,
) {
  const isTV = useIsTV();
  const [reached, setReached] = useState(false);
  return (
    <Link
      ref={ref}
      {...rest}
      prefetch={isTV || reached ? null : false}
      onPointerEnter={(e) => { setReached(true); onPointerEnter?.(e); }}
      onFocus={(e) => { setReached(true); onFocus?.(e); }}
      onTouchStart={(e) => { setReached(true); onTouchStart?.(e); }}
    />
  );
});
