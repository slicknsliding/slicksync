'use client';

// Users in the v2 page design: people grouped by their group, each with one
// status in plain words (their real sync state, or what needs attention) and
// the one button that does the obvious thing (Sync, or Fix sign-in when their
// sign-in stopped working). A ⋯ on every card holds the rest. Groups can be
// moved, folded and hidden, and people hidden, pinned or dragged (into another
// group's section to move them there), through the page's Arrange mode.

import { useState, type ReactNode } from 'react';
import { SwipeActions } from '@/components/ui/SwipeActions';
import { useRouter } from 'next/navigation';
import {
  ArrowDownTrayIcon, ArrowPathIcon, ArrowPathRoundedSquareIcon, ArrowTopRightOnSquareIcon, ClockIcon, EyeIcon, MapPinIcon, PowerIcon, TrashIcon,
} from '@heroicons/react/24/outline';
import { MapPinIcon as MapPinSolid } from '@heroicons/react/24/solid';
import { SortableContext, rectSortingStrategy, verticalListSortingStrategy, type SortingStrategy } from '@dnd-kit/sortable';
import { UserAvatar } from '@/components/ui';
import { Highlight } from '@/components/ui/Highlight';
import { GroupPicture } from './GroupPicture';
import { ArrangeSection } from '@/components/ui/Arrange';
import type { PageArrange } from '@/lib/arrange';
import { pinFirst } from '@/lib/arrange-core';
import { V2AppPill, V2Button, V2Card, V2DragHint, V2Grid, V2Grip, V2Item, V2List, V2Status, type V2CardMenuItem, type V2Tone } from './V2Bits';
import { syncWords, useV2Sync, type V2Sync } from './V2Sync';
import { SyncHistoryPopup } from '@/components/user/SyncHistoryButton';
import { ProfileAvatar, ProfilePill, lastSeenWords } from '@/components/user/ProfileCards';
import { STATE_WORDS, nextStep, withProfiles, type ProfileAction, type ProfileEntry, type SeparatedProfile } from '@/components/user/profileEntries';

export type V2Person = {
  id: string;
  name: string;
  email?: string;
  avatarUrl?: string | null;
  useGravatar?: boolean;
  colorIndex?: number;
  appLabel: string;
  appColor: string;
  groups: string[];
  status: 'active' | 'expired' | 'pending';
  connectionError?: string | null;
  lastSeen: string;
  watchTime: number;
  addonCount: number;
  /** Whether SlickSync keeps an addon list for them (a Jellyfin server has none to sync). */
  hasAddons?: boolean;
  /** What Sync history calls their Stremio/Nuvio account; null = no Sync history for them. */
  syncAccount?: string | null;
};

export type V2Group = { key: string; name: string; colorIndex?: number; avatarUrl?: string | null; addons?: number };

function watched(minutes: number) {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`;
}

/** The one status a person shows, and the line under it. */
function statusOf(p: V2Person, watching: string | undefined, sync: V2Sync): { tone: V2Tone; words: string; line: string; lineTitle?: string } {
  const seen = p.lastSeen === 'Never' ? 'Never seen watching' : `Last seen ${p.lastSeen}`;
  if (p.connectionError) return { tone: 'warn', words: 'Needs a fix', line: `${p.appLabel} sign-in stopped working`, lineTitle: p.connectionError };
  if (p.status === 'expired') return { tone: 'off', words: 'Switched off', line: seen };
  const sw = p.hasAddons === false ? null : syncWords(sync);
  // Only a sync that is off or running is worth saying beside "Watching now".
  const trouble = sw && sync.kind !== 'synced' && sync.kind !== 'checking' ? sw.words : '';
  if (watching !== undefined) return { tone: 'live', words: 'Watching now', line: [watching ? `Watching ${watching}` : 'Watching now', trouble].filter(Boolean).join(' · ') };
  if (!sw) return { tone: 'ok', words: 'Connected', line: seen };
  return { ...sw, line: seen };
}

type Props = {
  people: V2Person[];
  groups: V2Group[];
  /** Section order, folding and hiding for the groups. */
  arrange: PageArrange;
  /** Hiding for single people. */
  peopleArrange: PageArrange;
  view: 'grid' | 'list';
  /** Who is watching right now, and what (empty string when the title isn't known). */
  watching: Map<string, string>;
  syncing: Set<string>;
  onSync: (p: V2Person) => void;
  onFix: (p: V2Person) => void;
  onReloadAddons: (p: V2Person) => void;
  onImportAddons: (p: V2Person) => void;
  onToggleActive: (p: V2Person) => void;
  onDelete: (p: V2Person) => void;
  /** Select mode: a tap picks a card instead of opening it. */
  selecting?: boolean;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  /** Pinned people sit first in their group. */
  pins: { isPinned: (id: string) => boolean; toggle: (id: string) => void; pinned: string[] };
  /**
   * Profiles of people's accounts and households (components/user/profileEntries),
   * in the order to show them; each sits right after its main person, in that
   * person's group (`groupKey`).
   */
  profiles?: Array<ProfileEntry & { groupKey: string }>;
  /** The Profiles tab: one section per account, profiles only (and people who are separated profiles). */
  profilesOnly?: boolean;
  /** People who are separated profiles: they carry the Profile pill. */
  separated?: Map<string, SeparatedProfile>;
  /** The Profile pop-up: a profile's key, or "person:<id>". */
  onProfileOpen?: (target: string, el: HTMLElement) => void;
  /** A profile card's own button. */
  onProfileAct?: (key: string, action: ProfileAction, el?: HTMLElement) => void;
  /** Profiles tab: what ends an account's section (Add a household user), by its main person's id. */
  endCards?: Record<string, ReactNode>;
  /** How a drag list's cards slide while dragging, from its keys (lib/blockMove.ts), so they land where they were shown. */
  strategyFor?: (keys: string[]) => SortingStrategy;
};

const PROFILE_APP_COLOR: Record<string, string> = { Nuvio: '#8fb4f0', Stremio: '#c4b5fd', AIOStreams: '#b3aaff', AIOMetadata: '#b3aaff' };

export const NO_GROUP_KEY = 'g:none';

/** The amber pill that says the sign-in is the problem; a tap starts the fix. */
function SignInPill({ p, onFix }: { p: V2Person; onFix: (p: V2Person) => void }) {
  return (
    <button
      type="button"
      className="v2-chip"
      title={p.connectionError || 'Sign-in problem'}
      aria-label={`Sign-in problem for ${p.name}: ${p.connectionError || 'sign-in stopped working'}`}
      style={{
        color: 'var(--color-warning, #f59e0b)',
        borderColor: 'color-mix(in srgb, var(--color-warning, #f59e0b) 45%, transparent)',
        background: 'color-mix(in srgb, var(--color-warning, #f59e0b) 14%, transparent)',
        cursor: 'pointer',
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onFix(p); }}
    >
      Sign-in problem
    </button>
  );
}

export function PeopleV2({ people, groups, arrange, peopleArrange, view, watching, syncing, onSync, onFix, onReloadAddons, onImportAddons, onToggleActive, onDelete, selecting = false, selectedIds, onToggleSelect, pins, profiles = [], profilesOnly = false, separated, onProfileOpen, onProfileAct, endCards, strategyFor }: Props) {
  const router = useRouter();
  // Sync history, opened from a card's ⋯ menu: it points at that ⋯.
  const [historyFor, setHistoryFor] = useState<V2Person | null>(null);
  const hiddenPeople = new Set(peopleArrange.hidden);
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const groupKeyOf = (p: V2Person) => {
    const g = groups.find((x) => x.name === p.groups[0]);
    return g ? g.key : NO_GROUP_KEY;
  };
  const peopleById = new Map(people.map((p) => [p.id, p]));
  const dragHint = (activeId: string, overId: string | null) => {
    // A profile moves only among its own person's profiles.
    if (profiles.some((e) => e.key === activeId)) return null;
    const a = peopleById.get(activeId);
    const o = overId ? peopleById.get(overId) : undefined;
    if (!a || !o) return null;
    const to = groupKeyOf(o);
    if (to === groupKeyOf(a)) return null;
    return `Moves ${a.name} to ${byKey.get(to)?.name ?? 'No group'}`;
  };

  const menuFor = (p: V2Person): V2CardMenuItem[] => [
    { label: 'Open', icon: <ArrowTopRightOnSquareIcon className="w-4 h-4" />, onClick: () => router.push(`/users/${p.id}`) },
    ...(p.hasAddons === false ? [] : [
      { label: 'Sync', icon: <ArrowPathIcon className="w-4 h-4" />, disabled: syncing.has(p.id), onClick: () => onSync(p) },
      ...(p.syncAccount ? [{ label: 'Sync history', icon: <ClockIcon className="w-4 h-4" />, onClick: () => setHistoryFor(p) }] : []),
      { label: 'Reload addons', icon: <ArrowPathRoundedSquareIcon className="w-4 h-4" />, onClick: () => onReloadAddons(p) },
      { label: 'Import addons', icon: <ArrowDownTrayIcon className="w-4 h-4" />, onClick: () => onImportAddons(p) },
    ]),
    { label: p.status === 'expired' ? 'Switch on' : 'Switch off', icon: <PowerIcon className="w-4 h-4" />, onClick: () => onToggleActive(p) },
    { label: 'Delete', icon: <TrashIcon className="w-4 h-4" />, danger: true, onClick: () => onDelete(p) },
  ];

  const pinBtn = (id: string, name: string) => {
    const on = pins.isPinned(id);
    return (
      <button type="button" className={`arrange-icon${on ? ' arrange-icon-on' : ''}`} aria-pressed={on} aria-label={on ? `Unpin ${name}` : `Pin ${name}`} title={on ? 'Unpin' : 'Pin to the front'}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); pins.toggle(id); }}>
        <MapPinIcon className="w-4 h-4" />
      </button>
    );
  };
  const hideBtn = (p: { id: string; name: string }) => (
    <span className="flex gap-1.5">
      <V2Grip label={`Drag ${p.name}`} />
      {pinBtn(p.id, p.name)}
      <button type="button" className="arrange-icon" aria-label={`Hide ${p.name}`} title="Hide on this page"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); peopleArrange.hide(p.id); }}>
        <EyeIcon className="w-4 h-4" />
      </button>
    </span>
  );
  const pinMark = (p: { id: string }) => pins.isPinned(p.id) ? <MapPinSolid className="w-4 h-4 shrink-0" style={{ color: 'var(--color-primary)' }} aria-label="Pinned" /> : null;

  const action = (p: V2Person) => {
    if (arrange.arranging) return hideBtn(p);
    if (selecting) return undefined;
    if (p.connectionError) return <V2Button primary onClick={() => onFix(p)}>Fix sign-in</V2Button>;
    const busy = syncing.has(p.id);
    return (
      <V2Button onClick={() => onSync(p)} disabled={busy} icon={<ArrowPathIcon className={`w-4 h-4${busy ? ' animate-spin' : ''}`} />}>
        {busy ? 'Syncing' : 'Sync'}
      </V2Button>
    );
  };

  const itemProps = (p: V2Person) => ({
    href: `/users/${p.id}`,
    menuLabel: `${p.name} options`,
    items: menuFor(p),
    sortId: p.id,
    sortData: { label: p.name },
    selecting,
    selected: !!selectedIds?.has(p.id),
    onToggle: () => onToggleSelect?.(p.id),
    arranging: arrange.arranging,
    className: arrange.arranging ? 'v2-arranging' : '',
  });

  // A separated profile's Profile pill, on its person's card.
  const profilePill = (p: V2Person) => (separated?.has(p.id) && onProfileOpen
    ? <ProfilePill v2 name={p.name} onOpen={(el) => onProfileOpen(`person:${p.id}`, el)} />
    : null);
  // A profile card's Profile pill: where its pop-up (and a PIN box) opens.
  const pillOf = (key: string) => document.querySelector<HTMLElement>(`[data-profile-card="${CSS.escape(key)}"] [data-profile-pill]`);
  const profileAction = (e: ProfileEntry) => {
    if (arrange.arranging) return hideBtn({ id: e.key, name: e.name });
    if (selecting) return undefined;
    const step = nextStep(e);
    return <V2Button onClick={() => onProfileAct?.(e.key, step.action, pillOf(e.key) || undefined)}>{step.label}</V2Button>;
  };
  const profileItemProps = (e: ProfileEntry) => ({
    href: `/users/${e.countsFor?.id || e.anchorId}`,
    menuLabel: `${e.name} options`,
    items: [
      { label: nextStep(e).label, onClick: () => onProfileAct?.(e.key, nextStep(e).action, pillOf(e.key) || undefined) },
      ...(e.state === 'tracked' ? [{ label: 'Stop tracking', icon: <EyeIcon className="w-4 h-4" />, onClick: () => onProfileAct?.(e.key, 'stop') }] : []),
      { label: `Open ${e.countsFor?.name || e.mainName}`, icon: <ArrowTopRightOnSquareIcon className="w-4 h-4" />, onClick: () => router.push(`/users/${e.countsFor?.id || e.anchorId}`) },
    ] as V2CardMenuItem[],
    sortId: e.key,
    sortData: { label: e.name },
    // Select mode picks people for Sync, groups and Delete: a profile is none of those.
    selecting: false,
    selected: false,
    arranging: arrange.arranging,
    className: `${arrange.arranging ? 'v2-arranging' : ''}${selecting ? ' opacity-60' : ''}`,
    onOpen: () => { const el = pillOf(e.key); if (el && !arrange.arranging) onProfileOpen?.(e.key, el); },
  });
  const hiddenKeys = new Set(peopleArrange.hidden);
  const profileTile = (e: ProfileEntry) => (view === 'grid'
    ? <ProfileTile key={e.key} e={e} itemProps={profileItemProps} action={profileAction} pinMark={pinMark({ id: e.key })} onOpen={onProfileOpen} />
    : <ProfileRow key={e.key} e={e} itemProps={profileItemProps} action={profileAction} pinMark={pinMark({ id: e.key })} onOpen={onProfileOpen} />);
  const personTile = (p: V2Person) => (view === 'grid'
    ? <PersonTile key={p.id} p={p} watching={watching.get(p.id)} syncing={syncing.has(p.id)} itemProps={itemProps(p)} action={action(p)} pinMark={pinMark(p)} profilePill={profilePill(p)} onFix={onFix} onSync={onSync} />
    : <PersonRow key={p.id} p={p} watching={watching.get(p.id)} syncing={syncing.has(p.id)} itemProps={itemProps(p)} action={action(p)} pinMark={pinMark(p)} profilePill={profilePill(p)} onFix={onFix} />);
  const box = (keys: string[], children: ReactNode, stretchKey: string) => (view === 'grid'
    ? <SortableContext items={keys} strategy={strategyFor?.(keys) ?? rectSortingStrategy}><V2Grid stretch={{ arrange: arrange, id: stretchKey }}>{children}</V2Grid></SortableContext>
    : <SortableContext items={keys} strategy={strategyFor?.(keys) ?? verticalListSortingStrategy}><V2List>{children}</V2List></SortableContext>);

  // The Profiles tab: a section for each account, its profiles in order, and
  // whatever ends it (Add a household user).
  if (profilesOnly) {
    const anchors: string[] = [];
    const note = (id: string) => { if (!anchors.includes(id)) anchors.push(id); };
    for (const p of people) { const sp = separated?.get(p.id); if (sp) note(sp.anchorId); }
    for (const e of profiles) note(e.anchorId);
    for (const id of Object.keys(endCards || {})) note(id);
    return (
      <div>
        {anchors.map((anchorId) => {
          const mine = people.filter((p) => separated?.get(p.id)?.anchorId === anchorId && !hiddenKeys.has(p.id));
          const theirs = profiles.filter((e) => e.anchorId === anchorId && !hiddenKeys.has(e.key));
          const about = [...(separated?.values() || [])].find((sp) => sp.anchorId === anchorId) || profiles.find((e) => e.anchorId === anchorId);
          const end = endCards?.[anchorId];
          if (!mine.length && !theirs.length && !end) return null;
          const n = mine.length + theirs.length;
          const title = about ? `${about.mainName}’s ${about.app} profiles` : 'Profiles';
          return (
            <section key={anchorId} className="arrange-section" aria-label={title}>
              <div className="flex items-baseline gap-2.5 min-w-0 flex-wrap">
                <h2 className="text-lg font-semibold truncate">{title}</h2>
                <span className="text-muted text-[13px]">{n === 1 ? '1 profile' : `${n} profiles`}</span>
              </div>
              <div className="mt-3">
                {box([...mine.map((p) => p.id), ...theirs.map((e) => e.key)], (
                  <>
                    {mine.map(personTile)}
                    {theirs.map(profileTile)}
                    {end && view === 'grid' ? <div className="h-full">{end}</div> : null}
                  </>
                ), `profiles:${anchorId}`)}
                {end && view !== 'grid' ? <div className="mt-3 max-w-sm">{end}</div> : null}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <div>
      <V2DragHint hint={dragHint} />
      {arrange.shown.map((key) => {
        const members = pinFirst(people.filter((p) => groupKeyOf(p) === key && !hiddenPeople.has(p.id)), (p) => p.id, pins.pinned);
        const all = people.filter((p) => groupKeyOf(p) === key);
        const groupProfiles = profiles.filter((e) => e.groupKey === key);
        if (all.length === 0 && groupProfiles.length === 0) return null;
        // Each profile right after its main person; one whose person is not
        // shown here waits at the end. A pinned profile goes to the front.
        const entries = withProfiles(members, (p) => p.id, groupProfiles.filter((e) => !hiddenKeys.has(e.key)), pins.pinned);
        const keys = entries.map((x) => x.key);
        const g = byKey.get(key);
        const name = g?.name ?? 'No group';
        const addons = g?.addons;
        return (
          <ArrangeSection
            key={key}
            arrange={arrange}
            id={key}
            label={name}
            noun="group"
            cards
            title={(
              <span className="flex items-center gap-2.5 min-w-0">
                {g ? <GroupPicture name={name} avatarUrl={g.avatarUrl} colorIndex={g.colorIndex} size="sm" ring={false} /> : <span className="w-8 h-8 rounded-[30%] shrink-0 border border-dashed border-default" />}
                <span className="truncate">{name}</span>
              </span>
            )}
            meta={`${all.length} ${all.length === 1 ? 'person' : 'people'}${groupProfiles.length ? ` · ${groupProfiles.length} ${groupProfiles.length === 1 ? 'profile' : 'profiles'}` : ''}${addons !== undefined ? ` · ${addons} addons` : ''}`}
          >
            {entries.length === 0
              ? <p className="text-sm text-muted py-2">Everyone in this group is hidden on this page.</p>
              : box(keys, entries.map((x) => (x.kind === 'person' ? personTile(x.p) : profileTile(x.e))), key)}
          </ArrangeSection>
        );
      })}
      {historyFor && (
        <SyncHistoryPopup
          key={historyFor.id}
          userId={historyFor.id}
          name={historyFor.name}
          account={historyFor.syncAccount || undefined}
          anchor={() => menuButtonOf(historyFor.id)}
          pointer="end"
          onClose={() => setHistoryFor(null)}
        />
      )}
    </div>
  );
}

/** Where a person's ⋯ button is now (their card or row, if the ⋯ is hidden). */
function menuButtonOf(id: string): DOMRect | null {
  const href = `/users/${id}`;
  const item = [...document.querySelectorAll<HTMLElement>('[data-v2-item]')]
    .find((el) => el.getAttribute('href') === href || el.querySelector(`a[href="${CSS.escape(href)}"]`));
  const button = item?.querySelector<HTMLElement>('button[aria-haspopup="menu"]');
  return (button ?? item)?.getBoundingClientRect() ?? null;
}

type CardParts = {
  p: V2Person;
  watching: string | undefined;
  syncing: boolean;
  itemProps: Omit<React.ComponentProps<typeof V2Item>, 'view' | 'children'>;
  action: React.ReactNode;
  pinMark: React.ReactNode;
  /** Profile ▾, for someone who is a separated profile. */
  profilePill?: React.ReactNode;
  onFix: (p: V2Person) => void;
  /** Swipe actions on a phone (tiles only). */
  onSync?: (p: V2Person) => void;
};

function usePersonStatus(p: V2Person, watching: string | undefined, syncing: boolean) {
  const sync = useV2Sync({ userId: p.id, syncing, enabled: p.hasAddons !== false && p.status !== 'expired' && !p.connectionError });
  return statusOf(p, watching, sync);
}

function PersonTile({ p, watching, syncing, itemProps, action, pinMark, profilePill, onFix, onSync }: CardParts) {
  const st = usePersonStatus(p, watching, syncing);
  return (
    <V2Item view="card" {...itemProps} className={`h-full ${itemProps.className ?? ''}`}>
      {/* Phones: swipe the card to the left for Sync and Open. */}
      <SwipeActions
        actions={[
          ...(p.hasAddons !== false && !p.connectionError && onSync ? [{ label: 'Sync', tone: 'main' as const, onClick: () => onSync(p) }] : []),
          { label: 'Open', onClick: () => { window.location.assign(`/users/${p.id}`); } },
        ]}
      >
      <V2Card action={action}>
        {/* Peek at a person reads who this card is from here. */}
        <span data-peek-id={p.id} hidden />
        <div className="flex items-center gap-3.5 min-w-0">
          <UserAvatar userId={p.id} name={p.name} email={p.email} colorIndex={p.colorIndex} src={p.avatarUrl || undefined} useGravatar={p.useGravatar} size="lg" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0"><span className="text-[17px] font-semibold text-default break-words min-w-0"><Highlight text={p.name} /></span>{pinMark}</div>
            <div className="mt-1 flex items-center gap-1.5 flex-wrap">
              <V2AppPill label={p.appLabel} color={p.appColor} />
              {profilePill}
              {p.connectionError && <SignInPill p={p} onFix={onFix} />}
            </div>
          </div>
        </div>
        <div>
          <V2Status tone={st.tone}>{st.words}</V2Status>
          <div className="text-muted text-[13px] mt-1 break-words" title={st.lineTitle}>{st.line}</div>
        </div>
        <div className="flex gap-4 text-[13px]">
          <span><b className="text-[15px] text-default">{watched(p.watchTime)}</b><span className="text-muted"> watched</span></span>
          <span><b className="text-[15px] text-default">{p.addonCount}</b><span className="text-muted"> addons</span></span>
        </div>
      </V2Card>
      </SwipeActions>
    </V2Item>
  );
}

function PersonRow({ p, watching, syncing, itemProps, action, pinMark, profilePill, onFix }: CardParts) {
  const st = usePersonStatus(p, watching, syncing);
  return (
    <V2Item view="row" {...itemProps}>
      <UserAvatar userId={p.id} name={p.name} email={p.email} colorIndex={p.colorIndex} src={p.avatarUrl || undefined} useGravatar={p.useGravatar} size="md" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <b className="text-default truncate"><Highlight text={p.name} /></b>
          {pinMark}
          <V2AppPill label={p.appLabel} color={p.appColor} />
          {profilePill}
          {p.connectionError && <SignInPill p={p} onFix={onFix} />}
        </div>
        <div className="text-muted text-[12.5px] truncate" title={st.lineTitle}>{st.line}</div>
      </div>
      <div className="v2-col w-[190px]"><V2Status tone={st.tone}>{st.words}</V2Status></div>
      <div className="v2-col w-[130px] text-muted text-[13px]">{watched(p.watchTime)} watched</div>
      <div className="v2-col w-[80px] text-muted text-[13px]">{p.addonCount} addons</div>
      {action}
    </V2Item>
  );
}

// ---------------------------------------------------------------- profiles ----

type ProfileParts = {
  e: ProfileEntry;
  itemProps: (e: ProfileEntry) => Omit<React.ComponentProps<typeof V2Item>, 'view' | 'children'>;
  action: (e: ProfileEntry) => React.ReactNode;
  pinMark: React.ReactNode;
  onOpen?: (target: string, el: HTMLElement) => void;
};

function profileStatus(e: ProfileEntry): { tone: V2Tone; words: string } {
  if (e.state === 'tracked') return { tone: 'profile', words: `Counts for ${e.countsFor?.name || e.mainName}` };
  return { tone: e.state === 'untracked' ? 'off' : 'warn', words: STATE_WORDS[e.state] };
}

/** A profile's card: like a person's, with its Profile pill; a tap opens the pill's pop-up. */
function ProfileTile({ e, itemProps, action, pinMark, onOpen }: ProfileParts) {
  const st = profileStatus(e);
  const props = itemProps(e);
  return (
    <V2Item view="card" {...props} className={`h-full ${props.className ?? ''}`}>
      <V2Card action={action(e)}>
        <div className="flex items-center gap-3.5 min-w-0" data-profile-card={e.key}>
          <span className={e.state === 'tracked' ? '' : 'opacity-60'}><ProfileAvatar entry={e} /></span>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0"><span className="text-[17px] font-semibold text-default break-words min-w-0"><Highlight text={e.name} /></span>{pinMark}</div>
            <div className="mt-1 flex items-center gap-1.5 flex-wrap">
              <V2AppPill label={e.app} color={PROFILE_APP_COLOR[e.app]} />
              <ProfilePill v2 name={e.name} onOpen={(el) => onOpen?.(e.key, el)} />
            </div>
          </div>
        </div>
        <div>
          <V2Status tone={st.tone}>{st.words}</V2Status>
          <div className="text-muted text-[13px] mt-1 break-words">{lastSeenWords(e.lastSeen)}</div>
        </div>
        <div className="flex gap-4 text-[13px]">
          <span><b className="text-[15px] text-default">{watched(e.watchMinutes)}</b><span className="text-muted"> watched</span></span>
        </div>
      </V2Card>
    </V2Item>
  );
}

function ProfileRow({ e, itemProps, action, pinMark, onOpen }: ProfileParts) {
  const st = profileStatus(e);
  return (
    <V2Item view="row" {...itemProps(e)}>
      <span className={e.state === 'tracked' ? '' : 'opacity-60'}><ProfileAvatar entry={e} size="md" /></span>
      <div className="flex-1 min-w-0" data-profile-card={e.key}>
        <div className="flex items-center gap-2 min-w-0">
          <b className="text-default truncate"><Highlight text={e.name} /></b>
          {pinMark}
          <V2AppPill label={e.app} color={PROFILE_APP_COLOR[e.app]} />
          <ProfilePill v2 name={e.name} onOpen={(el) => onOpen?.(e.key, el)} />
        </div>
        <div className="text-muted text-[12.5px] truncate">{lastSeenWords(e.lastSeen)}</div>
      </div>
      <div className="v2-col w-[190px]"><V2Status tone={st.tone}>{st.words}</V2Status></div>
      <div className="v2-col w-[130px] text-muted text-[13px]">{watched(e.watchMinutes)} watched</div>
      <div className="v2-col w-[80px]" />
      {action(e)}
    </V2Item>
  );
}
