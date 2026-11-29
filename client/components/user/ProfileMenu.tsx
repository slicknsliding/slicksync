'use client';

// What can be done with a profile on the Users page, for the profile cards and
// for a separated profile's person card: the pop-up the Profile pill opens, the
// card's own button and switch, and the windows they lead to (confirm, PIN,
// sign in, add a household user, a household user's PIN and own address).
// It holds no list of its own: the page passes what it read, and gets each
// new answer back (onView / onHousehold). The rules live in
// server/utils/nuvioProfiles.js, stremioProfiles.js and jellyfinProfiles.js.

import { forwardRef, useImperativeHandle, useRef, useState, type InputHTMLAttributes } from 'react';
import Link from 'next/link';
import {
  ArrowTopRightOnSquareIcon, ArrowUturnLeftIcon, ArrowsPointingInIcon, ChevronLeftIcon, EyeIcon, EyeSlashIcon, KeyIcon,
  LinkIcon, LockClosedIcon, SparklesIcon, Squares2X2Icon, UserIcon,
} from '@heroicons/react/24/outline';
import { api, type HouseholdProfile, type ProfilesView, type User } from '@/lib/api';
import { copyToClipboard } from '@/lib/clipboard';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { Button, ConfirmModal, Modal, PasswordToggleButton, ToggleSwitch, UserAvatar } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import type { HouseholdData, ProfileAction, ProfileEntry, SeparatedProfile } from './profileEntries';

export const MENU_ITEM = 'w-full flex items-center gap-2.5 px-3 py-2 text-sm text-default rounded-lg hover:bg-surface-hover focus:bg-surface-hover focus:outline-none transition-colors text-left';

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

function count(n: number) {
  return n === 1 ? '1 title' : `${n.toLocaleString()} titles`;
}
const titles = (t: { movies: number; episodes: number }) => count(t.movies + t.episodes);

export interface ProfileMenuHandle {
  /** The Profile pop-up beside `el`: a profile card's (its key) or a separated profile's person card ("person:<id>"). */
  open: (target: string, el: HTMLElement) => void;
  /** A card's own button or switch. `el` is where a PIN box opens, for a locked profile. */
  act: (key: string, action: ProfileAction, el?: HTMLElement) => void;
  /** Add a household user to this person's AIOStreams or AIOMetadata. */
  add: (ownerId: string) => void;
}

type Account = { view: ProfilesView; profile: ProfilesView['profiles'][number] };

export const ProfileMenu = forwardRef<ProfileMenuHandle, {
  entries: ProfileEntry[];
  separated: Map<string, SeparatedProfile>;
  views: Record<string, ProfilesView | undefined>;
  households: Record<string, HouseholdData | undefined>;
  users: User[];
  onView: (anchorId: string, view: ProfilesView) => void;
  onHousehold: (ownerId: string, patch: Partial<HouseholdData>) => void;
  /** People were added, merged away or brought back. */
  onPeopleChanged: () => void;
}>(function ProfileMenu({ entries, separated, views, households, users, onView, onHousehold, onPeopleChanged }, ref) {
  const [popup, setPopup] = useState<{ target: string; el: HTMLElement; step: 'main' | 'move' } | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const pinRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState('');
  // Households: signing a user in, a new one, a PIN, an own address.
  const [signingIn, setSigningIn] = useState<{ ownerId: string; profile: HouseholdProfile } | null>(null);
  const [password, setPassword] = useState('');
  const [signPin, setSignPin] = useState('');
  const [adding, setAdding] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newPin, setNewPin] = useState('');
  const [newHistory, setNewHistory] = useState<'own' | 'shared'>('own');
  const [newSeparate, setNewSeparate] = useState(false);
  const [pinFor, setPinFor] = useState<{ ownerId: string; profile: HouseholdProfile } | null>(null);
  const [changedPin, setChangedPin] = useState('');
  const [addressFor, setAddressFor] = useState<{ ownerId: string; profile: HouseholdProfile } | null>(null);

  const userName = (id: string | null | undefined) => users.find((u) => u.id === id)?.username || 'someone';
  const close = () => { setPopup(null); setPin(''); setPinError(''); };

  const account = (w: { anchorId: string; index?: number }): Account | null => {
    const view = views[w.anchorId];
    const profile = view?.profiles.find((p) => p.index === w.index);
    return view && profile ? { view, profile } : null;
  };
  const householdOf = (w: { anchorId: string; profileId?: string }) => {
    const data = households[w.anchorId];
    const profile = data?.profiles.find((p) => p.id === w.profileId);
    return data && profile ? { data, profile } : null;
  };

  const perform = async (anchorId: string, action: () => Promise<ProfilesView>, message: string, peopleChange = false) => {
    close();
    setBusy(true);
    try {
      onView(anchorId, await action());
      toast.success(message);
      if (peopleChange) onPeopleChanged();
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
      setPending(null);
    }
  };
  const performHousehold = async (ownerId: string, action: () => Promise<{ profiles: HouseholdProfile[] }>, message: string, peopleChange = false) => {
    close();
    setBusy(true);
    try {
      const next = await action();
      onHousehold(ownerId, { profiles: next.profiles });
      toast.success(message);
      if (peopleChange) onPeopleChanged();
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  // ---- the actions, the same ones the old profile sections had -------------

  const separate = (w: SeparatedProfile | ProfileEntry) => {
    if (w.source === 'household') {
      const name = w.name;
      setPending({
        title: `Separate ${name}?`,
        description: `${name} becomes its own person on the Users list, with everything watched on the ${name} profile so far, and is read with its own sign-in from now on. You can merge it back any time.`,
        confirmText: 'Separate',
        run: () => performHousehold(w.anchorId, () => api.separateHouseholdProfile(w.profileId!), `${name} is separated`, true),
      });
      return;
    }
    const a = account(w);
    if (!a) return;
    const { profile, view } = a;
    const name = w.name;
    const run = () => perform(w.anchorId, () => api.giveProfileOwnPerson(w.anchorId, profile.index), `${name} is separated`, true);
    if (profile.merged) {
      setPending({
        title: `Separate ${name}?`,
        description: `${name} becomes its own person again - ${profile.merged.donorUsername}, with everything they had before it was merged - and anything watched on it since then goes with them. You can merge it back any time.`,
        confirmText: 'Separate',
        run,
      });
      return;
    }
    const moving = profile.ownerId && profile.titles.movies + profile.titles.episodes > 0;
    const from = view.persons.find((p) => p.id === profile.ownerId)?.username || userName(profile.ownerId);
    setPending({
      title: `Separate ${name}?`,
      description: `${name} gets its own history: it joins the Users list as its own person${moving ? `, and the ${titles(profile.titles)} watched on it move there from ${from}` : ''}.${profile.usesPrimaryAddons ? '' : ' It also gets that profile\'s own addons to manage.'} You can merge it back any time.`,
      confirmText: 'Separate',
      run,
    });
  };

  const moveTo = (w: SeparatedProfile | ProfileEntry, target: string) => {
    const a = account(w);
    if (!a) return;
    const { profile, view } = a;
    const name = w.name;
    const to = view.persons.find((p) => p.id === target)?.username || userName(target);
    if (profile.ownPersonId) {
      const donor = view.persons.find((p) => p.id === profile.ownPersonId);
      const donorName = donor?.username || name;
      setPending({
        title: `Merge ${donorName} back into ${to}?`,
        description: `${donorName}'s history (${titles({ movies: donor?.movies || 0, episodes: donor?.episodes || 0 })}) becomes part of ${to}'s again, and anything watched on the ${name} profile goes to ${to}. ${donorName} leaves the Users list - you can separate the profile again at any time.`,
        confirmText: 'Merge back',
        variant: 'warning',
        run: () => perform(w.anchorId, () => api.setProfileOwner(w.anchorId, profile.index, target), `${name} merged back into ${to}`, true),
      });
      return;
    }
    const moving = profile.ownerId && profile.titles.movies + profile.titles.episodes > 0;
    const from = view.persons.find((p) => p.id === profile.ownerId)?.username || userName(profile.ownerId);
    setPending({
      title: `Count ${name} for ${to}?`,
      description: moving
        ? `The ${titles(profile.titles)} watched on ${name} move from ${from} to ${to}, and anything watched on it from now on counts for ${to}.`
        : `Anything watched on ${name} from now on counts for ${to}.`,
      confirmText: `Count for ${to}`,
      run: () => perform(w.anchorId, () => api.setProfileOwner(w.anchorId, profile.index, target), `${name} now counts for ${to}`),
    });
  };

  const mergeBack = (w: SeparatedProfile) => {
    if (w.source === 'account') { moveTo(w, w.anchorId); return; }
    const h = householdOf(w);
    if (!h) return;
    const who = h.profile.person?.username || w.name;
    setPending({
      title: `Merge ${who} back into ${w.mainName}?`,
      description: `Everything ${who} recorded becomes part of ${w.mainName}'s history again, labeled as the ${w.name} profile, and they leave the Users list. You can separate it again at any time.`,
      confirmText: 'Merge back',
      variant: 'warning',
      run: () => performHousehold(w.anchorId, () => api.mergeHouseholdProfileBack(w.profileId!), `${w.name} merged back into ${w.mainName}`, true),
    });
  };

  const stopTracking = (e: ProfileEntry) => {
    const name = e.name;
    setPending({
      title: `Stop tracking ${name}?`,
      description: `Nothing watched on ${name} is recorded from now on - no history, watch time or stats, for anyone. What it has already recorded stays where it is.`,
      confirmText: 'Stop tracking',
      run: () => (e.source === 'household'
        ? performHousehold(e.anchorId, () => api.trackHouseholdProfile(e.profileId!, false), `${name} is no longer tracked`)
        : perform(e.anchorId, () => api.setProfileOwner(e.anchorId, e.index!, 'skip'), `${name} is no longer tracked`)),
    });
  };

  const track = (e: ProfileEntry) => (e.source === 'household'
    ? performHousehold(e.anchorId, () => api.trackHouseholdProfile(e.profileId!, true), `${e.name} is tracked again`)
    : perform(e.anchorId, () => api.setProfileOwner(e.anchorId, e.index!, 'default'), `${e.name} is tracked again`));

  // A wrong PIN is said right under the box, and the pop-up stays open for another try.
  const unlock = async (e: ProfileEntry) => {
    if (!/^\d{4,8}$/.test(pin.trim())) { setPinError("Enter the profile's PIN first"); return; }
    setBusy(true);
    try {
      const next = await api.unlockProfile(e.anchorId, e.index!, pin.trim());
      close();
      onView(e.anchorId, next);
      toast.success(`${e.name} is unlocked`);
    } catch (err) {
      setPin('');
      setPinError(err instanceof Error && err.message ? err.message : "That PIN didn't open the profile");
    } finally {
      setBusy(false);
    }
  };

  const openSignIn = (e: ProfileEntry) => {
    const h = householdOf(e);
    if (h) { close(); setSigningIn({ ownerId: e.anchorId, profile: h.profile }); }
  };

  const submitSignIn = async () => {
    if (!signingIn) return;
    setBusy(true);
    try {
      const next = await api.signInHouseholdProfile(signingIn.profile.id, { password, pin: signPin.trim() || undefined });
      onHousehold(signingIn.ownerId, { profiles: next.profiles });
      toast.success(`${signingIn.profile.name} is tracked`);
      setSigningIn(null);
      setPassword('');
      setSignPin('');
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not sign that profile in');
    } finally {
      setBusy(false);
    }
  };

  const addingData = adding ? households[adding] : undefined;
  const addingOwner = adding ? users.find((u) => u.id === adding) : undefined;
  const addingKind = addingOwner?.jellyfinServerKind === 'aiometadata' ? 'AIOMetadata' : 'AIOStreams';
  const submitAdd = async () => {
    if (!adding) return;
    const ownerId = adding;
    setBusy(true);
    try {
      const name = newName.trim();
      const separateNow = newSeparate && addingData?.kind !== 'aiometadata';
      const next = await api.addHouseholdUser(ownerId, { name, pin: newPin.trim() || null, history: newHistory, ...(separateNow ? { separate: true } : {}) });
      onHousehold(ownerId, { profiles: next.profiles });
      toast.success(next.tracked ? `${name} added and tracked` : `${name} added - sign them in to track them`);
      setAdding(null);
      setNewName('');
      setNewPin('');
      setNewHistory('own');
      setNewSeparate(false);
      // Their address is what they need next: show it.
      if (separateNow) {
        const h = await api.getHousehold(ownerId);
        onHousehold(ownerId, { profiles: h.profiles, personal: h.personal || {} });
        const added = h.profiles.find((p) => p.name === name);
        if (added) setAddressFor({ ownerId, profile: added });
      }
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not add them');
    } finally {
      setBusy(false);
    }
  };

  const submitPin = async (value: string | null) => {
    if (!pinFor) return;
    setBusy(true);
    try {
      const next = await api.setHouseholdPin(pinFor.profile.id, value);
      onHousehold(pinFor.ownerId, { profiles: next.profiles });
      toast.success(value ? `${pinFor.profile.name}'s PIN changed` : `${pinFor.profile.name} has no PIN now`);
      if (!next.tracked) toast.error(`Sign ${pinFor.profile.name} in again to keep tracking them`);
      setPinFor(null);
      setChangedPin('');
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change the PIN');
    } finally {
      setBusy(false);
    }
  };

  // Keep someone separate, stop, or renew their address. The address window
  // comes back afterwards, showing what it is now.
  const changeAddress = async (ownerId: string, p: HouseholdProfile, mode: 'on' | 'off' | 'renew') => {
    setBusy(true);
    try {
      const next = await api.setHouseholdPersonalAddress(p.id, mode);
      onHousehold(ownerId, { profiles: next.profiles, personal: { ...(households[ownerId]?.personal || {}), [p.id]: next.personal } });
      toast.success(mode === 'off' ? `${p.name} is no longer kept separate` : mode === 'renew' ? `${p.name} has a new address` : `${p.name} is kept separate`);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
      setPending(null);
      setAddressFor({ ownerId, profile: p });
    }
  };
  const askAddress = (ownerId: string, p: HouseholdProfile, mode: 'off' | 'renew') => {
    setAddressFor(null);
    setPending(mode === 'off' ? {
      title: `Stop keeping ${p.name} separate?`,
      description: `${p.name} shows up with everyone else again, and their own sign-in address stops working. Anyone using it has to sign in at the usual address instead.`,
      confirmText: 'Stop keeping separate',
      variant: 'warning',
      run: () => changeAddress(ownerId, p, 'off'),
      back: () => setAddressFor({ ownerId, profile: p }),
    } : {
      title: `Give ${p.name} a new address?`,
      description: `${p.name} gets a new sign-in address. The old one stops working, so give them the new one and they have to sign in again with it.`,
      confirmText: 'New address',
      variant: 'warning',
      run: () => changeAddress(ownerId, p, 'renew'),
      back: () => setAddressFor({ ownerId, profile: p }),
    });
  };

  // "Their own rows": the pop-up stays open so the switch is seen to move.
  const changeOwnRows = async (ownerId: string, p: HouseholdProfile, on: boolean) => {
    setBusy(true);
    try {
      const next = await api.setHouseholdOwnRows(p.id, on);
      onHousehold(ownerId, { profiles: next.profiles });
      if (next.error) toast.error(next.error);
      else toast.success(on ? `${p.name} now gets their own rows` : `${p.name} sees the shared rows again`);
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
    }
  };

  const openAt = (target: string, el: HTMLElement) => {
    setPin('');
    setPinError('');
    if (popup && popup.target === target && popup.el === el) { close(); return; }
    anchorRef.current = el;
    setPopup({ target, el, step: 'main' });
  };

  useImperativeHandle(ref, () => ({
    open: openAt,
    act: (key, action, el) => {
      const e = entries.find((x) => x.key === key);
      if (!e) return;
      if (action === 'separate') separate(e);
      else if (action === 'track') void track(e);
      else if (action === 'stop') stopTracking(e);
      else if (action === 'sign-in') openSignIn(e);
      else if (action === 'unlock' && el) openAt(key, el);
    },
    add: (ownerId) => { close(); setAdding(ownerId); },
  }));

  // ---- the pop-up -----------------------------------------------------------

  const entry = popup && !popup.target.startsWith('person:') ? entries.find((x) => x.key === popup.target) || null : null;
  const personId = popup?.target.startsWith('person:') ? popup.target.slice(7) : null;
  const sep = personId ? separated.get(personId) || null : null;
  const where: ProfileEntry | SeparatedProfile | null = entry || sep;
  const acc = where?.source === 'account' ? account(where) : null;
  const hh = where?.source === 'household' ? householdOf(where) : null;
  const hhData = where?.source === 'household' ? households[where.anchorId] : undefined;

  // Who else it can count for: the others on the same login or account.
  const targets = (() => {
    if (!acc || !where) return [];
    const p = acc.profile;
    if (p.locked && !p.ownPersonId) return [];
    return acc.view.persons.filter((x) => x.id !== p.ownerId && x.id !== p.ownPersonId);
  })();

  let line = '';
  if (where) {
    const on = `A profile on ${where.mainName}’s ${where.app} account.`;
    if (sep) line = `Its own person, from a profile on ${where.mainName}’s ${where.app} account.`;
    else if (entry?.state === 'tracked') line = `${on} What is watched on it counts for ${entry.countsFor?.name || where.mainName}.`;
    else if (entry?.state === 'untracked') line = `${on} Nothing watched on it is recorded.`;
    else if (entry?.state === 'locked') line = `${on} It has a PIN: enter it once so SlickSync can read it.`;
    else if (entry?.state === 'needs-pin') line = `${on} It has a PIN: sign it in once to track it.`;
    else line = `${on} Sign it in once to track it.`;
  }

  const kindLabel = where?.app || 'AIOStreams';
  const canPin = !!hhData?.canPin;
  const canSeparateAddress = !!hhData?.canManage && hhData?.kind !== 'aiometadata';
  const managedOn = hhData?.managedOn || null;
  const openPerson = entry ? (entry.countsFor || { id: entry.anchorId, name: entry.mainName }) : null;

  const popupNode = popup && where && (
    <AnchoredPopup anchorRef={anchorRef} onClose={close} width={262} caret closeButton={false} label={`${where.name} profile`} initialFocusRef={entry?.state === 'locked' ? pinRef : undefined}>
      {popup.step === 'move' ? (
        <div className="-m-2.5">
          <button type="button" className={MENU_ITEM} onClick={() => setPopup({ ...popup, step: 'main' })}>
            <ChevronLeftIcon className="w-4 h-4 text-muted" /> <span className="font-semibold truncate">Count {where.name} for…</span>
          </button>
          <div className="my-1 border-t border-default" />
          {targets.map((p) => (
            <button key={p.id} type="button" className={MENU_ITEM} onClick={() => { close(); moveTo(where, p.id); }}>
              <UserAvatar userId={p.id} name={p.username} email={p.email || undefined} src={p.avatarUrl || undefined} useGravatar={p.useGravatar} colorIndex={p.colorIndex} size="xs" />
              <span className="truncate">{sep && p.id === where.anchorId ? `Merge back into ${p.username}` : p.username}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="-m-2.5">
          <div className="px-3 pt-2 pb-2 mb-1 border-b border-default">
            <p className="text-sm font-semibold text-default truncate">{sep ? userName(personId) : where.name}</p>
            <p className="text-xs text-muted mt-0.5 leading-snug">{line}{hh && hhData?.personal?.[hh.profile.id]?.separate ? ' Kept separate.' : ''}</p>
          </div>

          {entry?.state === 'locked' && (
            <form className="px-3 pt-1 pb-2" onSubmit={(ev) => { ev.preventDefault(); void unlock(entry); }}>
              <div className="flex items-center gap-2">
                <input
                  ref={pinRef}
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={8}
                  value={pin}
                  onChange={(ev) => { setPin(ev.target.value.replace(/\D/g, '')); setPinError(''); }}
                  placeholder="PIN"
                  aria-label={`PIN for ${entry.name}`}
                  className="input-base w-24 px-3 py-1.5 text-sm"
                />
                <Button type="submit" variant="primary" size="sm" disabled={busy}>Unlock</Button>
              </div>
              {pinError
                ? <p className="text-xs text-error mt-1.5">{pinError}</p>
                : <p className="text-xs text-subtle mt-1.5">Kept here so this profile can be read.</p>}
            </form>
          )}

          {entry && (entry.state === 'needs-pin' || entry.state === 'needs-sign-in') && (
            <button type="button" className={MENU_ITEM} onClick={() => openSignIn(entry)}>
              <KeyIcon className="w-4 h-4 text-muted" /> Sign in
            </button>
          )}
          {entry?.state === 'untracked' && (
            <button type="button" className={MENU_ITEM} onClick={() => void track(entry)}>
              <EyeIcon className="w-4 h-4 text-muted" /> Track it
            </button>
          )}
          {entry && (entry.state === 'tracked' || (entry.state === 'untracked' && entry.source === 'account')) && (
            <button type="button" className={MENU_ITEM} onClick={() => { close(); separate(entry); }}>
              <UserIcon className="w-4 h-4 text-muted" /> Separate into its own person
            </button>
          )}
          {sep && (
            <button type="button" className={MENU_ITEM} onClick={() => { close(); mergeBack(sep); }}>
              <ArrowsPointingInIcon className="w-4 h-4 text-muted" /> <span className="truncate">Merge back into {where.mainName}</span>
            </button>
          )}
          {targets.length > 0 && (!sep || targets.some((t) => t.id !== where.anchorId)) && (
            <button type="button" className={MENU_ITEM} onClick={() => setPopup({ ...popup, step: 'move' })}>
              <ArrowUturnLeftIcon className="w-4 h-4 text-muted" /> Count it for someone else
            </button>
          )}
          {entry?.state === 'tracked' && (
            <button type="button" className={MENU_ITEM} onClick={() => { close(); stopTracking(entry); }}>
              <EyeSlashIcon className="w-4 h-4 text-muted" /> Stop tracking
            </button>
          )}
          {hh && canPin && managedOn && (
            <a href={managedOn} target="_blank" rel="noopener noreferrer" className={MENU_ITEM} onClick={close}>
              <LockClosedIcon className="w-4 h-4 text-muted" /> <span className="truncate">Change PIN on {kindLabel}</span><ArrowTopRightOnSquareIcon className="w-3.5 h-3.5 text-muted ml-auto shrink-0" />
            </a>
          )}
          {hh && canPin && !managedOn && (
            <button type="button" className={MENU_ITEM} onClick={() => { close(); setPinFor({ ownerId: where.anchorId, profile: hh.profile }); }}>
              <LockClosedIcon className="w-4 h-4 text-muted" /> Change PIN
            </button>
          )}
          {hh && canSeparateAddress && managedOn && (
            <a href={managedOn} target="_blank" rel="noopener noreferrer" className={MENU_ITEM} onClick={close}>
              <LinkIcon className="w-4 h-4 text-muted" /> <span className="truncate">Own sign-in address on {kindLabel}</span><ArrowTopRightOnSquareIcon className="w-3.5 h-3.5 text-muted ml-auto shrink-0" />
            </a>
          )}
          {hh && canSeparateAddress && !managedOn && (
            <button type="button" className={MENU_ITEM} onClick={() => { close(); setAddressFor({ ownerId: where.anchorId, profile: hh.profile }); }}>
              <LinkIcon className="w-4 h-4 text-muted" /> Own sign-in address
            </button>
          )}
          {openPerson && (
            <Link href={`/users/${openPerson.id}`} className={MENU_ITEM} onClick={close}>
              <ArrowTopRightOnSquareIcon className="w-4 h-4 text-muted" /> <span className="truncate">Open {openPerson.name}</span>
            </Link>
          )}
          {hh?.profile.ownRows && (() => {
            const p = hh.profile;
            const { available, on, reason } = p.ownRows!;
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
                    {note ?? <>AIOMetadata doesn’t know “{p.name}” yet. Add {p.name} under <strong>Also known as (AIOStreams)</strong> in AIOMetadata, then turn this on.</>}
                  </p>
                </div>
                <ToggleSwitch size="sm" checked={on} onChange={() => changeOwnRows(where.anchorId, p, !on)} title="Their own rows" disabled={busy || locked} className="shrink-0 mt-0.5" />
              </div>
            );
          })()}
        </div>
      )}
    </AnchoredPopup>
  );

  const addressInfo = addressFor ? households[addressFor.ownerId]?.personal?.[addressFor.profile.id] : undefined;
  const copyAddress = async (url: string) => {
    if (await copyToClipboard(url)) toast.success('Address copied');
    else toast.error('Couldn’t copy the address', { line: 'Select it and copy it by hand.' });
  };

  return (
    <>
      {popupNode}

      <ConfirmModal
        isOpen={!!pending}
        onClose={() => { if (!busy) { pending?.back?.(); setPending(null); } }}
        onConfirm={() => { void pending?.run(); }}
        title={pending?.title || ''}
        description={pending?.description || ''}
        confirmText={pending?.confirmText}
        variant={pending?.variant || 'default'}
        isLoading={busy}
      />

      <Modal isOpen={!!adding} onClose={() => { if (!busy) setAdding(null); }} title={`Add someone to ${addingOwner?.username || 'their'}'s ${addingKind}`}>
        <form onSubmit={(e) => { e.preventDefault(); void submitAdd(); }} className="space-y-4">
          <p className="text-sm text-muted">They show up in every {addingKind} and Jellyfin app signed in to this configuration, and are tracked here with {addingOwner?.username || 'them'} straight away.</p>
          <div>
            <label htmlFor="household-new-name" className="block text-sm font-medium mb-2 text-default">Name</label>
            <input id="household-new-name" value={newName} maxLength={32} onChange={(e) => setNewName(e.target.value)}
              className="w-full px-4 py-3 rounded-xl text-sm" style={{ background: 'var(--color-bg)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }} />
          </div>
          {addingData?.canPin && (
            <div>
              <label htmlFor="household-new-pin" className="block text-sm font-medium mb-2 text-default">PIN <span className="text-muted font-normal">(optional, 4 to 12 digits)</span></label>
              <HiddenField id="household-new-pin" inputMode="numeric" autoComplete="new-password" value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ''))} />
            </div>
          )}
          {addingData?.kind !== 'aiometadata' && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-default">History</p>
              {([['own', 'Their own', 'Their own Continue Watching and watched marks, and their own trackers.'], ['shared', `Shared with ${addingOwner?.username || 'them'}`, `One history with ${addingOwner?.username || 'them'}, using ${addingOwner?.username || 'their'}'s trackers.`]] as const).map(([value, label, hint]) => (
                <label key={value} className="flex items-start gap-2 text-sm cursor-pointer">
                  <input type="radio" name="household-history" className="mt-1" aria-label={label} checked={newHistory === value} onChange={() => setNewHistory(value)} />
                  <span><span className="text-default">{label}</span><span className="block text-xs text-muted">{hint}</span></span>
                </label>
              ))}
            </div>
          )}
          {addingData?.kind !== 'aiometadata' && (
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-default">Keep this person separate</p>
                <p className="text-xs text-muted mt-0.5">They get a sign-in address of their own and see nobody else. Others don&apos;t see them either.</p>
              </div>
              <ToggleSwitch checked={newSeparate} onChange={() => setNewSeparate((v) => !v)} title="Keep this person separate" disabled={busy} className="shrink-0 mt-0.5" />
            </div>
          )}
          <div className="flex gap-3 justify-end">
            <Button variant="secondary" type="button" onClick={() => setAdding(null)} disabled={busy}>Cancel</Button>
            <Button variant="primary" type="submit" isLoading={busy} disabled={!newName.trim()}>Add</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!pinFor} onClose={() => { if (!busy) setPinFor(null); }} title={pinFor ? `${pinFor.profile.name}'s PIN` : ''}>
        <form onSubmit={(e) => { e.preventDefault(); void submitPin(changedPin.trim()); }} className="space-y-4">
          <p className="text-sm text-muted">The new PIN works in every app straight away. SlickSync signs {pinFor?.profile.name} in once with it to keep tracking them.</p>
          <div>
            <label htmlFor="household-change-pin" className="block text-sm font-medium mb-2 text-default">New PIN <span className="text-muted font-normal">(4 to 12 digits)</span></label>
            <HiddenField id="household-change-pin" inputMode="numeric" autoComplete="new-password" value={changedPin} onChange={(e) => setChangedPin(e.target.value.replace(/\D/g, ''))} />
          </div>
          <div className="flex gap-3 justify-between flex-wrap">
            <Button variant="ghost" type="button" onClick={() => void submitPin(null)} disabled={busy}>Remove the PIN</Button>
            <div className="flex gap-3">
              <Button variant="secondary" type="button" onClick={() => setPinFor(null)} disabled={busy}>Cancel</Button>
              <Button variant="primary" type="submit" isLoading={busy} disabled={changedPin.trim().length < 4}>Change PIN</Button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!addressFor} onClose={() => { if (!busy) setAddressFor(null); }} title={addressFor ? `${addressFor.profile.name}'s own sign-in address` : ''}>
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-default">Keep this person separate</p>
              <p className="text-xs text-muted mt-0.5">{addressFor?.profile.name} gets a sign-in address of their own and sees nobody else in their apps. Nobody else sees them either.</p>
            </div>
            <ToggleSwitch
              checked={!!addressInfo?.separate}
              onChange={() => { if (addressFor) { if (addressInfo?.separate) askAddress(addressFor.ownerId, addressFor.profile, 'off'); else void changeAddress(addressFor.ownerId, addressFor.profile, 'on'); } }}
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
                <Button variant="secondary" type="button" onClick={() => void copyAddress(addressInfo.url!)} disabled={busy}>Copy</Button>
                <Button variant="ghost" type="button" onClick={() => addressFor && askAddress(addressFor.ownerId, addressFor.profile, 'renew')} disabled={busy}>New address</Button>
              </div>
            </div>
          )}
          {addressInfo?.separate && !addressInfo.url && (
            <div className="space-y-2">
              <p className="text-xs text-muted">They are kept separate in AIOStreams but have no address of their own yet.</p>
              <Button variant="secondary" type="button" onClick={() => addressFor && void changeAddress(addressFor.ownerId, addressFor.profile, 'renew')} isLoading={busy}>Give them an address</Button>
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

      <Modal isOpen={!!signingIn} onClose={() => { if (!busy) setSigningIn(null); }} title={signingIn ? `Sign in ${signingIn.profile.name}` : ''}>
        <form onSubmit={(e) => { e.preventDefault(); void submitSignIn(); }} className="space-y-4">
          <p className="text-sm text-muted">
            {signingIn?.profile.status === 'needs-pin'
              ? `${signingIn?.profile.name} has a PIN. Enter the configuration password and their PIN once, and SlickSync keeps a sign-in for them - neither is stored.`
              : `Enter the configuration password once, and SlickSync keeps a sign-in for ${signingIn?.profile.name} - the password is not stored.`}
          </p>
          <div>
            <label htmlFor="household-password" className="block text-sm font-medium mb-2 text-default">Configuration password</label>
            <HiddenField id="household-password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {signingIn?.profile.status === 'needs-pin' && (
            <div>
              <label htmlFor="household-pin" className="block text-sm font-medium mb-2 text-default">{signingIn.profile.name}&apos;s PIN</label>
              <HiddenField id="household-pin" inputMode="numeric" autoComplete="off" value={signPin} onChange={(e) => setSignPin(e.target.value)} />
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
});

/**
 * An older version recorded every profile of a Nuvio login on everyone on it.
 * Where that is still so, one line above the list says so and puts it right.
 */
export function MisplacedNotice({ views, users, onView }: {
  views: Record<string, ProfilesView | undefined>;
  users: User[];
  onView: (anchorId: string, view: ProfilesView) => void;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = Object.entries(views).filter(([, v]) => v?.misplaced?.titles);
  if (!rows.length) return null;
  const view = asking ? views[asking] : undefined;
  const run = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      onView(asking, await api.tidyProfiles(asking));
      toast.success('History put right');
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Could not change that');
    } finally {
      setBusy(false);
      setAsking(null);
    }
  };
  return (
    <>
      {rows.map(([anchorId, v]) => (
        <div key={anchorId} className="mb-4 rounded-2xl px-4 py-3 flex items-center justify-between gap-3 flex-wrap bg-warning-muted">
          <div className="flex items-center gap-2 min-w-0">
            <SparklesIcon className="w-4 h-4 text-warning shrink-0" />
            <p className="text-sm text-default">
              {v!.misplaced!.titles} title{v!.misplaced!.titles === 1 ? ' is' : 's are'} on the wrong person on {users.find((u) => u.id === anchorId)?.username || 'a'}&apos;s Nuvio login, from an older version.
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setAsking(anchorId)} disabled={busy}>Put it right</Button>
        </div>
      ))}
      <ConfirmModal
        isOpen={!!asking}
        onClose={() => { if (!busy) setAsking(null); }}
        onConfirm={() => { void run(); }}
        title="Put this history right?"
        description={`An older version recorded every profile on everyone on this Nuvio login. ${view?.misplaced?.titles || 0} titles go to the person whose profile they were watched on; copies that person already has are removed.`}
        confirmText="Put it right"
        isLoading={busy}
      />
    </>
  );
}
