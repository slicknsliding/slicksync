// Ctrl+Enter (Cmd+Enter on a Mac) saves the open window: the rules, apart from
// the key listener (components/ui/QuickTouches) so they can be tested.
//
// A window opts in by marking its save or create button (or its form) with
// data-save-window. Nothing is ever guessed: a window whose main button is
// Delete, Remove or Reset simply isn't marked, and does nothing.
//
// No imports: tests load it directly.

/** The shape of what is pressed, so a test can stand in for a page element. */
export interface SaveTargetLike {
  tagName: string;
  disabled?: boolean;
  getAttribute(name: string): string | null;
  getClientRects?(): ArrayLike<unknown>;
  requestSubmit?(): void;
  click(): void;
}

/** Is this the key for it: Enter with Ctrl or Cmd, and nothing else held. */
export function isSaveKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing?: boolean; defaultPrevented?: boolean }): boolean {
  return e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !e.isComposing && !e.defaultPrevented;
}

/**
 * Press the window's save. `marked` is what the window marked; exactly one
 * showing is pressed, a form is submitted, a disabled button stays unpressed.
 * Returns whether anything was pressed.
 */
export function pressSave(marked: SaveTargetLike[]): boolean {
  const shown = marked.filter((el) => !el.getClientRects || el.getClientRects().length > 0);
  if (shown.length !== 1) return false;
  const el = shown[0];
  if (el.tagName === 'FORM') {
    if (!el.requestSubmit) return false;
    el.requestSubmit();
    return true;
  }
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
  el.click();
  return true;
}
