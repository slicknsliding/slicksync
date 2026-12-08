'use client';

import { useBackCloses } from '@/lib/hooks/useBackCloses';
import { useKeyboardLift } from '@/lib/hooks/useKeyboardLift';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog, DialogPanel, DialogTitle, Transition, TransitionChild } from '@headlessui/react';
import { motion, AnimatePresence } from 'framer-motion';
import { XMarkIcon } from '@heroicons/react/24/outline';
import clsx from 'clsx';
import { useCoarsePointer } from '@/lib/hooks/useCoarsePointer';
import { cachedImageUrl } from '@/lib/posterUrl';
import { usePageDesign } from '@/lib/arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { ConfirmV2Body } from '@/components/v2/ConfirmV2';
import { TVModalContext, useTVModal } from '@/components/tv/useTVModal';
import { fxOn } from '@/lib/effects';
import { growWindow, shrinkAway, takePosterOrigin } from '@/lib/posterGrow';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  /** Name for screen readers when the modal has no visible title. */
  ariaLabel?: string;
  description?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl' | 'full';
  children: React.ReactNode;
  /** Suppress the built-in overlaid close button - for content (e.g. an
   * embedded video player) that has its own top-right controls the button
   * would otherwise sit on top of. The caller is responsible for providing
   * another way to close (backdrop click and Escape still work). */
  hideCloseButton?: boolean;
  /** Optional ambient art behind the whole panel (e.g. a title's backdrop),
   * not just a header strip - a large, blurred, dimmed version fading into
   * the panel's normal surface color. Unmounts with the rest of the modal
   * on close, nothing extra needed there. Omit for the plain solid panel.
   * Caller should omit this while playing a trailer/video in the same
   * modal - blurring a large layer is real rasterization cost, and doing
   * it at the same moment a video is trying to start competes for the
   * same paint/compositing budget (confirmed real perceived slowdown). */
  backdropImage?: string;
  /** Render without the dialog library's page-wide hooks. The library marks
   * the whole page inert on open and again on close, and flips the page's
   * scroll container on and off - each a full style and layout pass over
   * every element on the page, then a repaint, which on a phone is most of
   * what a close costs on a long page. This shell keeps the behaviour that
   * matters (backdrop tap and Escape close it, focus stays inside and is
   * handed back on close, screen readers see a modal dialog) and never
   * touches the page: scrolling is contained by the panel's own scroll
   * behaviour and by the overlay swallowing touches and wheel. No enter or
   * exit motion either way - the library shell had none in practice. */
  lightweight?: boolean;
  /** v2: on a phone the panel rises from the bottom as a sheet instead of
   * floating in the middle. Larger screens are unchanged. */
  sheet?: boolean;
}

const sizeStyles = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-xl',
  full: 'max-w-4xl',
};

const sizeMaxWidthPx = {
  sm: '384px',
  md: '448px',
  lg: '512px',
  xl: '576px',
  full: '896px',
};

export function Modal({ isOpen, onClose, title, ariaLabel, description, size = 'md', children, hideCloseButton = false, backdropImage, lightweight = false, sheet = false }: ModalProps) {
  // On a phone or tablet the close is a plain fade. The default close also
  // shrinks and slides the panel, and a transform on a panel whose backdrop
  // art is a large blurred image makes WebKit re-rasterize that image on
  // every frame of the exit; a fade alone composites for free. The open
  // keeps its motion - the content has to be painted then regardless.
  const coarse = useCoarsePointer();
  // TV: the remote stays inside while it is open (see useTVModal).
  const isTV = useIsTV();
  const tvPanelRef = useRef<HTMLDivElement>(null);
  useTVModal(isTV && isOpen && !lightweight, tvPanelRef, onClose);
  // Pages and cards → Back closes the open window.
  useBackCloses(isOpen, onClose);
  // Pages and cards → Windows rise above the keyboard (phones).
  const layerRef = useRef<HTMLDivElement>(null);
  useKeyboardLift(isOpen && !lightweight, layerRef, tvPanelRef);
  // The library's own title element inside its shell; a plain heading in
  // the lightweight one, wired to the dialog by id for screen readers.
  const TitleTag: React.ElementType = lightweight ? 'h2' : DialogTitle;
  // A generated id per modal: two open at once must not share one.
  const generatedTitleId = useId();
  const titleId = lightweight ? generatedTitleId : undefined;
  const panelBody = (
    <>
      {!title && !lightweight && <DialogTitle className="sr-only">{ariaLabel || 'Details'}</DialogTitle>}
      {/* Ambient backdrop art - z-0, sits behind the header/content
          below (both explicitly z-10) rather than relying on default
          paint order, which would otherwise put this absolutely-
          positioned layer above their static-flow content. Sized to
          the panel itself (capped at max-h-[85dvh] above), not the
          scrollable content, so the fade-to-solid point stays fixed
          regardless of how long the content is. */}
      {backdropImage && (
        <div className="absolute inset-0 z-0 overflow-hidden pointer-events-none" aria-hidden="true">
          {/* Phones and tablets get the 64px copy of the art from the
              poster cache, stretched to fill: an image scaled up that
              far is a blur already, with no filter for the GPU to
              recompute whenever the panel repaints. The dimming is an
              opacity over the panel's own surface, which composites
              for free as well. Desktops keep the real blur. */}
          {coarse ? (
            <img
              src={cachedImageUrl(backdropImage, 64) || backdropImage}
              alt=""
              decoding="async"
              className="absolute inset-0 w-full h-full object-cover scale-110"
              style={{ opacity: 0.45 }}
            />
          ) : (
            <img
              src={backdropImage}
              alt=""
              decoding="async"
              className="absolute inset-0 w-full h-full object-cover scale-110"
              style={{ filter: 'blur(20px) brightness(0.55)' }}
            />
          )}
          <div
            className="absolute inset-0"
            style={{ background: 'linear-gradient(180deg, transparent 0%, var(--color-surface) 65%)' }}
          />
        </div>
      )}

      {/* Close button - unconditional (not tied to title/description) and
          positioned on the panel itself, not inside the scrollable content,
          so it stays put regardless of what's rendered below (a custom
          hero-image header, a title, or nothing) and regardless of scroll.
          Skipped entirely when hideCloseButton is set. */}
      {!hideCloseButton && (
      <button
        onClick={onClose}
        className="modal-close-btn absolute top-3 right-3 z-20 p-2 rounded-lg transition-colors"
        aria-label="Close"
      >
        <XMarkIcon className="w-5 h-5" />
      </button>
      )}

      {/* Header */}
      {(title || description) && (
        <div
          className="relative z-10 px-6 pt-6 pb-4 pr-14 shrink-0"
          style={{ borderBottom: '1px solid var(--color-surface-border)' }}
        >
          {title && (
            <TitleTag
              id={titleId}
              className="text-xl font-semibold font-display"
              style={{ color: 'var(--color-text)' }}
            >
              {title}
            </TitleTag>
          )}
          {description && (
            <p className="mt-1 text-sm" style={{ color: 'var(--color-text-muted)' }}>
              {description}
            </p>
          )}
        </div>
      )}

      {/* Content */}
      <div className="relative z-10 p-6 overflow-y-auto">
        <TVModalContext.Provider value={isTV}>
          {children}
        </TVModalContext.Provider>
      </div>
    </>
  );

  if (lightweight) {
    return (
      <LightShell isOpen={isOpen} onClose={onClose} size={size} titleId={title ? titleId : undefined} ariaLabel={ariaLabel} sheet={sheet}>
        {panelBody}
      </LightShell>
    );
  }
  // The close fade is unconditional again. A previous diagnostic skipped
  // the leave transition on mobile while chasing a reported "closing any
  // modal freezes the page" bug - that investigation concluded the freeze
  // was specific to the reporter's Safari app itself (the same build is
  // smooth in another WebKit browser on the same phone), not to anything
  // this component does, so the instant-close degradation had no earned
  // benefit and is reverted.
  return (
    <Transition show={isOpen} as={Fragment}>
      <Dialog onClose={onClose} className="relative z-50">
        {/* Backdrop */}
        <TransitionChild
          as={Fragment}
          enter="ease-out duration-200"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in duration-150"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <div
            // backdrop-filter blur across the full viewport is GPU-heavy and,
            // recomputed every frame of the panel's enter/exit transition, is
            // a common cause of visibly janky modal opens on phones - the
            // rgba dimming alone is enough to read as an overlay, so the
            // blur itself only kicks in at sm: and up, where the extra
            // compositing budget is less likely to be felt.
            className="fixed inset-0 sm:backdrop-blur-sm"
            style={{ background: 'rgba(0, 0, 0, 0.7)' }}
          />
        </TransitionChild>

        {/* Modal container */}
        <div ref={layerRef} className="fixed inset-0 flex items-center justify-center p-4">
          <TransitionChild
            as={Fragment}
            enter="ease-out duration-200"
            enterFrom="opacity-0 scale-95 translate-y-4"
            enterTo="opacity-100 scale-100 translate-y-0"
            leave="ease-in duration-150"
            leaveFrom={coarse ? 'opacity-100' : 'opacity-100 scale-100 translate-y-0'}
            leaveTo={coarse ? 'opacity-0' : 'opacity-0 scale-95 translate-y-4'}
          >
            <DialogPanel
              ref={tvPanelRef}
              data-tv-modal={isTV ? '' : undefined}
              data-mh-off=""
              className={clsx(
                'relative w-full flex flex-col max-h-[85dvh]',
                sizeStyles[size],
                'popup-panel rounded-2xl p-0 overflow-hidden'
              )}
              style={{ maxWidth: sizeMaxWidthPx[size] }}
            >
              {panelBody}
            </DialogPanel>
          </TransitionChild>
        </div>
      </Dialog>
    </Transition>
  );
}

// Whether something under the pointer or finger can still scroll that way: the
// window's own content, a sideways row, a list in a menu over it. The page
// itself doesn't count - that's what must stay put.
function scrollsFurther(from: EventTarget | null, dx: number, dy: number): boolean {
  for (let el = from instanceof Element ? from : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue;
    const cs = getComputedStyle(el);
    if (dy !== 0 && /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1
      && (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0)) return true;
    if (dx !== 0 && /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1
      && (dx > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0)) return true;
  }
  return false;
}

// Keys that scroll, and which way. Space goes up with Shift.
const SCROLL_KEYS: Record<string, 1 | -1> = { ArrowDown: 1, ArrowUp: -1, PageDown: 1, PageUp: -1, ' ': 1, End: 1, Home: -1 };

// The shell behind `lightweight` - see that prop's comment on Modal.
function LightShell({ isOpen, onClose, size, titleId, ariaLabel, sheet, children }: {
  isOpen: boolean;
  onClose: () => void;
  size: NonNullable<ModalProps['size']>;
  titleId?: string;
  ariaLabel?: string;
  sheet?: boolean;
  children: React.ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const isTV = useIsTV();
  useTVModal(isTV && isOpen, panelRef, onClose);
  const restoreFocusTo = useRef<Element | null>(null);
  // Effects → Poster to detail: opened from a poster, it grows out of that
  // poster, and a copy of it goes back into the poster when it closes
  // (lib/posterGrow). A copy, because most pages take this window off the
  // page the moment it closes.
  const overlayRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const [wasOpen, setWasOpen] = useState(false);
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    setOrigin(isOpen ? takePosterOrigin() : null);
  }
  // Where the window stands, kept for the trip back: by the time it closes
  // it may be off the page already.
  const stood = useRef<DOMRect | null>(null);
  useEffect(() => {
    const panel = panelRef.current;
    if (isOpen && panel && !panel.hasAttribute('data-fx-morphing')) stood.current = panel.getBoundingClientRect();
  });
  useLayoutEffect(() => {
    const panel = panelRef.current;
    // Only a title's details window does this; other small windows open as before.
    if (!panel || !origin || !isOpen || !panel.querySelector('[data-fx-detail]')) return;
    const move = growWindow(panel, origin, true, overlayRef.current, shadowRef.current);
    return () => {
      move.cancel();
      // Dragged away by a finger: it has already left, so nothing goes back into the poster.
      if (fxOn('poster') && !panel.hasAttribute('data-sheet-gone')) shrinkAway(panel, origin, stood.current);
    };
  }, [isOpen, origin]);
  // The latest onClose, read from the key handler, so a parent that passes a
  // new function every render does not tear down and re-focus the dialog.
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  const tvRef = useRef(isTV);
  useEffect(() => { tvRef.current = isTV; }, [isTV]);
  // Pages and cards → Windows rise above the keyboard (phones).
  const layerRef = useRef<HTMLDivElement>(null);
  useKeyboardLift(isOpen, layerRef, panelRef);

  // The page underneath stays where it is while this is open, still without
  // touching the page: a wheel turn or swipe that nothing here can scroll any
  // further is stopped before it reaches it. (React's onWheel can't: it
  // listens passively, so its preventDefault is ignored.)
  useEffect(() => {
    if (!isOpen) return;
    let lastX = 0, lastY = 0;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // a trackpad pinch is zoom, not scroll
      const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
      const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
      if (!scrollsFurther(e.target, dx, dy)) e.preventDefault();
    };
    const onTouchStart = (e: TouchEvent) => { const t = e.touches[0]; if (t) { lastX = t.clientX; lastY = t.clientY; } };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1 || !e.cancelable) return;
      const t = e.touches[0];
      const dx = lastX - t.clientX, dy = lastY - t.clientY;
      lastX = t.clientX; lastY = t.clientY;
      if (!scrollsFurther(e.target, dx, dy)) e.preventDefault();
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
    };
  }, [isOpen]);

  // Effects → Drag a window down (phones): pull the window down and it follows
  // the finger; let go past a third of the way, or with a flick, and it
  // closes. Sooner, and it settles back. Only when what is under the finger
  // cannot scroll up any further, so reading down a long window still scrolls.
  // It is moved with `translate`, which leaves the opening animation's own
  // transform alone.
  useEffect(() => {
    const panel = panelRef.current;
    if (!isOpen || !panel || isTV || !fxOn('sheetdrag')) return;
    if (!window.matchMedia?.('(pointer: coarse)').matches) return;
    let x0 = 0, y0 = 0, t0 = 0, dy = 0, mode: '' | 'drag' | 'no' = '';
    const settle = (to: string, ms: number) => {
      panel.style.transition = `translate ${ms}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
      panel.style.translate = to;
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1 || panel.hasAttribute('data-fx-morphing')) { mode = 'no'; return; }
      const t = e.target as Element | null;
      // Typing, sliders and sideways rows keep their touches.
      if (t?.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [data-no-sheet-drag]')) { mode = 'no'; return; }
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = e.timeStamp; dy = 0; mode = '';
    };
    const move = (e: TouchEvent) => {
      if (mode === 'no' || e.touches.length !== 1) return;
      const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
      if (!mode) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        // Downward, clearly so, and nothing under the finger left to scroll up.
        if (my <= 0 || Math.abs(my) < Math.abs(mx) * 1.4 || scrollsFurther(e.target, 0, -1)) { mode = 'no'; return; }
        mode = 'drag';
        panel.style.transition = 'none';
      }
      if (e.cancelable) e.preventDefault();
      dy = Math.max(0, my);
      panel.style.translate = `0 ${dy}px`;
    };
    const end = (e: TouchEvent) => {
      if (mode !== 'drag') { mode = ''; return; }
      mode = '';
      const fast = dy > 40 && dy / Math.max(1, e.timeStamp - t0) > 0.7;
      if (e.type === 'touchend' && (dy > Math.min(160, panel.offsetHeight / 3) || fast)) {
        panel.setAttribute('data-sheet-gone', '');
        settle('0 110vh', 200);
        window.setTimeout(() => closeRef.current(), 190);
      } else {
        settle('0 0', 220);
      }
    };
    panel.addEventListener('touchstart', start, { passive: true });
    panel.addEventListener('touchmove', move, { passive: false });
    panel.addEventListener('touchend', end, { passive: true });
    panel.addEventListener('touchcancel', end, { passive: true });
    return () => {
      panel.removeEventListener('touchstart', start);
      panel.removeEventListener('touchmove', move);
      panel.removeEventListener('touchend', end);
      panel.removeEventListener('touchcancel', end);
      panel.style.translate = ''; panel.style.transition = '';
      panel.removeAttribute('data-sheet-gone');
    };
  }, [isOpen, isTV]);

  useEffect(() => {
    if (!isOpen) return;
    restoreFocusTo.current = document.activeElement;
    const panel = panelRef.current;
    // Focus the panel itself so Escape and Tab land inside it.
    panel?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeRef.current(); return; }
      const dir = SCROLL_KEYS[e.key];
      if (dir && panel && !tvRef.current && !e.defaultPrevented) {
        const t = e.target instanceof HTMLElement ? e.target : null;
        // Typing, a menu or picker of its own, a button Space presses: theirs.
        if (t && t !== document.body && !panel.contains(t)) return;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        if (e.key === ' ' && t && t !== panel && t.closest('button, a[href], [role="button"], summary, label')) return;
        const way = e.key === ' ' && e.shiftKey ? -dir : dir;
        if (t && t !== panel && t !== document.body) {
          // Inside the window: its own scrolling goes ahead, the page doesn't move.
          if (!scrollsFurther(t, 0, way)) e.preventDefault();
          return;
        }
        // On the window itself, where opening it puts focus: scroll its content.
        e.preventDefault();
        const sc = Array.from(panel.querySelectorAll<HTMLElement>('*')).find((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY));
        if (!sc) return;
        const step = e.key.startsWith('Arrow') ? 40 : e.key === 'Home' || e.key === 'End' ? sc.scrollHeight : sc.clientHeight * 0.9;
        sc.scrollBy({ top: way * step });
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      // Keep Tab inside the panel.
      // Only what can actually take focus: not hidden, not collapsed.
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )).filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
      if (focusable.length === 0) { e.preventDefault(); return; }
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const el = restoreFocusTo.current as HTMLElement | null;
      if (el && typeof el.focus === 'function' && el.isConnected) el.focus({ preventScroll: true });
    };
  }, [isOpen]);

  if (!isOpen || typeof document === 'undefined') return null;
  return createPortal(
    <div className="fixed inset-0 z-50">
      {/* Overlay: closes on tap. Wheel and swipes over it are stopped by the
          window-wide listeners above. */}
      <div
        ref={overlayRef}
        className="fixed inset-0"
        style={{ background: 'rgba(0, 0, 0, 0.7)', touchAction: 'none' }}
        onClick={onClose}
        aria-hidden="true"
      />
      <div ref={shadowRef} className="fx-grow-shadow" aria-hidden="true" />
      <div ref={layerRef} className={clsx('fixed inset-0 flex justify-center pointer-events-none', sheet ? 'items-end sm:items-center p-0 sm:p-4' : 'items-center p-4')}>
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-label={titleId ? undefined : (ariaLabel || 'Details')}
          tabIndex={-1}
          data-tv-modal={isTV ? '' : undefined}
          data-mh-off=""
          className={clsx(
            'relative w-full flex flex-col max-h-[85dvh] pointer-events-auto outline-none',
            sizeStyles[size],
            'popup-panel rounded-2xl p-0 overflow-hidden overscroll-contain',
            // The bottom padding keeps the last row clear of an iPhone's home
            // bar (0 everywhere without one).
            sheet && 'max-sm:rounded-b-none! max-sm:max-w-none! max-sm:max-h-[92dvh] max-sm:pb-[env(safe-area-inset-bottom)]!'
          )}
          style={{ maxWidth: sizeMaxWidthPx[size] }}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
}

// Confirmation modal
interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  confirmText?: string;
  cancelText?: string;
  variant?: 'danger' | 'warning' | 'default';
  isLoading?: boolean;
  /** v2 only: a short line on how to undo it or where it goes. */
  note?: string;
}

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  variant = 'default',
  isLoading,
  note,
}: ConfirmModalProps) {
  // v2 (Themes → Page design): icon, what happens, buttons that name the
  // thing. Outside an ArrangeProvider this reads as Classic.
  const { design } = usePageDesign();
  const isTV = useIsTV();
  if (design === 'v2' && !isTV) {
    return (
      <Modal isOpen={isOpen} onClose={onClose} ariaLabel={title} size="sm">
        <ConfirmV2Body
          title={title}
          description={description}
          note={note}
          variant={variant}
          confirmText={confirmText}
          cancelText={cancelText}
          isLoading={isLoading}
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </Modal>
    );
  }
  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} size="sm">
      <p className="mb-6" style={{ color: 'var(--color-text-muted)' }}>{description}</p>
      <div className="flex gap-3 justify-end">
        <button
          onClick={onClose}
          disabled={isLoading}
          // TV: the remote starts on the safe choice.
          data-tv-initial={isTV ? '' : undefined}
          className="px-6 py-3 rounded-xl font-medium transition-all duration-300"
          style={{
            background: 'var(--color-surface-hover)',
            color: 'var(--color-text)',
            border: '1px solid var(--color-surface-border)'
          }}
        >
          {cancelText}
        </button>
        <motion.button
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.98 }}
          onClick={onConfirm}
          disabled={isLoading}
          className="px-6 py-3 rounded-xl font-medium transition-all duration-300"
          style={{
            background: variant === 'danger' 
              ? 'var(--color-error)'
              : variant === 'warning'
              ? 'var(--color-warning)'
              : 'var(--color-primary-solid)',
            color: 'white'
          }}
        >
          {isLoading ? (
            <span className="flex items-center gap-2">
              <motion.span
                className="w-4 h-4 border-2 border-current border-t-transparent rounded-full"
                animate={{ rotate: 360 }}
                transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
              />
              Processing...
            </span>
          ) : confirmText}
        </motion.button>
      </div>
    </Modal>
  );
}
