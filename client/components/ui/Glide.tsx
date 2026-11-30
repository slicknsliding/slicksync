'use client';

import { useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { fxOn, fxRevealOpened } from '@/lib/effects';

type Props = Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  open: boolean;
  /** Keep the children on the page while closed (hidden), as a folded Settings group does so Search can find its rows. */
  keep?: boolean;
  children: ReactNode;
};

const EASE_OPEN = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const EASE_SHUT = 'cubic-bezier(0.4, 0, 0.2, 1)';

/**
 * Nothing of a glide left on it: no finished animation holding its height at
 * 0, no inline overflow or display (which would beat `hidden`), not inert. A
 * fold closed with the glide and opened later without it (Reduced motion, the
 * effect off) would otherwise open to nothing.
 */
function settle(el: HTMLElement) {
  if (typeof el.getAnimations === 'function') el.getAnimations().forEach((a) => a.cancel());
  el.style.overflow = '';
  el.style.display = '';
  el.removeAttribute('inert');
}

/**
 * A fold that glides (Effects → Folds glide open): what is inside opens and
 * closes with a short slide of its height instead of popping. Without the
 * effect (switched off, Reduced motion, a TV) it is exactly `open && children`
 * - or, with `keep`, the same children hidden - so nothing about the page
 * changes but the motion. While it closes the content is inert, so a remote
 * or a keyboard cannot land in what is leaving.
 */
export function Glide({ open, keep = false, children, ...rest }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [was, setWas] = useState(open);
  const [closing, setClosing] = useState(false);
  // Set while rendering (the sanctioned way to follow a prop): the render that closes it still draws the content, once, to glide away.
  if (was !== open) {
    setWas(open);
    setClosing(!open && fxOn('fold'));
  }
  const prev = useRef(open);

  useLayoutEffect(() => {
    if (prev.current === open) return;
    prev.current = open;
    const el = ref.current;
    if (!el || typeof el.animate !== 'function' || !fxOn('fold')) {
      if (el) settle(el);
      setClosing(false);
      // Opened without the glide: the page can still come to it.
      if (open && el) requestAnimationFrame(() => fxRevealOpened(el));
      return;
    }
    // Where it is right now (a fold pressed twice reverses from the middle) and where it ends.
    const live = el.getAnimations().some((a) => a.playState === 'running');
    const now = el.getBoundingClientRect().height;
    el.getAnimations().forEach((a) => a.cancel());
    const cs = getComputedStyle(el);
    const height = el.getBoundingClientRect().height;
    const wide = { height: `${height}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom };
    const shut = { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px' };
    const start = live ? { ...wide, height: `${now}px` } : (open ? shut : wide);
    el.style.overflow = 'hidden';
    // A plain block holds its children's margins in while it slides; a flex or grid one already does.
    if (cs.display === 'block') el.style.display = 'flow-root';
    if (open) el.removeAttribute('inert'); else el.setAttribute('inert', '');
    const a = el.animate([start, open ? wide : shut], { duration: open ? 320 : 280, easing: open ? EASE_OPEN : EASE_SHUT, fill: open ? 'none' : 'forwards' });
    const clear = () => { if (!el.getAnimations().length) { el.style.overflow = ''; el.style.display = ''; } };
    a.onfinish = () => { if (open) { clear(); fxRevealOpened(el); } else setClosing(false); };
    a.oncancel = clear;
  }, [open]);

  // Once it has finished closing, nothing of the glide stays on it.
  useLayoutEffect(() => {
    if (!open && !closing && ref.current) settle(ref.current);
  }, [open, closing]);

  const shown = open || closing;
  if (!shown && !keep) return null;
  return (
    <div ref={ref} {...rest} hidden={keep ? !shown : undefined}>
      {children}
    </div>
  );
}
