'use client';

// Pages and cards → Windows rise above the keyboard. On a phone the on-screen
// keyboard covers the bottom of the page without shrinking it, so a window's
// Save button ended up behind it. While a window is open the layer holding it
// is cut down to what the keyboard leaves visible (the window's own height
// follows), and the box being typed in is kept in sight. Phones only (a touch
// screen); on a computer or TV nothing here runs. The decision itself is
// keyboardRoom in lib/quickHelpers.

import { useEffect, type RefObject } from 'react';
import { useHelperOn } from '@/lib/arrange';
import { keyboardRoom } from '@/lib/quickHelpers';

/** `layer` is the fixed full-screen box the window sits in; `panel` is the window. */
export function useKeyboardLift(isOpen: boolean, layer: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>) {
  const on = useHelperOn('keyboard');
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!isOpen || !on || !vv || !window.matchMedia?.('(pointer: coarse)').matches) return;
    let lifted: { layer: HTMLElement; panel: HTMLElement | null } | null = null;
    let frame = 0;
    const reset = () => {
      if (!lifted) return;
      lifted.layer.style.top = ''; lifted.layer.style.bottom = '';
      if (lifted.panel) lifted.panel.style.maxHeight = '';
      lifted = null;
    };
    const apply = (reveal: boolean) => {
      // The refs are read now, not when the window opened: a library shell
      // fills them a moment after.
      const box = layer.current;
      if (!box) return;
      const room = keyboardRoom({ innerHeight: window.innerHeight, height: vv.height, offsetTop: vv.offsetTop, scale: vv.scale });
      if (!room) { reset(); return; }
      const win = panel.current;
      box.style.top = `${room.top}px`;
      box.style.bottom = `${room.bottom}px`;
      if (win) win.style.maxHeight = `${Math.max(200, Math.round(room.height - 16))}px`;
      lifted = { layer: box, panel: win };
      const at = document.activeElement;
      if (reveal && at instanceof HTMLElement && win?.contains(at) && /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName)) {
        // After the new height has laid out.
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => at.scrollIntoView({ block: 'nearest' }));
      }
    };
    const onResize = () => apply(true);
    const onFocus = () => apply(true);
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', onResize);
    document.addEventListener('focusin', onFocus);
    apply(false);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener('resize', onResize);
      vv.removeEventListener('scroll', onResize);
      document.removeEventListener('focusin', onFocus);
      reset();
    };
  }, [isOpen, on, layer, panel]);
}
