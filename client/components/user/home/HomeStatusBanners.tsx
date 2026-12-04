'use client';

// The member home page's lines under the greeting: what is wrong with their
// setup and how to fix it (with Sign in again), the "Your access ends" line,
// and the short notes the admin or an automation left for them. Each is a
// plain line a person can read without hovering anything; the notes are put
// away with their own button. Server side: utils/memberSetup.js.

import { ReactNode } from 'react';
import { CalendarDaysIcon, ExclamationCircleIcon, ChatBubbleLeftEllipsisIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { useIsTV } from '@/lib/hooks/useIsTV';
import type { HomeStatusResponse } from '@/lib/user-api';

/** Signing in again: their stored sign-in is dead, so the page starts over on the right app. */
export function signInAgainUrl(app: string): string {
  return `/login?app=${encodeURIComponent(app)}`;
}

function Line({ tone, icon, children }: { tone: 'error' | 'warning' | 'primary'; icon: ReactNode; children: ReactNode }) {
  const color = tone === 'primary' ? 'var(--color-text)' : `var(--color-${tone})`;
  return (
    <div
      role="status"
      className="mb-3 rounded-xl px-4 py-3 flex items-center gap-3 flex-wrap"
      style={{
        border: `1px solid color-mix(in srgb, var(--color-${tone}) 40%, transparent)`,
        background: `color-mix(in srgb, var(--color-${tone}) 12%, transparent)`,
        color,
      }}
    >
      {icon}
      {children}
    </div>
  );
}

export function HomeStatusBanners({ home, onSignInAgain, onDismiss }: {
  home: HomeStatusResponse | null;
  onSignInAgain: (app: string) => void;
  onDismiss: (id: string) => void;
}) {
  const isTV = useIsTV();
  if (!home) return null;
  const { status, access, messages } = home;
  const hasAny = status.state !== 'ok' || !!access || messages.length > 0;
  if (!hasAny) return null;

  const signInButton = (
    <button
      type="button"
      onClick={() => onSignInAgain(status.app)}
      className="px-3 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-opacity hover:opacity-90"
      style={{ background: 'var(--color-primary)', color: 'white' }}
    >
      Sign in again
    </button>
  );
  const endsOn = access
    ? new Date(access.endsAt).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
    : '';

  return (
    <div className="mb-6">
      {status.state !== 'ok' && status.reason && (
        <Line tone="error" icon={<ExclamationCircleIcon className="w-5 h-5 shrink-0" />}>
          <p className="text-sm min-w-0 flex-1 basis-[12rem]">{status.reason}</p>
          {status.signInAgain && (isTV ? <TVFocusable onEnterPress={() => onSignInAgain(status.app)}>{signInButton}</TVFocusable> : signInButton)}
        </Line>
      )}
      {access && (
        <Line tone="warning" icon={<CalendarDaysIcon className="w-5 h-5 shrink-0" />}>
          <p className="text-sm min-w-0 flex-1">Your access ends {endsOn}.</p>
        </Line>
      )}
      {messages.map((m) => {
        const put = (
          <button
            type="button"
            onClick={() => onDismiss(m.id)}
            aria-label="Put this away"
            className="shrink-0 w-8 h-8 -mr-1.5 rounded-full flex items-center justify-center text-muted hover:text-default hover:bg-surface-hover transition-colors"
          >
            <XMarkIcon className="w-4 h-4" />
          </button>
        );
        return (
          <Line key={m.id} tone="primary" icon={<ChatBubbleLeftEllipsisIcon className="w-5 h-5 shrink-0 text-muted" />}>
            <p className="text-sm min-w-0 flex-1 break-words">{m.text}</p>
            {isTV ? <TVFocusable onEnterPress={() => onDismiss(m.id)}>{put}</TVFocusable> : put}
          </Line>
        );
      })}
    </div>
  );
}
