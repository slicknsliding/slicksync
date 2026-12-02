'use client';

// Pages and cards → Next and previous person. On a person's page, a small
// "‹ 2 of 10 ›" pill beside the bell steps to the person before or after in
// the order the Users page last showed them (lib/peopleOrder.ts). On a
// computer ← and → do the same, and resting on an arrow says who is next; on
// a phone a sideways swipe across the page does it, the page following the
// finger. The page slides across to the next person (movement only, nothing
// fades); asked for less motion it just changes. Not on a TV, where the
// remote's arrows move around the page. A page opened from somewhere other
// than Users (no order, or someone not in it) has no pill.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/24/outline';
import { api } from '@/lib/api';
import { useHelperOn } from '@/lib/arrange';
import { fxBuzz, helperOn, stillPlease } from '@/lib/effects';
import { parsePeopleOrder, peopleOrderText, personSlidePending, startPersonSlide, takePersonSlide, finishPersonSlide } from '@/lib/peopleOrder';
import { personNeighbors, swipeAxis, swipeBackGoes } from '@/lib/quickHelpers';

const OUT_MS = 200;
const IN_MS = 260;
// The longest the next page waits out of sight for its person to load.
const WAIT_MS = 1500;
// Touches this close to a side are the phone's (or the installed app's swipe back).
const SIDE = 24;

const noChanges = () => () => {};
const noOrder = () => null;

function pageEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-page-content]');
}

function settle(el: HTMLElement | null, glide: boolean) {
  if (!el) return;
  el.style.transition = glide ? `translate ${IN_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)` : 'none';
  el.style.translate = '';
  el.style.willChange = '';
}

/** Something that already uses a sideways swipe or the arrow keys. */
function ownsSideways(target: Element | null): boolean {
  if (!target?.closest) return true;
  if (target.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="dialog"], [aria-modal="true"], [data-no-swipe], [data-no-edge-swipe]')) return true;
  for (let el: Element | null = target; el && el !== document.body; el = el.parentElement) {
    const h = el as HTMLElement;
    if (h.scrollWidth > h.clientWidth + 1) {
      const ox = getComputedStyle(h).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

export function PeopleNav({ id, readyId }: {
  id: string;
  /** The person the page has finished loading: the new page slides in once it is this one. */
  readyId: string | null | undefined;
}) {
  const on = useHelperOn('nextperson');
  const router = useRouter();
  // The order Users last showed (this tab's copy); none while the page is drawn on the server.
  const saved = useSyncExternalStore(noChanges, peopleOrderText, noOrder);
  const order = useMemo(() => parsePeopleOrder(saved), [saved]);
  const near = useMemo(() => personNeighbors(order?.ids, id), [order, id]);
  const name = (who: string): string | null => order?.names[who] || null;

  // The page that left says which way this one comes in.
  const entering = useRef<1 | -1 | null>(null);
  useEffect(() => { const d = takePersonSlide(); if (d) entering.current = d; }, [id]);
  useEffect(() => {
    const dir = entering.current;
    if (!dir) return;
    const el = pageEl();
    const come = () => {
      entering.current = null;
      if (!el) { finishPersonSlide(); return; }
      el.style.transition = 'none';
      el.style.translate = `${dir * (window.innerWidth + 30)}px 0`;
      void el.offsetWidth;
      settle(el, true);
      window.setTimeout(finishPersonSlide, IN_MS);
    };
    if (readyId === id) { come(); return; }
    const t = window.setTimeout(come, WAIT_MS);
    return () => window.clearTimeout(t);
  }, [readyId, id]);

  // Off to the side, then the next page.
  const go = useCallback((dir: 1 | -1, fromX?: number) => {
    const to = near && (dir === 1 ? near.next : near.prev);
    if (!to) return;
    api.prefetchUser(to);
    const el = pageEl();
    if (!el || stillPlease()) { router.push(`/users/${to}`); return; }
    startPersonSlide(dir);
    el.style.willChange = 'translate';
    if (fromX === undefined) { el.style.transition = 'none'; el.style.translate = '0px 0'; void el.offsetWidth; }
    el.style.transition = `translate ${OUT_MS}ms ease-in`;
    el.style.translate = `${-dir * (window.innerWidth + 30)}px 0`;
    window.setTimeout(() => {
      router.push(`/users/${to}`);
      // A change that never lands (an error) still brings the page home.
      window.setTimeout(() => { if (el.style.translate && personSlidePending()) { finishPersonSlide(); settle(el, false); } }, 4500);
    }, OUT_MS);
  }, [near, router]);

  // ← and → on a computer.
  useEffect(() => {
    if (!on || !near) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (ownsSidewaysKey(e.target as Element | null)) return;
      e.preventDefault();
      go(e.key === 'ArrowRight' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [on, near, go]);

  // A sideways swipe on a phone: the page follows the finger.
  useEffect(() => {
    if (!on || !near) return;
    let mode: '' | 'maybe' | 'drag' = '';
    let x0 = 0, y0 = 0, dx = 0, lastX = 0, lastT = 0, speed = 0, armed = false;
    let el: HTMLElement | null = null;
    let follow = false;
    const start = (e: TouchEvent) => {
      mode = '';
      if (e.touches.length !== 1 || !helperOn('nextperson')) return;
      const t = e.touches[0];
      if (t.clientX < SIDE || t.clientX > window.innerWidth - SIDE) return;
      if (ownsSideways(e.target as Element | null)) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"], [aria-roledescription="sortable"][aria-pressed="true"]')) return;
      mode = 'maybe';
      x0 = lastX = t.clientX; y0 = t.clientY; dx = 0; speed = 0; armed = false; lastT = e.timeStamp;
    };
    const move = (e: TouchEvent) => {
      if (!mode) return;
      const t = e.touches[0];
      const ddx = t.clientX - x0;
      if (mode === 'maybe') {
        const axis = swipeAxis(ddx, t.clientY - y0);
        if (!axis) return;
        if (axis === 'y') { mode = ''; return; }
        mode = 'drag';
        el = pageEl();
        follow = !!el && !stillPlease();
        if (follow && el) { el.style.transition = 'none'; el.style.willChange = 'translate'; }
        const to = ddx < 0 ? near.next : near.prev;
        if (to) api.prefetchUser(to);
      }
      if (e.cancelable) e.preventDefault();
      const can = ddx < 0 ? !!near.next : !!near.prev;
      // Nobody that way: the page gives a little and comes back.
      dx = can ? ddx : ddx * 0.25;
      const dt = e.timeStamp - lastT;
      if (dt > 0) { speed = Math.abs(t.clientX - lastX) / dt; lastX = t.clientX; lastT = e.timeStamp; }
      const now = can && swipeBackGoes(Math.abs(dx), window.innerWidth, 0);
      if (now && !armed) fxBuzz();
      armed = now;
      if (follow && el) el.style.translate = `${dx}px 0`;
    };
    const finish = (cancelled: boolean) => {
      if (mode !== 'drag') { mode = ''; return; }
      mode = '';
      const dir: 1 | -1 = dx < 0 ? 1 : -1;
      const can = dir === 1 ? !!near.next : !!near.prev;
      if (cancelled || !can || !swipeBackGoes(Math.abs(dx), window.innerWidth, speed)) { settle(el, follow); el = null; return; }
      el = null;
      go(dir, follow ? dx : undefined);
    };
    const end = () => finish(false);
    const cancel = () => finish(true);
    const opts = { passive: true } as const;
    window.addEventListener('touchstart', start, opts);
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', end, opts);
    window.addEventListener('touchcancel', cancel, opts);
    return () => {
      window.removeEventListener('touchstart', start);
      window.removeEventListener('touchmove', move);
      window.removeEventListener('touchend', end);
      window.removeEventListener('touchcancel', cancel);
    };
  }, [on, near, go]);

  if (!on || !near) return null;
  const tip = (to: string | null, label: string, key: string) => {
    if (!to) return label;
    const who = name(to);
    return `${label}${who ? `: ${who}` : ''} (${key})`;
  };
  return (
    <div className="people-nav" role="group" aria-label="Next and previous person">
      <button
        type="button"
        disabled={!near.prev}
        onClick={() => go(-1)}
        onPointerEnter={() => near.prev && api.prefetchUser(near.prev)}
        aria-label={near.prev ? `Previous person${name(near.prev) ? `: ${name(near.prev)}` : ''}` : 'No one before'}
        title={tip(near.prev, 'Previous', '←')}
      >
        <ChevronLeftIcon className="w-4 h-4" />
      </button>
      <span className="people-nav-count">{near.index + 1} of {near.total}</span>
      <button
        type="button"
        disabled={!near.next}
        onClick={() => go(1)}
        onPointerEnter={() => near.next && api.prefetchUser(near.next)}
        aria-label={near.next ? `Next person${name(near.next) ? `: ${name(near.next)}` : ''}` : 'No one after'}
        title={tip(near.next, 'Next', '→')}
      >
        <ChevronRightIcon className="w-4 h-4" />
      </button>
    </div>
  );
}

/** The arrow keys belong to whatever is focused when it is a box, a slider, a tab row or a menu. */
function ownsSidewaysKey(target: Element | null): boolean {
  if (!target?.closest) return false;
  return !!target.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="tablist"], [role="tab"], [role="menu"], [role="menuitem"], [role="listbox"], [role="radiogroup"], [role="radio"], [role="dialog"], [aria-modal="true"]')
    || !!document.querySelector('[role="dialog"], [aria-modal="true"]');
}
