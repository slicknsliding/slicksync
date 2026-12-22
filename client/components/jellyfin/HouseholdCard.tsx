'use client';

// The household on one AIOStreams or AIOMetadata sign-in, as profiles - the
// Jellyfin counterpart of the Nuvio profiles card (components/user/
// ProfilesCard), and it looks and works the same way: collapsed until opened,
// one tile per profile, and picking one opens what can be done with it right
// underneath. The rules live in server/utils/jellyfinProfiles.js.

import { useCallback, useEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import {
  ChevronDownIcon, UserPlusIcon, EyeSlashIcon, EyeIcon, KeyIcon,
  QuestionMarkCircleIcon, ArrowTopRightOnSquareIcon, ArrowsPointingInIcon, PlusIcon, LockClosedIcon, LinkIcon, Squares2X2Icon,
} from '@heroicons/react/24/outline';
import { api, type HouseholdPersonal, type HouseholdProfile, type LimitsSummary } from '@/lib/api';
import { LimitsButton } from '@/components/user/LimitsButton';
import { avatarThumbUrl } from '@/lib/posterUrl';
import { copyToClipboard } from '@/lib/clipboard';
import { Badge, Button, Card, ConfirmModal, Modal, PasswordToggleButton, ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { Glide } from '@/components/ui/Glide';
import { MENU_ITEM, POPOVER_WIDTH, placeUnder, type Placement } from '@/components/user/ProfilesCard';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { useTVModal } from '@/components/tv/useTVModal';

// A PIN or password field with the eye to show what was typed.
function HiddenField(props: InputHTMLAttributes<HTMLInputElement>) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input {...props} type={visible ? 'text' : 'password'}
        className="w-full pl-4 pr-12 py-3 rounded-xl text-sm" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }} />
      <PasswordToggleButton visible={visible} onToggle={() => setVisible((v) => !v)} />
    </div>
  );
}

interface PendingAction {
  title: string;
  description: string;
  confirmText: string;
  variant?: 'default' | 'warning' | 'danger';
  run: () => Promise<void>;
  /** Where to go back to when it is cancelled. */
  back?: () => void;
}

const MAIN_ID = '__main';
// The chip under a tile names who it counts as; when that is the tile's own
// name (the main profile, a separated one) it would only say it twice.
const sameName = (a: string | null | undefined, b: string | null | undefined) =>
  (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();

const STATUS_TEXT: Record<HouseholdProfile['status'], string> = {
  tracked: 'Tracked with this person',
  own: 'Separated - its own person',
  untracked: 'Not tracked',
  'needs-pin': 'Needs its PIN to be tracked',
  'needs-sign-in': 'Needs the password to be tracked',
};

function Mark({ profile, size }: { profile: HouseholdProfile; size: number }) {
  const dim = profile.status === 'untracked' || profile.status === 'needs-pin' || profile.status === 'needs-sign-in';
  // Their picture on the server, where it has one (server/utils/serverAvatars.js).
  if (profile.avatarUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={avatarThumbUrl(profile.avatarUrl, size > 48 ? 'lg' : 'sm')}
        alt=""
        width={size}
        height={size}
        className={`shrink-0 rounded-full object-cover ${dim ? 'opacity-40 grayscale' : ''}`}
        style={{ width: size, height: size }}
        aria-hidden
      />
    );
  }
  return (
    <span
      className={`shrink-0 rounded-full flex items-center justify-center font-semibold ${dim ? 'opacity-40 grayscale' : ''}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.4),
        background: 'linear-gradient(135deg, rgba(170, 92, 195, 0.25) 0%, rgba(0, 164, 220, 0.22) 100%)',
        color: 'rgb(167, 214, 240)',
        boxShadow: 'inset 0 0 0 1.5px rgba(0, 164, 220, 0.35)',
      }}
      aria-hidden
    >
      {profile.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

export function HouseholdCard({ userId, personName, kindLabel, onPeopleChanged, embedded = false, onProfilesChanged, limits }: {
  /** The person whose sign-in the household was found on. */
  userId: string;
  personName: string;
  /** AIOStreams or AIOMetadata. */
  kindLabel: string;
  onPeopleChanged?: () => void;
  /** Inside HouseholdsCard: no card or collapse of its own, just this person's section. */
  embedded?: boolean;
  /** The Users page's overview of who has limits, for each tile's Limits pill. */
  limits?: Record<string, LimitsSummary>;
  /** Told whenever this household's profiles change, so HouseholdsCard's summary keeps up. */
  onProfilesChanged?: (profiles: HouseholdProfile[]) => void;
}) {
  // What this browser last saw, so the card is there with the page instead of
  // popping in after it; the load below refreshes it in place.
  const [profiles, setProfiles] = useState<HouseholdProfile[] | null>(
    () => api.peekGet<{ profiles: HouseholdProfile[] }>(`/jellyfin/users/${encodeURIComponent(userId)}/household`)?.profiles ?? null
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [signingIn, setSigningIn] = useState<HouseholdProfile | null>(null);
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  // Adding household users and changing PINs (server/utils/aioHousehold.js,
  // aiometadataHousehold.js): only for someone added with their configuration
  // password - and PINs on AIOMetadata only once it has them.
  const [canManage, setCanManage] = useState(false);
  const [canPin, setCanPin] = useState(false);
  const [serverKind, setServerKind] = useState<string | null>(null);
  // A protected AIOStreams takes new household users, PINs and sign-in
  // addresses only on its own page: this is that page.
  const [managedOn, setManagedOn] = useState<string | null>(null);
  // The configuration's main user, shown first like the Nuvio card's main profile.
  const [main, setMain] = useState<{ name: string; avatarUrl: string | null; limitId: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPin, setNewPin] = useState('');
  const [newHistory, setNewHistory] = useState<'own' | 'shared'>('own');
  const [pinFor, setPinFor] = useState<HouseholdProfile | null>(null);
  const [changedPin, setChangedPin] = useState('');
  // Household users kept separate, each with a sign-in address of their own
  // (AIOStreams only), by profile id.
  const [personal, setPersonal] = useState<Record<string, HouseholdPersonal>>({});
  const [newSeparate, setNewSeparate] = useState(false);
  const [addressFor, setAddressFor] = useState<HouseholdProfile | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => { setSelected(null); setPlacement(null); }, []);
  // TV: the remote stays inside a tile's menu while it is open, OK presses its rows, Back closes it.
  const isTV = useIsTV();
  useTVModal(isTV && selected !== null && placement !== null, popoverRef, closeMenu, true);

  const load = useCallback(async () => {
    try {
      const h = await api.getHousehold(userId);
      setProfiles(h.profiles);
      setCanManage(!!h.canManage);
      setCanPin(!!h.canPin);
      setServerKind(h.kind);
      setPersonal(h.personal || {});
      setManagedOn(h.managedOn || null);
      setMain(h.main || null);
      return h;
    } catch {
      setProfiles(null);
      return null;
    }
  }, [userId]);
  useEffect(() => { if (profiles) onProfilesChanged?.(profiles); }, [profiles, onProfilesChanged]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (selected === null) return;
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      // A press on a tile opens or closes its own menu - except on its Limits pill.
      const target = e.target as HTMLElement;
      if (target?.closest?.('[data-household-tile]') && !target.closest('[data-tile-limits]')) return;
      closeMenu();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeMenu(); };
    // Capture: pills (Limits and the rest) stop their presses from going
    // further, and a press on one still has to close the menu.
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', closeMenu, true);
    window.addEventListener('resize', closeMenu);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', closeMenu, true);
      window.removeEventListener('resize', closeMenu);
    };
  }, [selected, closeMenu]);

  const openMenu = (id: string, tile: HTMLElement) => {
    if (selected === id) { closeMenu(); return; }
    const circle = (tile.querySelector('[data-household-circle]') as HTMLElement | null)?.getBoundingClientRect() || tile.getBoundingClientRect();
    setSelected(id);
    setPlacement(placeUnder(circle, profiles?.find((p) => p.id === id)?.ownRows ? 270 : 200));
  };
  // A press anywhere on a tile but its Limits pill. Presses inside the Limits
  // box (a portal, whose events still come up through the tile) are its own.
  const onTileClick = (e: React.MouseEvent<HTMLElement>, id: string) => {
    const target = e.target as HTMLElement;
    if (!e.currentTarget.contains(target) || target.closest('[data-tile-limits]')) return;
    openMenu(id, e.currentTarget);
  };

  const perform = async (action: () => Promise<{ profiles: HouseholdProfile[] }>, message: string, peopleChange = false) => {
    closeMenu();
    setBusy(true);
    try {
      const next = await action();
      setProfiles(next.profiles);
      toast.success(message);
      if (peopleChange) onPeopleChanged?.();
    } catch (e: any) {
      toast.error(e?.message || 'Could not change that');
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  // "Their own rows": the menu stays open so the switch is seen to move. If AIOStreams
  // can't take it now the choice is kept and SlickSync tries again on its own.
  const changeOwnRows = async (p: HouseholdProfile, on: boolean) => {
    setBusy(true);
    try {
      const next = await api.setHouseholdOwnRows(p.id, on);
      setProfiles(next.profiles);
      if (next.error) toast.error(next.error);
      else toast.success(on ? `${p.name} now gets their own rows` : `${p.name} sees the shared rows again`);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
    }
  };

  const separate = (p: HouseholdProfile) => setPending({
    title: `Separate ${p.name}?`,
    description: `${p.name} becomes its own person on the Users list, with everything watched on the ${p.name} profile so far, and is read with its own sign-in from now on. You can merge it back any time.`,
    confirmText: 'Separate',
    run: () => perform(() => api.separateHouseholdProfile(p.id), `${p.name} is separated`, true),
  });

  const mergeBack = (p: HouseholdProfile) => setPending({
    title: `Merge ${p.person?.username || p.name} back into ${personName}?`,
    description: `Everything ${p.person?.username || p.name} recorded becomes part of ${personName}'s history again, labeled as the ${p.name} profile, and they leave the Users list. You can separate it again at any time.`,
    confirmText: 'Merge back',
    variant: 'warning',
    run: () => perform(() => api.mergeHouseholdProfileBack(p.id), `${p.name} merged back into ${personName}`, true),
  });

  const stopTracking = (p: HouseholdProfile) => setPending({
    title: `Stop tracking ${p.name}?`,
    description: `Nothing watched on ${p.name} is recorded from now on - no history, watch time or stats. What it has already recorded stays where it is.`,
    confirmText: 'Stop tracking',
    run: () => perform(() => api.trackHouseholdProfile(p.id, false), `${p.name} is no longer tracked`),
  });

  const submitSignIn = async () => {
    if (!signingIn) return;
    setBusy(true);
    try {
      const next = await api.signInHouseholdProfile(signingIn.id, { password, pin: pin.trim() || undefined });
      setProfiles(next.profiles);
      toast.success(`${signingIn.name} is tracked`);
      setSigningIn(null);
      setPassword('');
      setPin('');
    } catch (e: any) {
      toast.error(e?.message || 'Could not sign that profile in');
    } finally {
      setBusy(false);
    }
  };

  const submitAdd = async () => {
    setBusy(true);
    try {
      const name = newName.trim();
      const separateNow = newSeparate && serverKind !== 'aiometadata';
      const next = await api.addHouseholdUser(userId, { name, pin: newPin.trim() || null, history: newHistory, ...(separateNow ? { separate: true } : {}) });
      setProfiles(next.profiles);
      toast.success(next.tracked ? `${name} added and tracked` : `${name} added - sign them in to track them`);
      setAdding(false);
      setNewName('');
      setNewPin('');
      setNewHistory('own');
      setNewSeparate(false);
      // Their address is what they need next: show it.
      if (separateNow) {
        const h = await load();
        const added = h?.profiles.find((p) => p.name === name);
        if (added) setAddressFor(added);
      }
    } catch (e: any) {
      toast.error(e?.message || 'Could not add them');
    } finally {
      setBusy(false);
    }
  };

  const submitPin = async (value: string | null) => {
    if (!pinFor) return;
    setBusy(true);
    try {
      const next = await api.setHouseholdPin(pinFor.id, value);
      setProfiles(next.profiles);
      toast.success(value ? `${pinFor.name}'s PIN changed` : `${pinFor.name} has no PIN now`);
      if (!next.tracked) toast.error(`Sign ${pinFor.name} in again to keep tracking them`);
      setPinFor(null);
      setChangedPin('');
    } catch (e: any) {
      toast.error(e?.message || 'Could not change the PIN');
    } finally {
      setBusy(false);
    }
  };

  // Keep someone separate, stop, or renew their address. The address window
  // comes back afterwards, showing what it is now.
  const changeAddress = async (p: HouseholdProfile, mode: 'on' | 'off' | 'renew') => {
    setBusy(true);
    try {
      const next = await api.setHouseholdPersonalAddress(p.id, mode);
      setProfiles(next.profiles);
      setPersonal((prev) => ({ ...prev, [p.id]: next.personal }));
      toast.success(mode === 'off' ? `${p.name} is no longer kept separate` : mode === 'renew' ? `${p.name} has a new address` : `${p.name} is kept separate`);
    } catch (e: any) {
      toast.error(e?.message || 'Could not change that');
    } finally {
      setBusy(false);
      setPending(null);
      setAddressFor(p);
    }
  };

  const askAddress = (p: HouseholdProfile, mode: 'off' | 'renew') => {
    setAddressFor(null);
    setPending(mode === 'off' ? {
      title: `Stop keeping ${p.name} separate?`,
      description: `${p.name} shows up with everyone else again, and their own sign-in address stops working. Anyone using it has to sign in at the usual address instead.`,
      confirmText: 'Stop keeping separate',
      variant: 'warning',
      run: () => changeAddress(p, 'off'),
      back: () => setAddressFor(p),
    } : {
      title: `Give ${p.name} a new address?`,
      description: `${p.name} gets a new sign-in address. The old one stops working, so give them the new one and they have to sign in again with it.`,
      confirmText: 'New address',
      variant: 'warning',
      run: () => changeAddress(p, 'renew'),
      back: () => setAddressFor(p),
    });
  };

  const copyAddress = async (url: string) => {
    if (await copyToClipboard(url)) toast.success('Address copied');
    else toast.error('Couldn’t copy the address', { line: 'Select it and copy it by hand.' });
  };

  if (!profiles || (profiles.length === 0 && !canManage)) return null;
  // Only AIOStreams has personal addresses; the sign-in must give SlickSync the configuration.
  const canSeparate = canManage && serverKind !== 'aiometadata';
  const addressInfo = addressFor ? personal[addressFor.id] : undefined;

  const sel = profiles.find((p) => p.id === selected) || null;
  const tracked = profiles.filter((p) => p.status === 'tracked').length;
  // The main profile counts too, as it does on the Nuvio card.
  const shownCount = profiles.length + (main ? 1 : 0);
  const shownTracked = tracked + (main ? 1 : 0);
  const isOpen = embedded || open;

  const body = (
    <>
      {embedded ? (
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <h4 className="text-sm font-semibold text-default truncate">{personName}</h4>
          <Badge variant={kindLabel === 'AIOMetadata' ? 'aiometadata' : 'aiostreams'} size="sm">{kindLabel}</Badge>
          <span className="text-xs text-muted">{shownCount} {shownCount === 1 ? 'profile' : 'profiles'} · {shownTracked} tracked with {personName}</span>
        </div>
      ) : (
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => { setOpen((o) => !o); closeMenu(); }} aria-expanded={open} className="flex-1 min-w-0 flex items-center justify-between gap-4 text-left">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-default">
              {kindLabel} household <span className="text-muted font-normal">· {personName}</span>
            </h3>
            <p className="text-xs text-muted mt-0.5">
              {open
                ? `Everyone else on ${personName}'s ${kindLabel} sign-in counts as ${personName} until you separate them`
                : `${shownCount} ${shownCount === 1 ? 'profile' : 'profiles'} · ${shownTracked} tracked with ${personName}`}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {!open && (
              <span className="flex items-center gap-1.5">
                {profiles.slice(0, 6).map((p) => <Mark key={p.id} profile={p} size={26} />)}
              </span>
            )}
            <ChevronDownIcon className="w-5 h-5 text-muted transition-transform" style={{ transform: open ? 'rotate(180deg)' : 'none' }} />
          </div>
        </button>
        {open && (
          <Link href="/guides/add-jellyfin-account" className="text-muted hover:text-default transition-colors shrink-0" title="How profiles work" aria-label="How profiles work">
            <QuestionMarkCircleIcon className="w-5 h-5" />
          </Link>
        )}
      </div>
      )}

      {isOpen && (
        <div className={`${embedded ? 'mt-3' : 'mt-5'} grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2`}>
          {main && (
            <div className="flex flex-col items-center min-w-0 pb-2">
              <div
                data-household-tile
                data-household-main
                onClick={(e) => onTileClick(e, MAIN_ID)}
                className={`group w-full min-w-0 flex flex-col items-center gap-2 rounded-2xl px-2 pt-4 pb-2 cursor-pointer transition-colors ${
                  selected === MAIN_ID ? 'bg-surface-hover ring-1 ring-primary/50' : 'hover:bg-surface-hover'
                }`}
              >
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={selected === MAIN_ID}
                  className="flex flex-col items-center gap-2 min-w-0 max-w-full rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <span data-household-circle className="relative transition-transform group-hover:scale-105">
                    <Mark profile={{ id: MAIN_ID, name: main.name, status: 'tracked', person: null, avatarUrl: main.avatarUrl }} size={64} />
                    <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-full bg-primary-solid text-white">
                      Main
                    </span>
                  </span>
                  <span className="text-sm font-medium max-w-full truncate text-default">{main.name}</span>
                </button>
                <span data-tile-limits className="inline-flex max-w-full">
                  <LimitsButton id={main.limitId} name={personName} summary={limits?.[main.limitId] || null} />
                </span>
                {!sameName(personName, main.name) && (
                  <span className="inline-flex items-center rounded-full px-2 py-0.5 bg-surface-hover text-[11px] text-default max-w-full truncate">{personName}</span>
                )}
                <span className="text-[11px] text-subtle">Main profile</span>
              </div>
            </div>
          )}
          {profiles.map((p) => {
            const isSelected = p.id === selected;
            const caption = p.status === 'own' ? (p.person?.username || 'Its own person')
              : p.status === 'tracked' ? personName
              : p.status === 'untracked' ? 'Not tracked'
              : p.status === 'needs-pin' ? 'Needs its PIN' : 'Needs the password';
            const subline = p.status === 'own' ? 'Separated' : p.status === 'tracked' ? 'Merged' : null;
            return (
              // The tile: picture and name, its Limits pill, then who it
              // counts as - only when that is someone else - and how. The
              // picture and name are the button (keyboard, remote); a press
              // anywhere else on the tile opens its menu too, except on Limits.
              <div key={p.id} className="flex flex-col items-center min-w-0 pb-2">
              <div
                data-household-tile
                onClick={(e) => onTileClick(e, p.id)}
                className={`group w-full min-w-0 flex flex-col items-center gap-2 rounded-2xl px-2 pt-4 pb-2 cursor-pointer transition-colors ${
                  isSelected ? 'bg-surface-hover ring-1 ring-primary/50' : 'hover:bg-surface-hover'
                }`}
              >
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={isSelected}
                  className="flex flex-col items-center gap-2 min-w-0 max-w-full rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                <span data-household-circle className="relative transition-transform group-hover:scale-105">
                  <Mark profile={p} size={64} />
                  {p.status === 'untracked' && (
                    <span className="absolute inset-0 flex items-center justify-center"><EyeSlashIcon className="w-6 h-6 text-muted" /></span>
                  )}
                  {(p.status === 'needs-pin' || p.status === 'needs-sign-in') && (
                    <span className="absolute inset-0 flex items-center justify-center"><KeyIcon className="w-6 h-6 text-muted" /></span>
                  )}
                </span>
                <span className="text-sm font-medium max-w-full truncate text-default">{p.name}</span>
                </button>
                {p.limitId && (
                  <span data-tile-limits className="inline-flex max-w-full">
                    <LimitsButton id={p.limitId} name={p.name} summary={limits?.[p.limitId] || null} />
                  </span>
                )}
                {!sameName(caption, p.name) && (
                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 bg-surface-hover text-[11px] max-w-full truncate ${subline ? 'text-default' : 'text-muted'}`}>{caption}</span>
                )}
                {subline && <span className="text-[11px] text-subtle">{subline}</span>}
              </div>
              </div>
            );
          })}
          {canManage && managedOn && (
            <a
              href={managedOn}
              target="_blank"
              rel="noopener noreferrer"
              onClick={closeMenu}
              className="group flex flex-col items-center gap-2 rounded-2xl px-2 py-4 transition-colors hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span className="w-16 h-16 rounded-full flex items-center justify-center border-2 border-dashed border-default text-muted group-hover:text-default transition-colors">
                <ArrowTopRightOnSquareIcon className="w-6 h-6" />
              </span>
              <span className="text-sm font-medium text-default text-center">Add on {kindLabel}</span>
              <span className="inline-flex items-center rounded-full px-2 py-0.5 bg-surface-hover text-[11px] text-muted">Profile</span>
            </a>
          )}
          {canManage && !managedOn && (
            <button
              type="button"
              onClick={() => { closeMenu(); setAdding(true); }}
              className="group flex flex-col items-center gap-2 rounded-2xl px-2 py-4 transition-colors hover:bg-surface-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span className="w-16 h-16 rounded-full flex items-center justify-center border-2 border-dashed border-default text-muted group-hover:text-default transition-colors">
                <PlusIcon className="w-6 h-6" />
              </span>
              <span className="text-sm font-medium text-default">Add</span>
              <span className="inline-flex items-center rounded-full px-2 py-0.5 bg-surface-hover text-[11px] text-muted">Profile</span>
            </button>
          )}
        </div>
      )}

      {isOpen && canManage && managedOn && (
        <p className="text-xs text-muted mt-1">
          Your {kindLabel} only takes new profiles, PINs and sign-in addresses on its own page, under <span className="text-default">AIOStreams app → Profiles</span>. They show up here by themselves.
        </p>
      )}

      {selected === MAIN_ID && main && placement && typeof document !== 'undefined' && createPortal(
        <motion.div
          ref={popoverRef}
          role="menu"
          initial={{ opacity: 0, y: placement.above ? 4 : -4, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.12 }}
          className="popup-panel fixed z-[9999] rounded-2xl p-1.5"
          style={{ left: placement.left, top: placement.top, bottom: placement.bottom, width: POPOVER_WIDTH, transformOrigin: `${placement.arrowX}px ${placement.above ? '100%' : '0%'}` }}
        >
          <span
            aria-hidden
            className="popup-caret absolute w-3 h-3 rotate-45 bg-surface"
            style={{
              left: placement.arrowX - 6,
              ...(placement.above ? { bottom: -6, borderRightWidth: 1, borderBottomWidth: 1 } : { top: -6, borderLeftWidth: 1, borderTopWidth: 1 }),
            }}
          />
          <div className="px-3 pt-2 pb-2 mb-1 border-b border-default">
            <p className="text-sm font-semibold text-default truncate">{main.name}</p>
            <p className="text-xs text-muted mt-0.5">{personName}&apos;s main profile</p>
          </div>
          <Link href={`/users/${userId}`} className={MENU_ITEM} onClick={closeMenu} autoFocus>
            <ArrowTopRightOnSquareIcon className="w-4 h-4 text-muted" /> <span className="truncate">Open {personName}</span>
          </Link>
          <p className="px-3 py-2 text-xs text-subtle">The main profile always stays its own person.</p>
        </motion.div>,
        document.body,
      )}

      {sel && placement && typeof document !== 'undefined' && createPortal(
        <motion.div
          ref={popoverRef}
          role="menu"
          initial={{ opacity: 0, y: placement.above ? 4 : -4, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.12 }}
          className="popup-panel fixed z-[9999] rounded-2xl p-1.5"
          style={{ left: placement.left, top: placement.top, bottom: placement.bottom, width: POPOVER_WIDTH, transformOrigin: `${placement.arrowX}px ${placement.above ? '100%' : '0%'}` }}
        >
          <span
            aria-hidden
            className="popup-caret absolute w-3 h-3 rotate-45 bg-surface"
            style={{
              left: placement.arrowX - 6,
              ...(placement.above ? { bottom: -6, borderRightWidth: 1, borderBottomWidth: 1 } : { top: -6, borderLeftWidth: 1, borderTopWidth: 1 }),
            }}
          />
          <div className="px-3 pt-2 pb-2 mb-1 border-b border-default">
            <p className="text-sm font-semibold text-default truncate">{sel.name}</p>
            <p className="text-xs text-muted mt-0.5">{STATUS_TEXT[sel.status]}{personal[sel.id]?.separate ? ' · Kept separate' : ''}</p>
          </div>
          {sel.status === 'tracked' && (
            <button autoFocus className={MENU_ITEM} onClick={() => { closeMenu(); separate(sel); }}>
              <UserPlusIcon className="w-4 h-4 text-muted" /> Separate
            </button>
          )}
          {sel.status === 'own' && (
            <button autoFocus className={MENU_ITEM} onClick={() => { closeMenu(); mergeBack(sel); }}>
              <ArrowsPointingInIcon className="w-4 h-4 text-muted" /> <span className="truncate">Merge back into {personName}</span>
            </button>
          )}
          {sel.status === 'tracked' && (
            <button className={MENU_ITEM} onClick={() => { closeMenu(); stopTracking(sel); }}>
              <EyeSlashIcon className="w-4 h-4 text-muted" /> Stop tracking
            </button>
          )}
          {sel.status === 'untracked' && (
            <button autoFocus className={MENU_ITEM} onClick={() => perform(() => api.trackHouseholdProfile(sel.id, true), `${sel.name} is tracked again`)}>
              <EyeIcon className="w-4 h-4 text-muted" /> Track it again
            </button>
          )}
          {(sel.status === 'needs-pin' || sel.status === 'needs-sign-in') && (
            <button autoFocus className={MENU_ITEM} onClick={() => { closeMenu(); setSigningIn(sel); }}>
              <KeyIcon className="w-4 h-4 text-muted" /> Sign in
            </button>
          )}
          {canPin && managedOn && (
            <a href={managedOn} target="_blank" rel="noopener noreferrer" className={MENU_ITEM} onClick={closeMenu}>
              <LockClosedIcon className="w-4 h-4 text-muted" /> <span className="truncate">Change PIN on {kindLabel}</span><ArrowTopRightOnSquareIcon className="w-3.5 h-3.5 text-muted ml-auto shrink-0" />
            </a>
          )}
          {canPin && !managedOn && (
            <button className={MENU_ITEM} onClick={() => { closeMenu(); setPinFor(sel); }}>
              <LockClosedIcon className="w-4 h-4 text-muted" /> Change PIN
            </button>
          )}
          {canSeparate && managedOn && (
            <a href={managedOn} target="_blank" rel="noopener noreferrer" className={MENU_ITEM} onClick={closeMenu}>
              <LinkIcon className="w-4 h-4 text-muted" /> <span className="truncate">Own sign-in address on {kindLabel}</span><ArrowTopRightOnSquareIcon className="w-3.5 h-3.5 text-muted ml-auto shrink-0" />
            </a>
          )}
          {canSeparate && !managedOn && (
            <button className={MENU_ITEM} onClick={() => { closeMenu(); setAddressFor(sel); }}>
              <LinkIcon className="w-4 h-4 text-muted" /> Own sign-in address
            </button>
          )}
          {sel.status === 'own' && sel.person && (
            <Link href={`/users/${sel.person.id}`} className={MENU_ITEM} onClick={closeMenu}>
              <ArrowTopRightOnSquareIcon className="w-4 h-4 text-muted" /> Open {sel.person.username}
            </Link>
          )}
          {sel.ownRows && (() => {
            const { available, on, reason } = sel.ownRows;
            // A switch that is on can always be turned off, even when it can't be turned on right now.
            const locked = !available && !on;
            const note = available ? 'Recommendations and their own lists from AIOMetadata, in Jellyfin apps.'
              : reason === 'needs-name' ? null
              : reason === 'protected' ? 'This AIOStreams only takes this change on its own page.'
              : reason === 'several' ? 'There’s more than one AIOMetadata in this AIOStreams.'
              : 'Recommendations and their own lists from AIOMetadata, in Jellyfin apps.';
            return (
              <div className="mt-1 pt-2 px-3 pb-2 border-t border-default flex items-start gap-3">
                <Squares2X2Icon className="w-4 h-4 text-muted mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className={`text-sm ${locked ? 'text-muted' : 'text-default'}`}>Their own rows</p>
                  <p className="text-xs text-muted mt-0.5">
                    {note ?? <>AIOMetadata doesn’t know “{sel.name}” yet. Add {sel.name} under <strong>Also known as (AIOStreams)</strong> in AIOMetadata, then turn this on.</>}
                  </p>
                </div>
                <ToggleSwitch size="sm" checked={on} onChange={() => changeOwnRows(sel, !on)} title="Their own rows" disabled={busy || locked} className="shrink-0 mt-0.5" />
              </div>
            );
          })()}
        </motion.div>,
        document.body,
      )}

      <ConfirmModal
        isOpen={!!pending}
        onClose={() => { if (!busy) { pending?.back?.(); setPending(null); } }}
        onConfirm={() => { pending?.run(); }}
        title={pending?.title || ''}
        description={pending?.description || ''}
        confirmText={pending?.confirmText}
        variant={pending?.variant || 'default'}
        isLoading={busy}
      />

      <Modal isOpen={adding} onClose={() => { if (!busy) setAdding(false); }} title={`Add someone to ${personName}'s ${kindLabel}`}>
        <form onSubmit={(e) => { e.preventDefault(); submitAdd(); }} className="space-y-4">
          <p className="text-sm text-muted">They show up in every {kindLabel} and Jellyfin app signed in to this configuration, and are tracked here with {personName} straight away.</p>
          <div>
            <label htmlFor="household-new-name" className="block text-sm font-medium mb-2 text-default">Name</label>
            <input id="household-new-name" value={newName} maxLength={32} onChange={(e) => setNewName(e.target.value)}
              className="w-full px-4 py-3 rounded-xl text-sm" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }} />
          </div>
          {canPin && (
          <div>
            <label htmlFor="household-new-pin" className="block text-sm font-medium mb-2 text-default">PIN <span className="text-muted font-normal">(optional, 4 to 12 digits)</span></label>
            <HiddenField id="household-new-pin" inputMode="numeric" autoComplete="new-password" value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ''))} />
          </div>
          )}
          {serverKind !== 'aiometadata' && (
          <div className="space-y-2">
            <p className="text-sm font-medium text-default">History</p>
            {([['own', 'Their own', 'Their own Continue Watching and watched marks, and their own trackers.'], ['shared', `Shared with ${personName}`, `One history with ${personName}, using ${personName}'s trackers.`]] as const).map(([value, label, hint]) => (
              <label key={value} className="flex items-start gap-2 text-sm cursor-pointer">
                <input type="radio" name="household-history" className="mt-1" aria-label={label} checked={newHistory === value} onChange={() => setNewHistory(value)} />
                <span><span className="text-default">{label}</span><span className="block text-xs text-muted">{hint}</span></span>
              </label>
            ))}
          </div>
          )}
          {serverKind !== 'aiometadata' && (
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-default">Keep this person separate</p>
              <p className="text-xs text-muted mt-0.5">They get a sign-in address of their own and see nobody else. Others don&apos;t see them either.</p>
            </div>
            <ToggleSwitch checked={newSeparate} onChange={() => setNewSeparate((v) => !v)} title="Keep this person separate" disabled={busy} className="shrink-0 mt-0.5" />
          </div>
          )}
          <div className="flex gap-3 justify-end">
            <Button variant="secondary" type="button" onClick={() => setAdding(false)} disabled={busy}>Cancel</Button>
            <Button variant="primary" type="submit" isLoading={busy} disabled={!newName.trim()}>Add</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!pinFor} onClose={() => { if (!busy) setPinFor(null); }} title={pinFor ? `${pinFor.name}'s PIN` : ''}>
        <form onSubmit={(e) => { e.preventDefault(); submitPin(changedPin.trim()); }} className="space-y-4">
          <p className="text-sm text-muted">The new PIN works in every app straight away. SlickSync signs {pinFor?.name} in once with it to keep tracking them.</p>
          <div>
            <label htmlFor="household-change-pin" className="block text-sm font-medium mb-2 text-default">New PIN <span className="text-muted font-normal">(4 to 12 digits)</span></label>
            <HiddenField id="household-change-pin" inputMode="numeric" autoComplete="new-password" value={changedPin} onChange={(e) => setChangedPin(e.target.value.replace(/\D/g, ''))} />
          </div>
          <div className="flex gap-3 justify-between flex-wrap">
            <Button variant="ghost" type="button" onClick={() => submitPin(null)} disabled={busy}>Remove the PIN</Button>
            <div className="flex gap-3">
              <Button variant="secondary" type="button" onClick={() => setPinFor(null)} disabled={busy}>Cancel</Button>
              <Button variant="primary" type="submit" isLoading={busy} disabled={changedPin.trim().length < 4}>Change PIN</Button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!addressFor} onClose={() => { if (!busy) setAddressFor(null); }} title={addressFor ? `${addressFor.name}'s own sign-in address` : ''}>
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-default">Keep this person separate</p>
              <p className="text-xs text-muted mt-0.5">{addressFor?.name} gets a sign-in address of their own and sees nobody else in their apps. Nobody else sees them either.</p>
            </div>
            <ToggleSwitch
              checked={!!addressInfo?.separate}
              onChange={() => { if (addressFor) { if (addressInfo?.separate) askAddress(addressFor, 'off'); else changeAddress(addressFor, 'on'); } }}
              title="Keep this person separate"
              disabled={busy}
              className="shrink-0 mt-0.5"
            />
          </div>
          {addressInfo?.separate && addressInfo.url && (
            <div className="space-y-2">
              <label htmlFor="household-own-address" className="block text-sm font-medium text-default">Their address</label>
              <input id="household-own-address" readOnly value={addressInfo.url} onFocus={(e) => e.currentTarget.select()}
                className="w-full px-4 py-3 rounded-xl text-sm" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }} />
              <div className="flex gap-3 flex-wrap">
                <Button variant="secondary" type="button" onClick={() => copyAddress(addressInfo.url!)} disabled={busy}>Copy</Button>
                <Button variant="ghost" type="button" onClick={() => addressFor && askAddress(addressFor, 'renew')} disabled={busy}>New address</Button>
              </div>
            </div>
          )}
          {addressInfo?.separate && !addressInfo.url && (
            <div className="space-y-2">
              <p className="text-xs text-muted">They are kept separate in AIOStreams but have no address of their own yet.</p>
              <Button variant="secondary" type="button" onClick={() => addressFor && changeAddress(addressFor, 'renew')} isLoading={busy}>Give them an address</Button>
            </div>
          )}
          <p className="text-xs text-muted">
            At their address they still sign in with the setup&apos;s password. If this AIOStreams allows PIN sign-in and their PIN has 6 or more digits, the PIN alone is enough.
            A new address, or switching this off, stops the old address working.
          </p>
          <div className="flex gap-3 justify-end">
            <Button variant="secondary" type="button" onClick={() => setAddressFor(null)} disabled={busy}>Done</Button>
          </div>
        </div>
      </Modal>

      <Modal isOpen={!!signingIn} onClose={() => { if (!busy) setSigningIn(null); }} title={signingIn ? `Sign in ${signingIn.name}` : ''}>
        <form onSubmit={(e) => { e.preventDefault(); submitSignIn(); }} className="space-y-4">
          <p className="text-sm text-muted">
            {signingIn?.status === 'needs-pin'
              ? `${signingIn?.name} has a PIN. Enter the configuration password and their PIN once, and SlickSync keeps a sign-in for them - neither is stored.`
              : `Enter the configuration password once, and SlickSync keeps a sign-in for ${signingIn?.name} - the password is not stored.`}
          </p>
          <div>
            <label htmlFor="household-password" className="block text-sm font-medium mb-2 text-default">Configuration password</label>
            <HiddenField id="household-password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {signingIn?.status === 'needs-pin' && (
            <div>
              <label htmlFor="household-pin" className="block text-sm font-medium mb-2 text-default">{signingIn.name}&apos;s PIN</label>
              <HiddenField id="household-pin" inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} />
            </div>
          )}
          <div className="flex gap-3 justify-end">
            <Button variant="secondary" type="button" onClick={() => setSigningIn(null)} disabled={busy}>Cancel</Button>
            <Button variant="primary" type="submit" isLoading={busy}>Sign in</Button>
          </div>
        </form>
      </Modal>
    </>
  );

  return embedded ? <div>{body}</div> : <Card padding="lg">{body}</Card>;
}

/**
 * Everyone's AIOStreams and AIOMetadata household profiles in one card, the
 * way "Nuvio profiles" is one card: collapsed by default, each person's
 * household its own section inside. Shows only when someone has a household.
 */
export function HouseholdsCard({ owners, onPeopleChanged, limits }: {
  owners: { id: string; name: string; kindLabel: string }[];
  onPeopleChanged?: () => void;
  limits?: Record<string, LimitsSummary>;
}) {
  const [open, setOpen] = useState(false);
  const [manageable, setManageable] = useState<Record<string, boolean>>({});
  const [byOwner, setByOwner] = useState<Record<string, HouseholdProfile[]>>(() => Object.fromEntries(
    owners.map((o) => [o.id, api.peekGet<{ profiles: HouseholdProfile[] }>(`/jellyfin/users/${encodeURIComponent(o.id)}/household`)?.profiles ?? []])
  ));
  const ownerKey = owners.map((o) => o.id).join(',');
  useEffect(() => {
    let live = true;
    Promise.all(owners.map((o) => api.getHousehold(o.id).then((h) => [o.id, h.profiles || [], !!h.canManage] as const).catch(() => [o.id, [] as HouseholdProfile[], false] as const)))
      .then((rows) => {
        if (!live) return;
        setByOwner(Object.fromEntries(rows.map(([id, profiles]) => [id, profiles])));
        setManageable(Object.fromEntries(rows.map(([id, , can]) => [id, can])));
      });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  const update = useCallback((id: string, profiles: HouseholdProfile[]) => {
    setByOwner((prev) => (prev[id] === profiles ? prev : { ...prev, [id]: profiles }));
  }, []);

  const withHousehold = owners.filter((o) => (byOwner[o.id] || []).length > 0 || manageable[o.id]);
  if (withHousehold.length === 0) return null;
  const all = withHousehold.flatMap((o) => byOwner[o.id]);
  // Each of them also has their main profile, the first tile on their card.

  return (
    <Card padding="lg">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex-1 min-w-0 flex items-center justify-between gap-4 text-left">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-default">AIOStreams &amp; AIOMetadata profiles</h3>
            <p className="text-xs text-muted mt-0.5 truncate">
              {open
                ? 'Everyone else on an AIOStreams or AIOMetadata sign-in counts as that person until you separate them'
                : `${all.length + withHousehold.length} ${all.length + withHousehold.length === 1 ? 'profile' : 'profiles'} · ${withHousehold.length === 1 ? withHousehold[0].name : `${withHousehold.length} people`}`}
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {!open && (
              <span className="flex items-center gap-1.5">
                {all.slice(0, 6).map((p) => <Mark key={p.id} profile={p} size={26} />)}
              </span>
            )}
            <ChevronDownIcon className="w-5 h-5 text-muted transition-transform" style={{ transform: open ? 'rotate(180deg)' : 'none' }} />
          </div>
        </button>
        {open && (
          <Link href="/guides/add-jellyfin-account" className="text-muted hover:text-default transition-colors shrink-0" title="How profiles work" aria-label="How profiles work">
            <QuestionMarkCircleIcon className="w-5 h-5" />
          </Link>
        )}
      </div>
      <Glide open={open}>
        <div className="mt-5 space-y-6">
          {withHousehold.map((o) => (
            <HouseholdCard
              key={o.id}
              embedded
              userId={o.id}
              personName={o.name}
              kindLabel={o.kindLabel}
              onPeopleChanged={onPeopleChanged}
              onProfilesChanged={(p) => update(o.id, p)}
              limits={limits}
            />
          ))}
        </div>
      </Glide>
    </Card>
  );
}
