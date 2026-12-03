'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowUpIcon, ChevronLeftIcon } from '@heroicons/react/24/outline';
import { usePathname } from 'next/navigation';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { fxBuzz, helperOn, stillPlease } from '@/lib/effects';
import { swipeBackGoes } from '@/lib/quickHelpers';
import { pullRefreshList } from '@/lib/listRefresh';

/**
 * Back to top: a round button that slides in at the bottom corner once a page
 * is scrolled well down, and takes it back to the top. Hidden completely
 * until then (not just moved off the edge), so nothing sits in the corner of
 * a page that hasn't been scrolled.
 */
export function BackToTop() {
  const isTV = useIsTV();
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (isTV) return;
    let frame = 0;
    const check = () => { frame = 0; setShow(window.scrollY > window.innerHeight * 1.5); };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(check); };
    window.addEventListener('scroll', onScroll, { passive: true });
    check();
    return () => { window.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); };
  }, [isTV]);
  if (isTV) return null;
  return (
    <button
      type="button"
      // `fixed` by name as well: on touch screens a rule that enlarges icon buttons'
      // tap areas makes them position:relative unless they carry that class.
      className={`to-top fixed${show ? ' show' : ''}`}
      aria-label="Back to top"
      aria-hidden={!show}
      tabIndex={show ? 0 : -1}
      onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
    >
      <ArrowUpIcon className="w-5 h-5" />
    </button>
  );
}

// How far the mark has to come down before letting go refreshes.
const LINE = 70;

/**
 * Pull down to refresh, for touch screens (the installed app has no reload
 * button): pulled from the very top of a page, the SlickSync mark comes down
 * with the finger, turning; let go past the line and the page reloads (or, with
 * Lists refresh when you come back, the list's data is fetched again). It
 * leaves alone anything that scrolls by itself, open windows and menus,
 * sideways swipes and drags.
 */
export function PullRefresh() {
  const isTV = useIsTV();
  const mark = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isTV || typeof window === 'undefined' || !('ontouchstart' in window)) return;
    const el = mark.current;
    if (!el) return;
    const root = document.documentElement;
    // The browser's own pull-to-refresh (Chrome on Android) would run as well.
    root.setAttribute('data-pull', '');
    let y0 = 0, x0 = 0, on = false, pull = 0, busy = false;
    const badge = el.firstElementChild as HTMLElement;
    const place = (p: number, moving: boolean) => {
      el.style.transition = moving ? 'none' : '';
      el.style.transform = `translate(-50%, ${Math.min(p - 56, 22)}px)`;
      badge.style.rotate = `${p * 3}deg`;
      el.classList.toggle('armed', p >= LINE);
    };
    const start = (e: TouchEvent) => {
      on = false;
      if (busy || e.touches.length !== 1 || window.scrollY > 0) return;
      const t = e.target as Element | null;
      if (!t?.closest || t.closest('[role="dialog"], [role="menu"], .popup-panel, input, textarea, select, [aria-roledescription="sortable"], [data-no-pull]')) return;
      // Something under the finger that is itself scrolled down: that scrolls first.
      for (let a: Element | null = t; a && a !== document.body; a = a.parentElement) {
        if (a.scrollTop > 0) return;
      }
      if (document.querySelector('[aria-roledescription="sortable"][aria-pressed="true"]')) return;
      on = true; pull = 0;
      y0 = e.touches[0].clientY; x0 = e.touches[0].clientX;
    };
    const move = (e: TouchEvent) => {
      if (!on) return;
      const dy = e.touches[0].clientY - y0;
      const dx = e.touches[0].clientX - x0;
      if (dy <= 0 || (pull === 0 && Math.abs(dx) > Math.abs(dy)) || window.scrollY > 0) { on = pull > 0 && dy > 0; if (!on) place(0, false); return; }
      const was = pull;
      pull = dy * 0.5;
      // Effects → Vibrate: a tiny buzz the moment the pull is far enough.
      if (was < LINE && pull >= LINE) fxBuzz();
      place(pull, true);
    };
    const end = () => {
      if (!on) return;
      on = false;
      if (pull < LINE) { pull = 0; place(0, false); return; }
      busy = true;
      el.style.transition = '';
      el.style.transform = 'translate(-50%, 14px)';
      el.classList.add('spin');
      // Lists refresh when you come back: a list page refetches its own data and
      // the mark spins until it is in; anything else (or a failed fetch) reloads the app.
      const reload = () => window.location.reload();
      const settleMark = () => {
        el.style.transform = '';
        el.classList.remove('spin');
        place(0, false);
        pull = 0; busy = false;
      };
      const began = Date.now();
      pullRefreshList().then((ok) => {
        if (!ok) { window.setTimeout(reload, Math.max(0, 350 - (Date.now() - began))); return; }
        // Spin long enough to be seen, even when the data came back at once.
        window.setTimeout(settleMark, Math.max(0, 600 - (Date.now() - began)));
      }, () => reload());
    };
    // Heard on the way down (capture): parts of some pages keep their touches
    // to themselves, and the pull has to work wherever the finger lands.
    const opts = { passive: true, capture: true } as const;
    window.addEventListener('touchstart', start, opts);
    window.addEventListener('touchmove', move, opts);
    window.addEventListener('touchend', end, opts);
    // A pull the phone itself interrupted is put back, never acted on.
    const cancel = () => { if (!on) return; on = false; pull = 0; place(0, false); };
    window.addEventListener('touchcancel', cancel, opts);
    return () => {
      root.removeAttribute('data-pull');
      window.removeEventListener('touchstart', start, opts);
      window.removeEventListener('touchmove', move, opts);
      window.removeEventListener('touchend', end, opts);
      window.removeEventListener('touchcancel', cancel, opts);
    };
  }, [isTV]);
  if (isTV) return null;
  return (
    <div ref={mark} className="pull-mark" aria-hidden="true">
      <span className="pull-badge">
        <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
          <g fill="none" stroke="#ffffff" strokeWidth={18} strokeLinecap="round">
            <rect x="30" y="65" width="90" height="50" rx="25" transform="rotate(-35 75 90)" />
            <rect x="80" y="85" width="90" height="50" rx="25" transform="rotate(-35 125 110)" />
          </g>
        </svg>
      </span>
    </div>
  );
}

// How close to the left edge a swipe back has to start.
const EDGE = 20;

/**
 * Pages and cards → Swipe from the edge to go back. Only in the installed app
 * on iPhone, which has no Back of its own: Safari and Android phones have the
 * phone's own back swipe, so this stays out of their way. It starts only at
 * the very left edge (swiping a card left for its actions is untouched). The
 * page follows the finger - the top bar stays, the way an iPhone app's does -
 * and a back arrow fills in at the edge; let go past a third of the way, or
 * flick, and it goes back, sooner and it settles. With a window open the swipe
 * is Back for that window (Back closes the open window), so nothing slides.
 * Asked for less motion, nothing follows the finger: letting go past a third
 * goes back at once.
 */
export function EdgeSwipeBack() {
  const isTV = useIsTV();
  const pathname = usePathname();
  const arrowRef = useRef<HTMLDivElement>(null);
  // The page that slid away to go back, until the page before is in.
  const leaving = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = leaving.current;
    if (!el) return;
    leaving.current = null;
    el.style.transition = 'none';
    el.style.translate = '';
    el.style.willChange = '';
  }, [pathname]);

  useEffect(() => {
    if (isTV || typeof window === 'undefined') return;
    const nav = navigator as Navigator & { standalone?: boolean };
    const installed = nav.standalone === true || !!window.matchMedia?.('(display-mode: standalone)').matches;
    if (!/iPhone|iPod/.test(nav.userAgent) || !installed) return;
    const arrow = arrowRef.current;
    if (!arrow) return;
    let mode: '' | 'maybe' | 'drag' = '';
    let x0 = 0, y0 = 0, dx = 0, lastX = 0, lastT = 0, speed = 0, armed = false;
    let page: HTMLElement | null = null;
    let follow = false;
    const home = (el: HTMLElement | null, glide: boolean) => {
      if (!el) return;
      el.style.transition = glide ? 'translate 0.22s ease-out' : 'none';
      el.style.translate = '';
      el.style.willChange = '';
    };
    const showArrow = (p: number) => {
      arrow.style.opacity = String(Math.min(1, p * 1.5));
      arrow.style.scale = String(0.6 + Math.min(1, p) * 0.4);
      arrow.classList.toggle('armed', p >= 1);
    };
    const start = (e: TouchEvent) => {
      mode = '';
      if (e.touches.length !== 1 || !helperOn('swipe')) return;
      const t = e.touches[0];
      if (t.clientX > EDGE) return;
      const target = e.target as Element | null;
      if (target?.closest?.('input, textarea, select, [data-no-edge-swipe]')) return;
      if (document.querySelector('[aria-roledescription="sortable"][aria-pressed="true"]')) return;
      mode = 'maybe';
      x0 = t.clientX; y0 = t.clientY; dx = 0; speed = 0; armed = false;
      lastX = x0; lastT = e.timeStamp;
    };
    const move = (e: TouchEvent) => {
      if (!mode) return;
      const t = e.touches[0];
      const ddx = t.clientX - x0;
      const ddy = t.clientY - y0;
      if (mode === 'maybe') {
        // Up or down first: the page scrolls as usual.
        if (Math.abs(ddy) > 10 && Math.abs(ddy) >= ddx) { mode = ''; return; }
        if (ddx < 10) return;
        mode = 'drag';
        const windowOpen = !!document.querySelector('[role="dialog"], [aria-modal="true"]');
        page = windowOpen ? null : document.querySelector<HTMLElement>('[data-page-content]');
        follow = !!page && !stillPlease();
        if (follow && page) { page.style.transition = 'none'; page.style.willChange = 'translate'; }
        arrow.style.transition = 'none';
      }
      // The swipe has the finger now: the page doesn't scroll under it.
      if (e.cancelable) e.preventDefault();
      dx = Math.max(0, ddx);
      const dt = e.timeStamp - lastT;
      if (dt > 0) { speed = (t.clientX - lastX) / dt; lastX = t.clientX; lastT = e.timeStamp; }
      const p = dx / (window.innerWidth / 3);
      // Effects → Vibrate: a tiny buzz the moment letting go would go back.
      if (!armed && p >= 1) fxBuzz();
      armed = p >= 1;
      if (follow && page) page.style.translate = `${dx}px 0`;
      showArrow(p);
    };
    const finish = (cancelled: boolean) => {
      if (mode !== 'drag') { mode = ''; return; }
      mode = '';
      arrow.style.transition = '';
      showArrow(0);
      arrow.style.opacity = '0';
      const el = page;
      page = null;
      if (cancelled || !swipeBackGoes(dx, window.innerWidth, speed) || window.history.length < 2) { home(el, follow); return; }
      if (!follow || !el) { window.history.back(); return; }
      // Off it goes to the right, then Back; the page before comes in where it was.
      el.style.transition = 'translate 0.2s ease-in';
      el.style.translate = `${window.innerWidth + 30}px 0`;
      leaving.current = el;
      window.setTimeout(() => {
        window.history.back();
        // A Back that changes no page (a closed window's leftover) still brings it home.
        window.setTimeout(() => { if (leaving.current === el) { leaving.current = null; home(el, false); } }, 700);
      }, 200);
    };
    const end = () => finish(false);
    const cancel = () => finish(true);
    const opts = { passive: true, capture: true } as const;
    const moveOpts = { passive: false, capture: true } as const;
    window.addEventListener('touchstart', start, opts);
    window.addEventListener('touchmove', move, moveOpts);
    window.addEventListener('touchend', end, opts);
    window.addEventListener('touchcancel', cancel, opts);
    return () => {
      window.removeEventListener('touchstart', start, opts);
      window.removeEventListener('touchmove', move, moveOpts);
      window.removeEventListener('touchend', end, opts);
      window.removeEventListener('touchcancel', cancel, opts);
      home(page, false);
    };
  }, [isTV]);
  if (isTV) return null;
  return (
    <div ref={arrowRef} className="edge-back" aria-hidden="true">
      <ChevronLeftIcon className="w-5 h-5" />
    </div>
  );
}
