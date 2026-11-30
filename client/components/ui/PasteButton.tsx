'use client';

import { useSyncExternalStore, type MouseEvent } from 'react';
import { ClipboardDocumentIcon } from '@heroicons/react/24/outline';
import { useHelperOn } from '@/lib/arrange';
import { toast } from '@/components/ui/Toast';

// Helpers → Paste button in link and key fields: an empty field that takes a
// link or a key gets a Paste button inside it. One press puts in what was
// copied, and the button goes once there is text. It only fills the field -
// nothing is fetched or saved by the button itself; whatever the app does with
// a link or key afterwards is what it already did for one typed in.
//
// Used beside a field, inside its `relative` box:
//   const showPaste = usePasteButton(value);
//   <input ... className={showPaste ? 'pr-24' : ''} />
//   {showPaste && <PasteButton />}
// or, for a plain input in a relative box (the stylesheet makes room):
//   <PasteButton value={value} />

const quiet = () => () => {};

/** Can this browser hand over what was copied? It needs a secure page and the clipboard API. */
export function canReadClipboard(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === true && typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
}

/** Should the field show a Paste button now: the helper is on (never on a TV), the browser can read the clipboard, and the field is empty. */
export function usePasteButton(value: string | undefined | null): boolean {
  const on = useHelperOn('paste');
  const can = useSyncExternalStore(quiet, canReadClipboard, () => false);
  return on && can && !value;
}

/** Puts text into a field the way typing would, so whatever listens to the field hears an ordinary change. */
function fill(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  // Focused, so a field that saves when it loses focus still does.
  field.focus();
}

export function PasteButton({ value, right = 8, onText }: {
  /** The field's text. Given, the button hides itself once there is text (or where pasting is not possible); left out, the caller has decided already. */
  value?: string | null;
  /** How far in from the field's right edge, in pixels (further when something else sits there). */
  right?: number;
  /** Gets the text first; return true when it dealt with it (a link with a key in it, say) and the field is to be left alone. */
  onText?: (text: string) => boolean | void;
}) {
  const show = usePasteButton(value ?? '');
  const paste = async (e: MouseEvent<HTMLButtonElement>) => {
    const field = e.currentTarget.parentElement?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
    if (!field) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) { toast.info('Nothing copied yet'); return; }
      if (onText?.(text) === true) return;
      fill(field, text);
    } catch {
      // Refused or dismissed: the usual way still works.
      toast.info('Couldn’t paste from here', { line: 'Allow pasting for this site, or paste with the keyboard.' });
    }
  };
  if (value !== undefined && !show) return null;
  return (
    <button
      type="button"
      onClick={paste}
      aria-label="Paste what you copied"
      className="paste-btn absolute top-1/2 -translate-y-1/2"
      style={{ right }}
    >
      <ClipboardDocumentIcon className="w-4 h-4" aria-hidden="true" />
      <span>Paste</span>
    </button>
  );
}
