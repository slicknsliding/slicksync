'use client';

// Pages and cards → Recent searches. While a page's search box is empty and
// has focus, the last few things searched there show as pills in a small
// panel under it; a tap (or the arrow keys and Enter) searches one again, and
// Clear empties the list. Kept in this browser only (lib/recentSearches).
//
// The box keeps focus the whole time, so the keyboard stays up on a phone and
// typing simply carries on: pressing the panel never takes focus, and the
// pills are reached from the box with the arrow keys rather than Tab.
//
// A search is kept on Enter, when the box loses focus, and after a short pause
// in typing; a pause mid-word that the typing then carries on from is replaced
// rather than kept beside it. Off on a TV (useHelperOn), where nobody types.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ClockIcon } from '@heroicons/react/24/outline';
import { useHelperOn } from '@/lib/arrange';
import { usePopEffect } from '@/lib/effects';
import { RECENT_MIN, loadRecent, saveRecent, withRecent } from '@/lib/recentSearches';

/** How long typing has to rest before what is in the box counts as a search. */
const PAUSE_MS = 1500;

/** Types into the box the way a person would, so whatever listens hears an ordinary change. */
function typeInto(el: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

export function RecentSearches({ inputRef, page, value }: {
  /** The search box. */
  inputRef: RefObject<HTMLInputElement | null>;
  /** Which page's list: each page keeps its own. */
  page: string;
  /** What is in the box now. */
  value: string;
}) {
  const on = useHelperOn('recent');
  const [list, setList] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  // Escape puts it away until the box is next focused or typed in.
  const [dismissed, setDismissed] = useState(false);
  const [hot, setHot] = useState(-1);
  // What this stretch of typing has saved so far, so carrying on replaces it.
  const typed = useRef<string | null>(null);
  // A press on the panel is under way: the box losing focus then is not leaving.
  const pressing = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number; tail: number } | null>(null);
  const id = useId();

  const empty = !value;
  const showing = on && focused && empty && !dismissed && list.length > 0;

  const remember = useCallback((q: string) => {
    const words = q.trim().replace(/\s+/g, ' ');
    if (words.length < RECENT_MIN) return;
    const next = withRecent(loadRecent(page), words, typed.current);
    typed.current = words;
    saveRecent(page, next);
    setList(next);
  }, [page]);

  // A rest in typing keeps the search; emptying the box starts a new one.
  useEffect(() => {
    if (!value) { typed.current = null; return; }
    if (!on || !focused || value.trim().length < RECENT_MIN) return;
    const t = setTimeout(() => remember(value), PAUSE_MS);
    return () => clearTimeout(t);
  }, [value, focused, on, remember]);

  // The pill the arrow keys are on, while the panel shows.
  const hotNow = showing ? hot : -1;

  const pick = useCallback((q: string) => {
    const el = inputRef.current;
    if (!el) return;
    typed.current = null;
    typeInto(el, q);
    remember(q);
    setHot(-1);
    el.focus({ preventScroll: true });
  }, [inputRef, remember]);

  // The box's own focus and keys. Read through a ref so the listeners go on once.
  const latest = useRef({ showing, hot: hotNow, list, pick, remember });
  useEffect(() => { latest.current = { showing, hot: hotNow, list, pick, remember }; });
  useEffect(() => {
    const el = inputRef.current;
    if (!el || !on) return;
    const focus = () => {
      typed.current = null;
      setList(loadRecent(page));
      setDismissed(false);
      setHot(-1);
      setFocused(true);
    };
    // Typing brings it back after Escape (once the box is empty again).
    const input = () => { setDismissed(false); setHot(-1); };
    const blur = () => {
      if (pressing.current) return;
      latest.current.remember(el.value);
      setFocused(false);
    };
    const key = (e: KeyboardEvent) => {
      const s = latest.current;
      if (e.isComposing) return;
      if (!s.showing) {
        if (e.key === 'Enter') s.remember(el.value);
        // Put away with Escape: the arrow brings it back.
        else if (e.key === 'ArrowDown' && !el.value && s.list.length) { e.preventDefault(); setDismissed(false); setHot(0); }
        return;
      }
      const n = s.list.length;
      const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
      // Kept from the page's own handlers: these keys belong to the panel while it shows.
      if (step) {
        e.preventDefault();
        e.stopPropagation();
        setHot(s.hot < 0 ? (step > 0 ? 0 : n - 1) : (s.hot + step + n) % n);
      } else if (e.key === 'Enter' && s.hot >= 0) {
        e.preventDefault();
        e.stopPropagation();
        s.pick(s.list[s.hot]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(true);
      }
    };
    el.addEventListener('focus', focus);
    el.addEventListener('blur', blur);
    el.addEventListener('keydown', key);
    el.addEventListener('input', input);
    // Already in the box when this turned on (or mounted).
    if (document.activeElement === el) focus();
    return () => {
      el.removeEventListener('focus', focus);
      el.removeEventListener('blur', blur);
      el.removeEventListener('keydown', key);
      el.removeEventListener('input', input);
    };
  }, [inputRef, on, page]);

  // A screen reader hears which pill the arrows are on.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (hotNow >= 0) el.setAttribute('aria-activedescendant', `${id}-${hotNow}`);
    else el.removeAttribute('aria-activedescendant');
  }, [inputRef, hotNow, id]);

  // Under the box, lined up with its left edge, kept whole on screen; it
  // follows the box while the page scrolls and the bars above it slide.
  const fit = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const box = (el.closest('label') || el).getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const width = Math.min(vw - 24, 340, Math.max(260, box.width));
    const left = Math.max(12, Math.min(box.left, vw - width - 12));
    const tail = Math.max(14, Math.min(box.left + 18 - left, width - 28));
    const top = box.bottom + 10;
    setPlace((p) => (p && p.left === left && p.top === top && p.width === width && p.tail === tail ? p : { left, top, width, tail }));
  }, [inputRef]);
  useLayoutEffect(() => { if (showing) fit(); }, [showing, fit]);
  useEffect(() => {
    if (!showing) return;
    let frame = 0;
    let until = 0;
    // A scroll can set sticky bars gliding for a moment after it: follow until they settle.
    const follow = () => {
      until = performance.now() + 320;
      if (frame) return;
      const run = () => {
        fit();
        frame = performance.now() < until ? requestAnimationFrame(run) : 0;
      };
      frame = requestAnimationFrame(run);
    };
    window.addEventListener('scroll', follow, { capture: true, passive: true });
    window.addEventListener('resize', follow);
    window.visualViewport?.addEventListener('resize', follow);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', follow, { capture: true });
      window.removeEventListener('resize', follow);
      window.visualViewport?.removeEventListener('resize', follow);
    };
  }, [showing, fit]);

  usePopEffect(panelRef, showing && !!place, place ? `${place.tail + 7}px 0%` : undefined);

  if (!showing || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={panelRef}
      data-recent-searches
      className="popup-panel recent-searches fixed z-[10000] rounded-2xl px-3 pt-2.5 pb-3"
      style={{ left: place?.left ?? -9999, top: place?.top ?? -9999, width: place?.width, visibility: place ? 'visible' : 'hidden' }}
      // Pressing anywhere on it leaves focus in the box.
      // It is drawn elsewhere on the page but sits inside the box's own parts, so its presses stop here.
      onPointerDown={(e) => { pressing.current = true; e.preventDefault(); e.stopPropagation(); }}
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onClick={(e) => e.stopPropagation()}
      onPointerUp={() => {
        // A browser that moved focus anyway gets it put back, so a press elsewhere still closes it.
        if (document.activeElement !== inputRef.current) inputRef.current?.focus({ preventScroll: true });
        setTimeout(() => { pressing.current = false; }, 0);
      }}
      onPointerCancel={() => { pressing.current = false; }}
    >
      <span
        aria-hidden
        className="popup-caret absolute w-3 h-3 bg-surface pointer-events-none"
        style={{ left: place?.tail ?? 14, top: -7, borderLeftWidth: 1, borderTopWidth: 1, transform: 'rotate(45deg)' }}
      />
      <div className="flex items-center justify-between gap-3 mb-2 text-xs text-muted">
        <span id={`${id}-label`}>Recent searches</span>
        <button
          type="button"
          tabIndex={-1}
          onClick={() => { saveRecent(page, []); setList([]); inputRef.current?.focus({ preventScroll: true }); }}
          className="underline underline-offset-2 hover:text-default"
        >
          Clear
        </button>
      </div>
      <div role="listbox" aria-labelledby={`${id}-label`} className="flex flex-wrap gap-1.5">
        {list.map((q, i) => (
          <button
            key={q}
            id={`${id}-${i}`}
            type="button"
            role="option"
            aria-selected={hotNow === i}
            tabIndex={-1}
            data-hot={hotNow === i ? '' : undefined}
            onClick={() => pick(q)}
            className="recent-pill"
          >
            <ClockIcon className="w-3.5 h-3.5 shrink-0" aria-hidden />
            <span className="truncate">{q}</span>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}
