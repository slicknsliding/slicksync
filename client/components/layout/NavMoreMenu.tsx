'use client';

// "More" at the end of the top bar: the pages someone hid from their menu
// (Themes → Layout → Arrange the menu). Opens below the pill, outside the
// nav row's scroll box so it isn't clipped.

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { EllipsisHorizontalIcon } from '@heroicons/react/24/outline';
import type { MenuItem } from '@/lib/adminMenu';

export function NavMoreMenu({ items, isActive, onNavigate, compact, tight, words }: {
  items: MenuItem[];
  isActive: (href: string) => boolean;
  onNavigate?: () => void;
  compact?: boolean;
  /** The one-row bar's narrower pills. */
  tight?: boolean;
  /** Without the icon, beside pills that have none. */
  words?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anyActive = items.some((i) => !i.onSelect && isActive(i.href));

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const width = 220;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPos({ top: Math.round(r.bottom + 6), left: Math.round(Math.min(Math.max(8, r.left), window.innerWidth - width - 8)) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { close(); btnRef.current?.focus(); } };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    // Scrolling moves the menu with its button; it closes only once the
    // button has left the screen.
    const follow = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r || r.bottom < 0 || r.top > window.innerHeight) { close(); return; }
      setPos({ top: Math.round(r.bottom + 6), left: Math.round(Math.min(Math.max(8, r.left), window.innerWidth - 220 - 8)) });
    };
    window.addEventListener('scroll', follow, { passive: true });
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', follow);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (items.length === 0) return null;
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`${compact ? 'nav-item-hover-pill flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full whitespace-nowrap' : `nav-item-hover-pill flex items-center gap-1.5 text-sm font-semibold ${tight ? 'px-3' : 'px-4'} py-2 rounded-full whitespace-nowrap`} ${anyActive ? 'nebula-link-on' : 'text-muted'}`}
      >
        {!words && <EllipsisHorizontalIcon className="w-4 h-4 shrink-0" />}
        More
      </button>
      {open && pos && createPortal(
        <div ref={menuRef} role="menu" className="arrange-menu" style={{ position: 'fixed', top: pos.top, left: pos.left, right: 'auto', width: 220, zIndex: 60, maxHeight: `calc(100dvh - ${pos.top + 12}px)`, overflowY: 'auto' }}>
          {items.map((i) => {
            const Icon = i.icon;
            if (i.onSelect) return (
              <button key={i.label} type="button" role="menuitem" className="arrange-menu-item" onClick={() => { setOpen(false); i.onSelect?.(); }}>
                <Icon className="w-4 h-4" />
                {i.label}
              </button>
            );
            return (
              <Link
                key={i.href}
                href={i.href}
                role="menuitem"
                onClick={() => { setOpen(false); onNavigate?.(); }}
                aria-current={isActive(i.href) ? 'page' : undefined}
                className={`arrange-menu-item ${isActive(i.href) ? 'font-semibold' : ''}`}
              >
                <Icon className="w-4 h-4" />
                {i.label}
              </Link>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}
