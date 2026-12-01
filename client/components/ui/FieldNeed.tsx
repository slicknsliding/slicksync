'use client';

// Pages and cards → Go to the field that needs fixing, for plain boxes (the
// Input component has its own `error`). Something that can't be saved because
// a box is empty points at that box: it comes into view, the cursor goes in,
// and the message shows right under it rather than in a toast. Switched off,
// `point` says so and the caller shows its toast, as before.
//
//   const need = useFieldNeed<'email' | 'password'>();
//   <input ref={need.bind('email')} ... />
//   <FieldNeed need={need} at="email" />
//   if (!email) { if (!need.point('email', 'Email is needed')) toast.error('…'); return; }

import { useCallback, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useFirstFieldOn } from '@/lib/arrange';
import { fxWrong, goToField } from '@/lib/effects';

export interface FieldNeedState<K extends string> {
  /** Points at a box. False when switched off or the box isn't drawn: the caller shows its own message. */
  point: (at: K, text: string) => boolean;
  /** For a box's ref. */
  bind: (at: K) => (el: HTMLElement | null) => void;
  /** The message under this box, if it is the one that needs fixing. */
  textAt: (at: K) => string | undefined;
  clear: () => void;
  /** Marks this form's message on the page, for the drop-in as it shows. */
  key: string;
}

export function useFieldNeed<K extends string>(): FieldNeedState<K> {
  const on = useFirstFieldOn();
  const [need, setNeed] = useState<{ at: K; text: string } | null>(null);
  const boxes = useRef<Partial<Record<K, HTMLElement | null>>>({});
  const key = useId();

  const point = useCallback((at: K, text: string): boolean => {
    const box = boxes.current[at];
    if (!on || !box) return false;
    // Drawn at once, so the cursor goes in while the press that asked still
    // counts: a phone only opens its keyboard then.
    flushSync(() => setNeed({ at, text }));
    if (!goToField(box)) { setNeed(null); return false; }
    fxWrong(box, document.querySelector<HTMLElement>(`[data-field-need="${CSS.escape(key)}"]`));
    // Typing in it is fixing it.
    box.addEventListener('input', () => setNeed((n) => (n && n.at === at ? null : n)), { once: true });
    return true;
  }, [on, key]);

  const bind = useCallback((at: K) => (el: HTMLElement | null) => { boxes.current[at] = el; }, []);

  const textAt = useCallback((at: K) => (need && need.at === at ? need.text : undefined), [need]);
  const clear = useCallback(() => setNeed(null), []);
  return { point, bind, textAt, clear, key };
}

/** The message under a box, while it is the one that needs fixing. */
export function FieldNeed<K extends string>({ need, at }: { need: FieldNeedState<K>; at: K }) {
  const text = need.textAt(at);
  if (!text) return null;
  return <p data-field-need={need.key} className="mt-2 text-sm text-error" role="alert">{text}</p>;
}
