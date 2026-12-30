'use client';

// Opens from a chip on Keep my apps in step: which of that app's profiles is
// this person, or none. One that is locked asks for its PIN or password first.

import { useEffect, useRef, useState } from 'react';
import { CheckIcon, LockClosedIcon } from '@heroicons/react/24/outline';
import { Avatar } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { api, type InStepApp, type InStepPlace } from '@/lib/api';
import { APPS } from '@/lib/appNames';
import { useIsTV } from '@/lib/hooks/useIsTV';

export function PlacePicker({ anchorRef, app, places, current, nameOn, leaveOut, onPick, onUnlocked, onClose }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  app: InStepApp;
  /** That app's profiles. */
  places: InStepPlace[];
  /** The one on this row now. */
  current: InStepPlace | null;
  /** Whose row a profile is on, when it is somebody else's. */
  nameOn: (key: string) => string | null;
  leaveOut: string;
  onPick: (key: string | null) => void;
  /** A PIN or password was right: read the apps again, then pick it. */
  onUnlocked: (key: string) => Promise<void>;
  onClose: () => void;
}) {
  const [unlocking, setUnlocking] = useState<InStepPlace | null>(current?.locked ? current : null);
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const isTV = useIsTV();
  // TV: back from the form, the remote is on the list again. (It starts on a
  // field or a row by itself: the ones marked data-tv-initial.)
  const list = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (isTV && !unlocking) list.current?.querySelector<HTMLElement>('[data-tv-initial]')?.focus({ preventScroll: true });
  }, [isTV, unlocking]);

  // A household user signs in with the setup's password, and their PIN if they have one.
  const asks = { password: unlocking?.unlock?.app !== 'stremio', pin: unlocking?.locked === 'pin' };
  const ready = (!asks.password || !!password) && (!asks.pin || !!pin.trim());

  const unlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!unlocking?.unlock || !ready || busy) return;
    setBusy(true);
    try {
      const u = unlocking.unlock;
      if (u.app === 'stremio') await api.unlockProfile(u.userId, u.index, pin);
      else await api.signInHouseholdProfile(u.profileId, { password, pin: pin.trim() || undefined });
      await onUnlocked(unlocking.key);
      onClose();
    } catch (err) {
      toast.error((err as Error)?.message || 'That didn’t work');
      setBusy(false);
    }
  };

  const row = 'w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm text-default hover:bg-surface-hover transition-colors';
  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} title={unlocking ? unlocking.name : APPS[app].name} width={264} caret remote rows={!unlocking}>
      {unlocking ? (
        <form onSubmit={unlock}>
          {asks.password && (
            <label className="block text-[13px] text-muted">
              Your {APPS[app].name} password
              <input type="password" autoComplete="current-password" autoFocus data-tv-initial={isTV ? '' : undefined} value={password} onChange={(e) => setPassword(e.target.value)} className="input-base mt-1.5 mb-3 w-full px-3 py-2 text-sm" />
            </label>
          )}
          {asks.pin && (
            <label className="block text-[13px] text-muted">
              {unlocking.name}’s PIN
              <input type="password" inputMode="numeric" autoComplete="off" autoFocus={!asks.password} data-tv-initial={isTV && !asks.password ? '' : undefined} value={pin} onChange={(e) => setPin(e.target.value)} className="input-base mt-1.5 w-full px-3 py-2 text-sm" />
            </label>
          )}
          <div className="mt-3 flex gap-2">
            <button type="submit" disabled={!ready || busy} className="flex-1 h-9 rounded-[10px] text-sm font-semibold disabled:opacity-50" style={{ background: 'var(--color-primary)', color: 'var(--color-bg)' }}>{busy ? 'Checking…' : 'Unlock'}</button>
            <button type="button" onClick={() => setUnlocking(null)} className="h-9 px-3 rounded-[10px] text-sm font-medium text-muted hover:text-default hover:bg-surface-hover transition-colors">Back</button>
          </div>
        </form>
      ) : (
        <div ref={list} className="-mx-2.5 -mb-2">
          {places.map((p, i) => {
            const on = p.key === current?.key;
            const whose = on ? null : nameOn(p.key);
            return (
              // On a TV the remote starts on the one that is there now, not on the X.
              <button key={p.key} type="button" aria-pressed={on} data-tv-initial={isTV && (current ? on : i === 0) ? '' : undefined} onClick={() => (p.locked ? setUnlocking(p) : on ? onClose() : onPick(p.key))} className={row}>
                <Avatar name={p.name} src={p.person?.avatarUrl || p.avatar || undefined} email={p.person?.email || undefined} useGravatar={p.person?.useGravatar} colorIndex={p.person?.colorIndex} size="xs" />
                <span className="min-w-0 flex-1 truncate">{p.name}{whose && <span className="text-subtle"> · with {whose}</span>}</span>
                {p.locked && <LockClosedIcon className="w-4 h-4 shrink-0 text-subtle" aria-label={p.locked === 'pin' ? 'Needs a PIN' : 'Needs a password'} />}
                {on && !p.locked && <CheckIcon className="w-4 h-4 shrink-0 text-primary" />}
              </button>
            );
          })}
          {current && (
            <>
              <div className="my-1 border-t border-default" />
              <button type="button" onClick={() => onPick(null)} className={`${row} !text-muted`}>{leaveOut}</button>
            </>
          )}
        </div>
      )}
    </AnchoredPopup>
  );
}
