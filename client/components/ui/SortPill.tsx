'use client';

// The "Sort Your order ▾" pill and its list, shared by Discover and Users. The
// chosen row carries a check. `phone` says what the pill does below 640px:
// 'wide' fills its row (Discover), 'icon' becomes a 40x40 arrows square (Users).
// On a TV the remote reaches the pill, and the list opens as an anchored popup
// whose rows the remote moves between.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowsUpDownIcon, CheckIcon, ChevronDownIcon } from '@heroicons/react/24/outline';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { TVFocusable } from '@/components/tv/TVFocusable';

export interface SortOption { key: string; label: string; /** Small grey words after the label. */ hint?: string }

const panelStyle: React.CSSProperties = { background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', boxShadow: '0 24px 60px rgba(0,0,0,0.5)' };

export function SortPill({ options, value, onChange, phone = 'wide', tv = false }: {
  options: SortOption[];
  value: string;
  onChange: (key: string) => void;
  phone?: 'wide' | 'icon';
  tv?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const label = options.find((o) => o.key === value)?.label ?? '';

  // The list is never taller than what is left of the screen.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!open || tv || !el) return;
    el.style.maxHeight = `${Math.max(220, window.innerHeight - el.getBoundingClientRect().top - 16)}px`;
  }, [open, tv]);
  useEffect(() => {
    if (!open || tv) return;
    const onDown = (e: PointerEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, tv]);

  const pick = (key: string) => { onChange(key); setOpen(false); };
  const toggle = () => setOpen((o) => !o);

  const pillClass = phone === 'icon'
    ? 'w-10 h-10 sm:w-auto sm:h-9 justify-center sm:justify-start sm:px-3 rounded-xl sm:rounded-[10px] text-sm font-medium text-default inline-flex items-center gap-1.5'
    : 'w-full h-10 sm:h-9 px-3.5 sm:px-3 rounded-xl sm:rounded-[10px] text-sm font-medium text-default inline-flex items-center justify-between sm:justify-start gap-1.5';
  const pill = (
    <button
      ref={pillRef}
      type="button"
      onClick={toggle}
      aria-expanded={open}
      aria-haspopup="menu"
      aria-label={`Sort: ${label}`}
      className={pillClass}
      style={{ background: 'var(--color-surface-hover)' }}
    >
      {phone === 'icon' && <ArrowsUpDownIcon className="w-5 h-5 sm:hidden" />}
      <span className={phone === 'icon' ? 'hidden sm:inline' : undefined}><span className="text-muted">Sort</span> {label}</span>
      <ChevronDownIcon className={phone === 'icon' ? 'w-3.5 h-3.5 hidden sm:block' : 'w-3.5 h-3.5'} />
    </button>
  );

  const row = (o: SortOption) => {
    const on = value === o.key;
    return (
      <button
        key={o.key}
        type="button"
        role="menuitemradio"
        aria-checked={on}
        onClick={() => pick(o.key)}
        data-mh-item=""
        data-tv-initial={on ? '' : undefined}
        className={on ? 'w-full h-10 px-3 rounded-lg text-sm text-left flex items-center justify-between text-default' : 'w-full h-10 px-3 rounded-lg text-sm text-left flex items-center justify-between text-muted hover:text-default hover:bg-surface-hover'}
      >
        <span>{o.label}{o.hint && <span className="text-xs text-muted"> ({o.hint})</span>}</span>
        {on && <CheckIcon className="w-4 h-4" style={{ color: 'var(--color-primary)' }} />}
      </button>
    );
  };

  // TV: a real popup, so the remote moves between the rows and Back closes it.
  if (tv) {
    return (
      <div ref={boxRef}>
        <TVFocusable onEnterPress={toggle}>{pill}</TVFocusable>
        {open && (
          <AnchoredPopup anchorRef={pillRef} onClose={() => setOpen(false)} width={240} align="end" label="Sort" caret closeButton={false} remote>
            <div role="menu" aria-label="Sort">{options.map(row)}</div>
          </AnchoredPopup>
        )}
      </div>
    );
  }

  return (
    <div ref={boxRef} className={phone === 'icon' ? 'relative' : 'flex-1 sm:flex-none sm:relative'}>
      {pill}
      {open && (
        <div
          ref={panelRef}
          data-mh-root=""
          role="menu"
          aria-label="Sort"
          className={phone === 'icon'
            ? 'absolute right-0 top-full mt-2 z-30 w-56 sm:w-52 p-1.5 rounded-2xl overflow-y-auto'
            : 'absolute left-0 right-0 sm:left-auto sm:right-0 top-full mt-2 z-30 sm:w-52 p-1.5 rounded-2xl overflow-y-auto'}
          style={panelStyle}
        >
          {options.map(row)}
        </div>
      )}
    </div>
  );
}
