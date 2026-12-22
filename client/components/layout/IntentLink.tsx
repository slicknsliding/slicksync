'use client';

import Link from 'next/link';
import { forwardRef, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useIsTV } from '@/lib/hooks/useIsTV';

// A link that does not get in the way of the page it is on. A plain <Link>
// fetches its page, and runs that page's code, as soon as the link is on
// screen - so opening any page also loaded every page in the menu (measured
// on the dashboard: about 35 extra scripts, 2 MB with the charts library, and
// 20 extra requests, on a phone too), all while the page itself was still
// loading, and a list fetched a page for every card in view.
//
// This one fetches its page at the first of:
//   - a pointer over it, keyboard focus, or a finger down;
//   - the page having finished loading and gone quiet (see whenQuiet), so a
//     click or tap with no head start still opens at once.
// A list of cards that all open the same kind of page fetches one of them
// ahead, which brings that page's code; the rest wait to be reached for.
// A TV has no pointer and no hurry, so there it behaves as a plain link.

// Shapes already being fetched ahead in this visit: "/users/*" for every
// person's page, and so on. A menu link's own address ("/users") is its
// shape, and those are never held back, since the same link can be rendered
// twice (side menu and top bar) with only one of them on screen.
const aheadShapes = new Set<string>();

function shapeOf(href: unknown): string | null {
  if (typeof href !== 'string' || !href.startsWith('/') || href.startsWith('//')) return null;
  const path = href.split('?')[0].split('#')[0];
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return null;
  return '/' + parts[0] + '/*'.repeat(parts.length - 1);
}

let quiet = false;
let watching = false;
const waiting = new Set<() => void>();

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

// Runs when the browser next has nothing better to do, and no later than
// `atMost` from now. Returns a way to call it off.
function whenIdle(run: () => void, atMost: number): () => void {
  const w = window as IdleWindow;
  if (w.requestIdleCallback && w.cancelIdleCallback) {
    const id = w.requestIdleCallback(run, { timeout: atMost });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = setTimeout(run, Math.min(atMost, 1500));
  return () => clearTimeout(id);
}

// Runs once the page has loaded and the browser has nothing better to do.
// Never on a connection that asked to save data or is too slow to spare it:
// there a link waits to be reached for.
function whenQuiet(run: () => void): () => void {
  // A page opened later in the same visit: let it draw first.
  if (quiet) return whenIdle(run, 2500);
  waiting.add(run);
  if (!watching && typeof window !== 'undefined') {
    watching = true;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const sparing = !!connection && (connection.saveData === true || (connection.effectiveType || '').endsWith('2g'));
    if (!sparing) {
      const go = () => {
        quiet = true;
        for (const next of [...waiting]) next();
        waiting.clear();
      };
      const loaded = () => setTimeout(() => whenIdle(go, 4000), 2000);
      if (document.readyState === 'complete') loaded();
      else window.addEventListener('load', loaded, { once: true });
    }
  }
  return () => { waiting.delete(run); };
}

export const IntentLink = forwardRef<HTMLAnchorElement, ComponentProps<typeof Link>>(function IntentLink(
  { onPointerEnter, onFocus, onTouchStart, ...rest },
  ref,
) {
  const isTV = useIsTV();
  const [reached, setReached] = useState(false);
  const href = rest.href;
  const held = useRef<string | null>(null);
  const own = useRef<HTMLAnchorElement | null>(null);
  useEffect(() => {
    if (isTV || reached) return;
    return whenQuiet(() => {
      const shape = shapeOf(href);
      if (shape) {
        // A card that is not drawn (the phone copy of a list, on a computer)
        // would never be fetched, so it must not stand in for the list.
        if (own.current && own.current.getClientRects().length === 0) return;
        if (aheadShapes.has(shape)) return;
        aheadShapes.add(shape);
        held.current = shape;
      }
      setReached(true);
    });
  }, [isTV, reached, href]);
  // The card that was fetched ahead leaving the page lets the next list pick one again.
  useEffect(() => () => { if (held.current) aheadShapes.delete(held.current); }, []);
  return (
    <Link
      ref={(node) => {
        own.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      }}
      {...rest}
      prefetch={isTV || reached ? null : false}
      onPointerEnter={(e) => { setReached(true); onPointerEnter?.(e); }}
      onFocus={(e) => { setReached(true); onFocus?.(e); }}
      onTouchStart={(e) => { setReached(true); onTouchStart?.(e); }}
    />
  );
});
