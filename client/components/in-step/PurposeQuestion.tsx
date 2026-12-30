'use client';

// The one question on the first visit: what SlickSync is for here. Asked only
// while nobody is signed in to anything and no answer is saved; the answer
// sets the menu and the first page (lib/arrange usePurpose), and Settings
// changes it.

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { createPortal } from 'react-dom';
import { api } from '@/lib/api';
import { APPS } from '@/lib/appNames';
import { IN_STEP_PAGE, useArrangement, usePurpose } from '@/lib/arrange';
import type { Purpose } from '@/lib/arrange-core';

const LETTERS = [['A', '#8b7ec8'], ['M', '#4fb3a5'], ['K', '#d0935a']];

export function PurposeQuestion() {
  const router = useRouter();
  const { loaded } = useArrangement();
  const { purpose, setPurpose } = usePurpose();
  const [empty, setEmpty] = useState(false);
  const [closed, setClosed] = useState(false);
  const firstRef = useRef<HTMLButtonElement>(null);
  const unanswered = loaded && !purpose;

  useEffect(() => {
    if (!unanswered) return;
    let gone = false;
    // The count is enough, and the top bar already asks for it. A new account has no
    // API key yet and that request is refused, so the list itself is the fallback.
    api.getAccountStats()
      .then((stats) => { if (!gone) setEmpty(stats.totalUsers === 0); })
      .catch(() => api.getUsers().then((users) => { if (!gone) setEmpty(Array.isArray(users) && users.length === 0); }).catch(() => {}));
    return () => { gone = true; };
  }, [unanswered]);

  const open = unanswered && empty && !closed;
  useEffect(() => {
    if (!open) return;
    firstRef.current?.focus({ preventScroll: true });
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = 'hidden';
    // Not now: asked again on the next visit.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setClosed(true); };
    window.addEventListener('keydown', onKey);
    return () => { html.style.overflow = before; window.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!open) return null;
  const pick = (p: Purpose) => {
    setPurpose(p);
    if (p === 'in-step') router.push(IN_STEP_PAGE);
  };
  const tile = 'mt-2.5 w-full flex items-center gap-4 rounded-2xl p-4 text-left bg-surface-hover border border-transparent hover:border-primary transition-colors';

  return createPortal(
    <div className="fixed inset-0 z-[101] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="purpose-title" className="w-full max-w-[520px] max-h-full overflow-y-auto rounded-[20px] bg-surface border border-default">
        <div className="h-1" style={{ background: 'linear-gradient(90deg, var(--color-primary), var(--color-secondary))' }} />
        <div className="p-6">
          <h2 id="purpose-title" className="mb-3 text-balance text-center font-display text-[21px] font-bold text-default">What do you want SlickSync for?</h2>
          <button ref={firstRef} type="button" onClick={() => pick('in-step')} className={tile}>
            <span className="flex w-[92px] shrink-0 justify-center" aria-hidden>
              {(['stremio', 'nuvio', 'jellyfin'] as const).map((a, i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img key={a} src={APPS[a].logo} alt="" className={`relative h-9 w-9 rounded-[10px] bg-surface object-contain p-[3px] ${i ? '-ml-2' : ''}`} style={{ zIndex: 9 - i }} />
              ))}
            </span>
            <span className="min-w-0">
              <b className="block text-base text-default">Keep my apps in step</b>
              <span className="text-[13.5px] text-muted">What I watch in one shows up in the others</span>
            </span>
          </button>
          <button type="button" onClick={() => pick('household')} className={tile}>
            <span className="flex w-[92px] shrink-0 justify-center" aria-hidden>
              {LETTERS.map(([l, c], i) => (
                <span key={l} className={`flex h-10 w-10 items-center justify-center rounded-full text-[13px] font-bold ${i ? '-ml-2.5' : ''}`} style={{ background: c, color: '#0d1017', border: '3px solid var(--color-surface)' }}>{l}</span>
              ))}
            </span>
            <span className="min-w-0">
              <b className="block text-base text-default">Run a household</b>
              <span className="text-[13.5px] text-muted">People, addons, lists, limits and the rest</span>
            </span>
          </button>
          <p className="mt-3.5 text-center text-[12.5px] text-subtle">You can switch any time in Settings</p>
        </div>
      </div>
    </div>,
    document.body,
  );
}
