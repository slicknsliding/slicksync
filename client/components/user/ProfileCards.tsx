'use client';

// A profile's card on the Users page, built like a person's (UserCard in
// app/(admin)/users/page.tsx): the move handle, its letter in its own color,
// the switch, the app and Profile pills, Limits / History / Caught up, who it
// counts for, watch time and last seen, and the one button that does the
// obvious thing. Everything it can do goes through components/user/ProfileMenu.

import { forwardRef, useRef } from 'react';
import { Bars3Icon, ChevronDownIcon, ClockIcon, EyeIcon, KeyIcon, LockClosedIcon, MapPinIcon, PlusIcon, UserGroupIcon, ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline';
import { Avatar, Badge, Button, Card, ToggleSwitch } from '@/components/ui';
import { Highlight } from '@/components/ui/Highlight';
import { LimitsButton } from '@/components/user/LimitsButton';
import { CatchUpButton } from '@/components/user/CatchUpButton';
import { SyncHistoryButton, syncHistoryAccount } from '@/components/user/SyncHistoryButton';
import { AioHistoryPill } from '@/components/jellyfin/AioHistoryButton';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { formatRelativeTime } from '@/lib/relativeTime';
import type { LimitsSummary, User } from '@/lib/api';
import { actingFor, nextStep, STATE_WORDS, type ProfileAction, type ProfileApp, type ProfileEntry, type ProfileState } from './profileEntries';

export const APP_BADGE: Record<ProfileApp, 'stremio' | 'nuvio' | 'aiostreams' | 'aiometadata'> = {
  Stremio: 'stremio', Nuvio: 'nuvio', AIOStreams: 'aiostreams', AIOMetadata: 'aiometadata',
};

export function watchTimeShort(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return `${hours}h ${mins}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export const lastSeenWords = (iso: string | null) => {
  const r = iso ? formatRelativeTime(iso) : null;
  return r ? `Last seen ${r}` : 'Never seen';
};

/** "Profile ▾": opens the profile's pop-up. On a person who is a separated profile too. */
export const ProfilePill = forwardRef<HTMLButtonElement, { onOpen: (el: HTMLElement) => void; v2?: boolean; name: string; open?: boolean }>(
  function ProfilePill({ onOpen, v2 = false, name, open = false }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        data-profile-pill=""
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name}: profile options`}
        title="What can be done with this profile"
        className={v2 ? 'v2-chip inline-flex items-center gap-0.5' : 'inline-flex rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'}
        style={v2 ? { color: 'var(--color-text-muted)', borderColor: 'color-mix(in srgb, var(--color-text-muted) 35%, transparent)', cursor: 'pointer' } : { cursor: 'pointer' }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onOpen(e.currentTarget); }}
      >
        {v2 ? (
          <>Profile<ChevronDownIcon className="w-2.5 h-2.5 opacity-70" strokeWidth={3} /></>
        ) : (
          <Badge variant="secondary" size="sm"><span className="inline-flex items-center gap-0.5 whitespace-nowrap">Profile<ChevronDownIcon className="w-2.5 h-2.5 opacity-70" strokeWidth={3} /></span></Badge>
        )}
      </button>
    );
  },
);

/** The state a profile is in, when it is not simply tracked. */
export function ProfileStatePill({ state }: { state: ProfileState }) {
  if (state === 'tracked') return null;
  const warn = state !== 'untracked';
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap"
      style={warn
        ? { background: 'var(--color-warningMuted)', color: 'var(--color-warning)' }
        : { background: 'var(--color-surface-hover)', color: 'var(--color-text-muted)' }}
    >
      {state === 'needs-sign-in' ? <KeyIcon className="w-3 h-3" /> : warn ? <LockClosedIcon className="w-3 h-3" /> : null}
      {STATE_WORDS[state]}
    </span>
  );
}

/** A profile's letter, in its own color, or its picture on the server. */
export function ProfileAvatar({ entry, size = 'lg' }: { entry: ProfileEntry; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <Avatar
      name={entry.name}
      src={entry.avatarUrl || undefined}
      colorIndex={entry.colorIndex}
      size={size}
    />
  );
}

/** Pin and Hide, while the page is being arranged (the footer's button makes way for them). */
export function ArrangeIcons({ name, pinned, onPin, onHide }: { name: string; pinned: boolean; onPin: () => void; onHide: () => void }) {
  return (
    <span className="flex gap-1.5">
      <button type="button" className={`arrange-icon${pinned ? ' arrange-icon-on' : ''}`} aria-pressed={pinned} aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`} title={pinned ? 'Unpin' : 'Pin to the front'}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onPin(); }}>
        <MapPinIcon className="w-4 h-4" />
      </button>
      <button type="button" className="arrange-icon" aria-label={`Hide ${name}`} title="Hide on this page"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onHide(); }}>
        <EyeIcon className="w-4 h-4" />
      </button>
    </span>
  );
}

export function ClassicProfileCard({ entry, main, limits, onOpen, onAct, dragHandleProps, focusable = false, arranging = false, pinned = false, onPin, onHide, open = false }: {
  entry: ProfileEntry;
  /** Its main person, whose History pill it shares. */
  main: (User & { secondaryProviderType?: 'stremio' | 'nuvio' | 'jellyfin' | null }) | undefined;
  limits?: LimitsSummary | null;
  /** The Profile pop-up, beside the pill. */
  onOpen: (el: HTMLElement) => void;
  onAct: (action: ProfileAction, el?: HTMLElement) => void;
  dragHandleProps?: Record<string, unknown>;
  focusable?: boolean;
  arranging?: boolean;
  pinned?: boolean;
  onPin?: () => void;
  onHide?: () => void;
  open?: boolean;
}) {
  const pill = useRef<HTMLButtonElement>(null);
  const tracked = entry.state === 'tracked';
  const step = nextStep(entry);
  const forId = actingFor(entry);
  const forName = entry.countsFor?.name || entry.mainName;
  const syncAccount = main ? syncHistoryAccount(main.providerType || 'stremio', main.secondaryProviderType) : null;
  const openFromCard = () => { if (pill.current) onOpen(pill.current); };
  const doStep = (el?: HTMLElement) => onAct(step.action, step.action === 'unlock' ? (pill.current || el) : el);

  const card = (
    <Card
      variant="interactive"
      padding="md"
      className="user-card group cursor-pointer tap-card"
      data-profile-card={entry.key}
      onClick={() => { if (!arranging) openFromCard(); }}
    >
      <div className="user-card-head">
        {dragHandleProps && (
          <div
            {...dragHandleProps}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
            className="user-card-drag shrink-0 p-1.5 rounded-lg text-subtle hover:text-default hover:bg-surface-hover cursor-grab active:cursor-grabbing"
            title="Drag to reorder"
          >
            <Bars3Icon className="w-4 h-4" />
          </div>
        )}
        <div className={`user-card-avatar ${tracked ? '' : 'opacity-60'}`}>
          <ProfileAvatar entry={entry} />
        </div>
        <div className="user-card-name-cell">
          <span className="user-card-name block font-semibold break-words text-default"><Highlight text={entry.name} /></span>
        </div>
        <div className="user-card-badges">
          <Badge variant={APP_BADGE[entry.app]} size="sm">{entry.app}</Badge>
          <ProfilePill ref={pill} name={entry.name} onOpen={onOpen} open={open} />
          <ProfileStatePill state={entry.state} />
        </div>
        <div className="user-card-toggle" onClick={(e) => e.stopPropagation()}>
          <ToggleSwitch
            checked={tracked}
            title={tracked ? 'Tracked: switch off to stop tracking' : 'Not tracked'}
            onChange={() => {
              if (tracked) onAct('stop');
              else if (entry.state === 'untracked') onAct('track');
              else doStep();
            }}
          />
        </div>
      </div>
      <div className="user-card-meta mt-3 flex flex-wrap items-center gap-x-2.5 text-sm text-muted whitespace-nowrap">
        <span className="user-card-pills inline-flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {entry.limitId && <LimitsButton id={entry.limitId} name={entry.name} summary={limits || null} />}
          {main && (main.providerType === 'jellyfin' && main.jellyfinServerKind === 'aiostreams' ? (
            <AioHistoryPill userId={main.id} name={main.username} />
          ) : (
            syncAccount && <SyncHistoryButton userId={main.id} name={main.username} account={syncAccount} size="sm" pointer label="History" />
          ))}
          <CatchUpButton userId={forId} name={forName} hasServer={main?.providerType === 'jellyfin'} size="sm" />
        </span>
        <span className={`flex items-center gap-1.5 ${tracked ? '' : 'opacity-75'}`}>
          <UserGroupIcon className="w-4 h-4 text-secondary" />
          Counts for {forName}
        </span>
        <span className="user-card-break" aria-hidden="true" />
        <span className="flex items-center gap-1.5">
          <ClockIcon className="w-4 h-4 text-secondary" />
          {entry.watchMinutes > 0 ? watchTimeShort(entry.watchMinutes) : '—'}
        </span>
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-3">
        <p className="text-xs text-subtle">{lastSeenWords(entry.lastSeen)}</p>
        <span className="inline-flex items-center gap-2 shrink-0">
          {arranging && onPin && onHide ? (
            <ArrangeIcons name={entry.name} pinned={pinned} onPin={onPin} onHide={onHide} />
          ) : (
            <button type="button" className="card-sync-btn fx-press whitespace-nowrap" tabIndex={focusable ? -1 : undefined}
              onClick={(e) => { e.stopPropagation(); doStep(e.currentTarget); }}>
              {step.label}
            </button>
          )}
        </span>
      </div>
    </Card>
  );
  return focusable ? <TVFocusable onEnterPress={openFromCard}>{card}</TVFocusable> : card;
}

/** The dashed card at the end of a household's profiles, on the Profiles tab. */
export function AddHouseholdCard({ ownerName, kindLabel, managedOn, onAdd, v2 = false }: {
  ownerName: string;
  kindLabel: string;
  /** A protected AIOStreams takes new household users only on its own page. */
  managedOn?: string | null;
  onAdd: () => void;
  v2?: boolean;
}) {
  const inner = (
    <>
      <span className="w-12 h-12 rounded-full flex items-center justify-center border-2 border-dashed border-default text-muted group-hover:text-default transition-colors">
        {managedOn ? <ArrowTopRightOnSquareIcon className="w-5 h-5" /> : <PlusIcon className="w-5 h-5" />}
      </span>
      <span className="text-center">
        <span className="block text-sm font-semibold text-default">{managedOn ? `Add on ${kindLabel}` : 'Add a household user'}</span>
        <span className="block text-xs text-muted mt-0.5">to {ownerName}</span>
      </span>
    </>
  );
  const cls = `group h-full w-full flex flex-col items-center justify-center gap-2.5 rounded-2xl border-[1.5px] border-dashed transition-colors hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${v2 ? 'min-h-[180px]' : 'min-h-[200px]'}`;
  const style = { borderColor: 'color-mix(in srgb, var(--color-text-muted) 40%, transparent)' };
  return managedOn ? (
    <a href={managedOn} target="_blank" rel="noopener noreferrer" className={cls} style={style}>{inner}</a>
  ) : (
    <button type="button" onClick={onAdd} className={cls} style={style}>{inner}</button>
  );
}

/** A profile's cells in the Classic list view, in the table's own columns (the page draws the row and its drag handle). */
export function ProfileTableCells({ entry, limits, onOpen, onAct, arranging = false, pinned = false, onPin, onHide }: {
  entry: ProfileEntry;
  limits?: LimitsSummary | null;
  onOpen: (el: HTMLElement) => void;
  onAct: (action: ProfileAction, el?: HTMLElement) => void;
  arranging?: boolean;
  pinned?: boolean;
  onPin?: () => void;
  onHide?: () => void;
}) {
  const pill = useRef<HTMLButtonElement>(null);
  const tracked = entry.state === 'tracked';
  const step = nextStep(entry);
  const forName = entry.countsFor?.name || entry.mainName;
  return (
    <>
      <td className="px-4 py-4" />
      <td className="px-6 py-4">
        <div className="flex items-center gap-3" data-profile-card={entry.key}>
          <span className={tracked ? '' : 'opacity-60'}><ProfileAvatar entry={entry} size="sm" /></span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <p className="font-medium text-default truncate"><Highlight text={entry.name} /></p>
              <Badge variant={APP_BADGE[entry.app]} size="sm">{entry.app}</Badge>
              <ProfilePill ref={pill} name={entry.name} onOpen={onOpen} />
            </div>
            <p className={`text-sm text-subtle ${tracked ? '' : 'opacity-75'}`}>Counts for {forName}</p>
          </div>
        </div>
      </td>
      <td className="px-6 py-4">{tracked ? <Badge variant="success" size="sm">Tracked</Badge> : <ProfileStatePill state={entry.state} />}</td>
      <td className="px-6 py-4 text-muted">{entry.watchMinutes > 0 ? watchTimeShort(entry.watchMinutes) : '—'}</td>
      <td className="px-6 py-4 text-sm text-muted">{entry.lastSeen ? formatRelativeTime(entry.lastSeen) ?? 'Never' : 'Never'}</td>
      <td className="px-6 py-4 text-sm text-muted">—</td>
      <td className="px-6 py-4 text-sm text-muted">—</td>
      <td className="px-6 py-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2">
          {arranging && onPin && onHide ? (
            <ArrangeIcons name={entry.name} pinned={pinned} onPin={onPin} onHide={onHide} />
          ) : (
            <>
              {entry.limitId && <LimitsButton id={entry.limitId} name={entry.name} summary={limits || null} />}
              <Button variant="secondary" size="sm" onClick={(e) => onAct(step.action, step.action === 'unlock' ? (pill.current || e.currentTarget) : e.currentTarget)}>{step.label}</Button>
            </>
          )}
        </div>
      </td>
    </>
  );
}
