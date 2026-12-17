'use client';

import { ReactNode } from 'react';
import { PubOutcome, PubButton, type PubTone } from '@/components/v2/PublicV2';
import { useTVStops } from '@/components/tv/useTVModal';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { TVLink } from '@/components/tv/TVLink';

type StatusType =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'completed'
  | 'error'
  | 'disabled'
  | 'expired'
  | 'email-mismatch'
  | 'not-found';

interface StatusCardProps {
  type: StatusType;
  title: string;
  children?: ReactNode;
  footer?: ReactNode;
}

// One coloured dot per way an invite (or a removal) can end.
const TONE: Record<StatusType, PubTone> = {
  pending: 'warn',
  accepted: 'ok',
  rejected: 'bad',
  completed: 'ok',
  error: 'bad',
  disabled: 'off',
  expired: 'warn',
  'email-mismatch': 'warn',
  'not-found': 'off',
};

export type JoinedApp = 'stremio' | 'nuvio' | 'jellyfin' | 'aiostreams';

// The "Next, in <app>" line on the You're in card.
const NEXT_STEP: Record<JoinedApp, { name: string; logo: string; line: string }> = {
  stremio: { name: 'Stremio', logo: '/logos/stremio.svg', line: 'Open Stremio. Your addons are in. Restart it if you don’t see them yet.' },
  nuvio: { name: 'Nuvio', logo: '/logos/nuvio.png', line: 'Open Nuvio and pull down to refresh. Your addons are in.' },
  jellyfin: { name: 'Jellyfin', logo: '/logos/jellyfin.svg', line: 'Open Jellyfin and sign in with the same account. Your libraries are ready.' },
  aiostreams: { name: 'AIOStreams', logo: '/logos/aiostreams.png', line: 'Nothing to change in AIOStreams. Open SlickSync to see your watching.' },
};

/**
 * Status card for displaying various states in the invite flow: a coloured
 * dot, the title, a line in plain words and, where it helps, one button.
 */
export function StatusCard({ type, title, children, footer }: StatusCardProps) {
  return (
    <PubOutcome tone={TONE[type]} title={title} action={footer} pulse={type === 'pending'}>
      {children}
    </PubOutcome>
  );
}

/** A card's one button; on a TV a remote stop, OK doing what a click does. */
function RetryButton({ onRetry, children }: { onRetry: () => void; children: ReactNode }) {
  const isTV = useTVStops();
  const button = <PubButton onClick={onRetry} tabIndex={isTV ? -1 : undefined}>{children}</PubButton>;
  return isTV ? <TVFocusable className="block" onEnterPress={onRetry}>{button}</TVFocusable> : button;
}

/**
 * Preset status cards for common states
 */
export const StatusCards = {
  Pending: () => (
    <StatusCard type="pending" title="Waiting for a yes">
      <p>We&rsquo;ll let you in as soon as they approve. You can close this page.</p>
    </StatusCard>
  ),

  Rejected: () => (
    <StatusCard type="rejected" title="Not this time">
      <p>The person who runs it said no. Ask them if you think it&rsquo;s a mistake.</p>
    </StatusCard>
  ),

  // The one next step, in the app they joined with. Stremio and Nuvio name it
  // only when joining put addons there (`addonsIn`); with none sent (no group,
  // Sync on join off) the card promises nothing. `welcome` is the invitation's
  // own welcome line, quoted.
  Completed: ({ addonsIn, app, welcome }: { addonsIn?: 'stremio' | 'nuvio' | null; app?: JoinedApp | null; welcome?: string | null } = {}) => {
    const joined = app || addonsIn || null;
    const step = joined ? NEXT_STEP[joined] : null;
    const shown = step && (joined === 'stremio' || joined === 'nuvio') ? addonsIn === joined : !!step;
    return (
      <StatusCard
        type="completed"
        title="You’re in"
        footer={
          <TVLink href="/login" className="block">
            <PubButton primary>Open SlickSync</PubButton>
          </TVLink>
        }
      >
        {welcome && (
          <blockquote className="mt-2 pl-3 border-l-[3px] border-primary text-sm leading-snug text-default break-words">
            {welcome}
            <span className="block text-[11.5px] text-muted mt-1">From the person who runs it</span>
          </blockquote>
        )}
        {shown && step ? (
          <div className="flex items-start gap-3 mt-3 px-3 py-2.5 rounded-[14px] bg-surface-hover">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={step.logo} alt="" className="w-[34px] h-[34px] rounded-[9px] object-cover shrink-0" />
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-wider text-muted">Next, in {step.name}</p>
              <p className="text-sm leading-snug text-default mt-0.5">{step.line}</p>
            </div>
          </div>
        ) : (
          <p className={welcome ? 'mt-3' : undefined}>You can sign in to SlickSync now.</p>
        )}
      </StatusCard>
    );
  },

  // Signing in on an invitation with an account that is already one of the
  // household's: nothing more to do, rather than an error.
  AlreadySetUp: () => (
    <StatusCard
      type="completed"
      title="You’re already set up"
      footer={
        <TVLink href="/login" className="block">
          <PubButton primary>Open SlickSync</PubButton>
        </TVLink>
      }
    >
      <p>This account is already one of the household’s, so there’s nothing more to do here.</p>
    </StatusCard>
  ),

  Disabled: () => (
    <StatusCard type="disabled" title="This link has ended">
      <p>Ask for a new one.</p>
    </StatusCard>
  ),

  NotFound: () => (
    <StatusCard type="not-found" title="This link isn’t right">
      <p>It doesn&rsquo;t exist, or was switched off.</p>
    </StatusCard>
  ),

  EmailMismatch: ({ onRetry }: { onRetry?: () => void } = {}) => (
    <StatusCard
      type="email-mismatch"
      title="That’s a different account"
      footer={onRetry ? <RetryButton onRetry={onRetry}>Try again</RetryButton> : undefined}
    >
      <p>Sign in with the account you started with.</p>
    </StatusCard>
  ),

  OAuthExpired: ({ onRetry }: { onRetry?: () => void } = {}) => (
    <StatusCard
      type="expired"
      title="The sign-in link ran out"
      footer={onRetry ? <RetryButton onRetry={onRetry}>New link</RetryButton> : undefined}
    >
      <p>Get a fresh one and try again.</p>
    </StatusCard>
  ),
};
