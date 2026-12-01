'use client';

import { forwardRef, useRef, useState, InputHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import { MagnifyingGlassIcon, EyeIcon, EyeSlashIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { useWrongEntry } from '@/lib/effects';
import { useHelperOn } from '@/lib/arrange';
import { PasteButton, usePasteButton } from '@/components/ui/PasteButton';
import { RecentSearches } from '@/components/ui/RecentSearches';

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  label?: string;
  error?: string;
  hint?: string;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  size?: 'sm' | 'md';
  // Fires right before the eye icon reveals (not on hide) a password field -
  // lets a caller lazy-fetch a real stored value first instead of the eye
  // just toggling visibility of whatever's already typed (which is nothing,
  // for an edit form's deliberately-blank "leave empty to keep current"
  // field - confirmed real confusion: the field LOOKS like it holds the
  // current secret since it shows placeholder dots, but reveal showed
  // nothing because there was nothing typed to reveal). Optional; every
  // existing caller keeps the plain show/hide toggle unchanged.
  onRevealClick?: () => void;
  // A link or key field: while it is empty it offers a Paste button (Helpers → Paste button in link and key fields).
  pasteButton?: boolean;
  // Gets the text the button is about to put in; return true when it dealt with it (the field is then left alone).
  onPasteButton?: (text: string) => boolean | void;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ label, error, hint, leftIcon, rightIcon, size = 'md', className, onRevealClick, pasteButton, onPasteButton, ...props }, ref) => {
    // Effects → Wrong entry shake: a field given an error shakes once and its message drops in.
    const fieldRef = useRef<HTMLInputElement | null>(null);
    const messageRef = useRef<HTMLParagraphElement>(null);
    useWrongEntry(error, fieldRef, messageRef);
    const setRefs = (el: HTMLInputElement | null) => {
      fieldRef.current = el;
      if (typeof ref === 'function') ref(el); else if (ref) ref.current = el;
    };

    const sizeStyles = {
      sm: 'px-3 py-1.5 text-sm',
      md: 'px-4 py-3',
    };

    const iconSizeStyles = {
      sm: 'left-3',
      md: 'left-4',
    };

    // Every password field in the app was unreadable dots with no way to
    // check what was actually typed - real feedback that this made typing
    // (and copy-pasting into) credential fields error-prone. type="password"
    // gets this automatically rather than needing every caller to opt in -
    // toggling swaps the native input type itself (not just a CSS mask), so
    // browser/password-manager autofill still behaves correctly either way.
    // rightIcon is ignored in this combination (no current caller passes
    // both together) since there's only one slot to put an icon in.
    const isPassword = props.type === 'password';
    const [passwordVisible, setPasswordVisible] = useState(false);
    const effectiveRightIcon = isPassword ? (
      <button
        type="button"
        tabIndex={-1}
        onClick={() => {
          if (!passwordVisible) onRevealClick?.();
          setPasswordVisible((v) => !v);
        }}
        className="pointer-events-auto p-1 -m-1 rounded-md hover:bg-surface-hover transition-colors"
        aria-label={passwordVisible ? 'Hide password' : 'Show password'}
        title={passwordVisible ? 'Hide password' : 'Show password'}
      >
        {passwordVisible ? <EyeSlashIcon className={size === 'sm' ? 'w-4 h-4' : 'w-5 h-5'} /> : <EyeIcon className={size === 'sm' ? 'w-4 h-4' : 'w-5 h-5'} />}
      </button>
    ) : rightIcon;
    const showPaste = usePasteButton(pasteButton ? String(props.value ?? '') : 'x');

    return (
      <div className="w-full">
        {label && (
          <label
            className="block text-sm font-medium mb-2"
            style={{ color: 'var(--color-text-muted)' }}
          >
            {label}
          </label>
        )}
        <div className="relative">
          {leftIcon && (
            <div
              className={clsx("absolute top-1/2 -translate-y-1/2", iconSizeStyles[size])}
              style={{ color: 'var(--color-text-subtle)' }}
            >
              {leftIcon}
            </div>
          )}
          <input
            ref={setRefs}
            className={clsx(
              'slicksync-input w-full rounded-xl transition-all duration-300',
              sizeStyles[size],
              'focus:outline-none focus:ring-0 focus:shadow-none focus-visible:outline-none focus-visible:ring-0 focus-visible:shadow-none',
              'border',
              error
                ? 'border-theme-error focus:border-theme-error'
                : 'border-theme-surface-border focus:border-theme-primary-muted',
              leftIcon && (size === 'sm' ? 'pl-9' : 'pl-12'),
              showPaste ? (isPassword ? 'pr-32' : 'pr-24') : effectiveRightIcon && (size === 'sm' ? 'pr-9' : 'pr-12'),
              className
            )}
            style={{
              backgroundColor: 'var(--color-surface-hover)',
              color: 'var(--color-text)',
              borderColor: 'var(--color-surface-border)',
              ...props.style,
            }}
            {...props}
            // Its own room for the Paste button (and the eye beside it), not the stylesheet's plain-field room.
            data-paste-room={showPaste ? '' : undefined}
            type={isPassword ? (passwordVisible ? 'text' : 'password') : props.type}
          />
          {showPaste && <PasteButton right={isPassword ? 46 : 8} onText={onPasteButton} />}
          {effectiveRightIcon && (
            <div
              className="absolute right-4 top-1/2 -translate-y-1/2"
              style={{ color: 'var(--color-text-subtle)' }}
            >
              {effectiveRightIcon}
            </div>
          )}
        </div>
        {(error || hint) && (
          <p
            ref={messageRef}
            className={`mt-2 text-sm ${error ? 'text-error' : 'text-subtle'}`}
          >
            {error || hint}
          </p>
        )}
      </div>
    );
  }
);

Input.displayName = 'Input';

// Show/hide toggle for a plain, hand-rolled `<input type="password">` -
// callers that don't go through the Input component above (a few pages
// build their own styled input directly instead) still get the same
// eye-icon toggle by wiring this in themselves: track a `visible` boolean,
// pass `type={visible ? 'text' : 'password'}` to the input, position this
// button absolutely inside a `relative` wrapper, right-pad the input so
// typed text doesn't run under the icon. Same markup/behavior Input uses
// internally, factored out so both paths render identically instead of
// two hand-maintained copies of the same button.
export function PasswordToggleButton({ visible, onToggle, size = 'md' }: { visible: boolean; onToggle: () => void; size?: 'sm' | 'md' }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      onClick={onToggle}
      className="absolute right-4 top-1/2 -translate-y-1/2 p-1 -m-1 rounded-md hover:bg-surface-hover transition-colors"
      style={{ color: 'var(--color-text-subtle)' }}
      aria-label={visible ? 'Hide password' : 'Show password'}
      title={visible ? 'Hide password' : 'Show password'}
    >
      {visible ? <EyeSlashIcon className={size === 'sm' ? 'w-4 h-4' : 'w-5 h-5'} /> : <EyeIcon className={size === 'sm' ? 'w-4 h-4' : 'w-5 h-5'} />}
    </button>
  );
}

// Textarea component
interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  error?: string;
  hint?: string;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ label, error, hint, className, ...props }, ref) => {
    return (
      <div className="w-full">
        {label && (
          <label 
            className="block text-sm font-medium mb-2"
            style={{ color: 'var(--color-text-muted)' }}
          >
            {label}
          </label>
        )}
        <textarea
          ref={ref}
          className={clsx(
            'w-full px-4 py-3 rounded-xl transition-all duration-300 resize-none',
            'focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0',
            'border',
            error 
              ? 'border-theme-error focus:border-theme-error' 
              : 'border-theme-surface-border focus:border-theme-secondary',
            className
          )}
          style={{
            backgroundColor: 'var(--color-bg-subtle)',
            color: 'var(--color-text)',
          }}
          {...props}
        />
        {(error || hint) && (
          <p 
            className={`mt-2 text-sm ${error ? 'text-error' : 'text-subtle'}`}
          >
            {error || hint}
          </p>
        )}
      </div>
    );
  }
);

Textarea.displayName = 'Textarea';

// Search input with animation
interface SearchInputProps extends Omit<InputProps, 'leftIcon'> {
  onSearch?: (value: string) => void;
  size?: 'sm' | 'md';
  /** Which page's recent searches show under the box while it is empty (Pages and cards → Recent searches). */
  recentKey?: string;
}

export function SearchInput({ onSearch, size = 'md', onKeyDown, recentKey, ...props }: SearchInputProps) {
  // Helpers → Clear button in search boxes: an × once there is text, and Esc does the same on a computer.
  const field = useRef<HTMLInputElement | null>(null);
  const helper = useHelperOn('clear');
  const filled = typeof props.value === 'string' && props.value.length > 0;
  // Empties the box the way typing would, so whatever listens to it hears an ordinary change.
  const clear = () => {
    const el = field.current;
    if (!el) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
  };
  return (
    <>
    <Input
      ref={field}
      size={size}
      leftIcon={
        <MagnifyingGlassIcon 
          className={size === 'sm' ? 'w-4 h-4' : 'w-5 h-5'} 
          style={{ color: 'var(--color-text-muted)' }}
        />
      }
      placeholder="Search..."
      style={{
        backgroundColor: 'var(--color-surface)',
        borderColor: 'var(--color-surface-border)',
        color: 'var(--color-text)',
      }}
      {...props}
      // Effects → Lists rearrange: a section that comes back as this changes scales its cards in.
      data-fx-search=""
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (helper && filled && e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); clear(); }
      }}
      rightIcon={props.rightIcon ?? (helper && filled ? (
        <button
          type="button"
          onClick={clear}
          aria-label="Clear search"
          className="pointer-events-auto p-1 -m-1 rounded-md text-muted hover:text-default focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <XMarkIcon className="w-4 h-4" />
        </button>
      ) : undefined)}
    />
    {recentKey && <RecentSearches inputRef={field} page={recentKey} value={typeof props.value === 'string' ? props.value : ''} />}
    </>
  );
}

// Select component
interface SelectOption {
  value: string;
  label: string;
}

interface SelectProps {
  label?: string;
  options: SelectOption[];
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  error?: string;
}

export function Select({ label, options, value, onChange, placeholder, error }: SelectProps) {
  return (
    <div className="w-full">
      {label && (
        <label 
          className="block text-sm font-medium mb-2"
          style={{ color: 'var(--color-text-muted)' }}
        >
          {label}
        </label>
      )}
      <select
        value={value}
        onChange={e => onChange?.(e.target.value)}
        className={clsx(
          'w-full px-4 py-3 rounded-xl transition-all duration-300',
          'appearance-none cursor-pointer',
          'focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0',
          'border',
          error 
            ? 'border-theme-error focus:border-theme-error' 
            : 'border-theme-surface-border focus:border-theme-secondary',
          'bg-[url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' fill=\'none\' viewBox=\'0 0 24 24\' stroke=\'%2394a3b8\'%3E%3Cpath stroke-linecap=\'round\' stroke-linejoin=\'round\' stroke-width=\'2\' d=\'M19 9l-7 7-7-7\'/%3E%3C/svg%3E")]',
          'bg-[length:1.25rem] bg-[right_1rem_center] bg-no-repeat'
        )}
        style={{
          backgroundColor: 'var(--color-bg-subtle)',
          color: 'var(--color-text)',
        }}
      >
        {placeholder && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options.map(opt => (
          <option 
            key={opt.value} 
            value={opt.value} 
            style={{ backgroundColor: 'var(--color-surface)' }}
          >
            {opt.label}
          </option>
        ))}
      </select>
      {error && (
        <p 
          className="mt-2 text-sm"
          style={{ color: 'var(--color-error)' }}
        >
          {error}
        </p>
      )}
    </div>
  );
}
