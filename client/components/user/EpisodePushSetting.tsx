'use client';

// "New episodes" in a person's own Settings, under Notifications: a push to
// their own devices when a show they watched in the last four months gets a
// new episode (server/utils/personEpisodePush.js). Off by default. It needs
// notifications on this device, so turning it on asks for that first, the
// way "Notifications on this device" does. "Change" opens the list of those
// shows; a tap mutes one for them alone.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { MeRow } from '@/components/v2/MeBits';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { personPushIsOn, turnOnPersonPush } from '@/components/user/PersonPushRow';
import { userSync } from '@/lib/user-api';

type Show = { showId: string; name: string; poster: string | null; lastWatchedAt: string; muted: boolean };

const LINE = 'A push to this device when a show you’re watching gets a new episode.';

/** "Watched 2 days ago", "Watched last week", "Watched in October". */
function watchedWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days < 1) return 'Watched today';
  if (days < 2) return 'Watched yesterday';
  if (days < 7) return `Watched ${days} days ago`;
  if (days < 14) return 'Watched last week';
  if (days < 28) return `Watched ${Math.floor(days / 7)} weeks ago`;
  const month = d.toLocaleDateString([], { month: 'long', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
  return `Watched in ${month}`;
}

function ShowsPopup({ userId, authKey, anchorRef, onClose, onChanged }: {
  userId: string; authKey: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onChanged: (mutedNames: string[]) => void;
}) {
  const [shows, setShows] = useState<Show[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    userSync.getEpisodePushShows(userId, authKey).then((r) => setShows(r.shows)).catch(() => setShows([]));
  }, [userId, authKey]);

  const flip = async (show: Show) => {
    if (busy) return;
    setBusy(show.showId);
    try {
      const r = await userSync.setEpisodePushMute(userId, authKey, show.showId, !show.muted);
      const next = (shows || []).map((s) => (s.showId === show.showId ? { ...s, muted: r.muted } : s));
      setShows(next);
      onChanged(next.filter((s) => s.muted).map((s) => s.name));
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not change that');
    } finally {
      setBusy(null);
    }
  };

  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} title="New episodes for" width={340} remote>
      <p className="text-[12.5px] text-muted mb-1.5">Shows you watched in the last four months. Tap one to mute it.</p>
      {shows === null ? (
        <p className="text-sm text-muted py-3">Loading…</p>
      ) : shows.length === 0 ? (
        <p className="text-sm text-muted py-3">No shows watched in the last four months yet.</p>
      ) : (
        <div className="max-h-[60vh] overflow-y-auto -mx-1 px-1">
          {shows.map((s) => (
            <div key={s.showId} className="flex items-center gap-3 py-2 border-t" style={{ borderColor: 'var(--color-surface-border)' }}>
              {s.poster
                ? <img src={s.poster} alt="" className="w-8 h-12 rounded-md object-cover shrink-0" loading="lazy" />
                : <span className="w-8 h-12 rounded-md shrink-0" style={{ background: 'var(--color-surface-hover)' }} />}
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-default truncate">{s.name}</div>
                <div className="text-xs text-muted">{watchedWhen(s.lastWatchedAt)}</div>
              </div>
              <button
                type="button"
                onClick={() => flip(s)}
                disabled={busy === s.showId}
                aria-pressed={!s.muted}
                aria-label={`${s.name}: ${s.muted ? 'muted, tap to turn on' : 'on, tap to mute'}`}
                className={s.muted
                  ? 'shrink-0 px-3 py-1 rounded-full text-[12.5px] font-semibold border text-muted bg-surface-hover border-default'
                  : 'shrink-0 px-3 py-1 rounded-full text-[12.5px] font-semibold border'}
                style={s.muted ? undefined : { color: 'var(--color-success, #22c55e)', background: 'color-mix(in srgb, var(--color-success, #22c55e) 14%, transparent)', borderColor: 'color-mix(in srgb, var(--color-success, #22c55e) 35%, transparent)' }}
              >
                {s.muted ? 'Muted' : 'On'}
              </button>
            </div>
          ))}
        </div>
      )}
    </AnchoredPopup>
  );
}

export function EpisodePushSetting({ userId, authKey, variant, wrap }: {
  userId: string | null | undefined;
  authKey: string | null | undefined;
  /** classic: a card like "Watch notifications"; v2: a row in the Notifications box. */
  variant: 'classic' | 'v2';
  /** The page's TV wrapper for a control (classic only; the newer design never shows on TV). */
  wrap?: (node: ReactNode, onEnter: () => void) => ReactNode;
}) {
  const [state, setState] = useState<{ on: boolean; mutedNames: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const changeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!userId || !authKey) return;
    userSync.getEpisodePush(userId, authKey).then(setState).catch(() => setState(null));
  }, [userId, authKey]);

  if (!state || !userId || !authKey) return null;

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = !state.on;
      // It needs notifications on this device: ask first, as that row does.
      if (next && !(await personPushIsOn(userId, authKey).catch(() => false))) {
        await turnOnPersonPush(userId, authKey);
      }
      const r = await userSync.setEpisodePush(userId, authKey, next);
      setState({ ...state, on: r.on });
      toast.success(r.on ? 'New episodes will come to this device' : 'New episodes are off for this device');
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not change that');
    } finally {
      setBusy(false);
    }
  };

  const openList = () => setListOpen(true);
  const title = variant === 'v2' ? 'New episodes' : 'New episode alerts';
  const changeBtn = (
    <button ref={changeRef} type="button" onClick={openList} className="font-semibold" style={{ color: 'var(--color-primary)' }}>Change</button>
  );
  const sub = state.on && (
    <span className={wrap ? 'flex flex-wrap items-center gap-x-1 mt-1' : 'block mt-1'}>
      {state.mutedNames.length ? `Muted: ${state.mutedNames.join(', ')} · ` : 'All your shows · '}
      {wrap ? wrap(changeBtn, openList) : changeBtn}
    </span>
  );
  const sw = <ToggleSwitch checked={state.on} onChange={toggle} disabled={busy} title={title} />;
  const popup = listOpen && (
    <ShowsPopup
      userId={userId}
      authKey={authKey}
      anchorRef={changeRef}
      onClose={() => setListOpen(false)}
      onChanged={(mutedNames) => setState((s) => (s ? { ...s, mutedNames } : s))}
    />
  );

  if (variant === 'v2') {
    return (
      <>
        <MeRow title={title} line={<>{LINE}{sub}</>}>
          <span className="text-[13px] font-medium" style={{ color: state.on ? 'var(--color-success, #22c55e)' : 'var(--color-text-muted)' }}>{state.on ? 'On' : 'Off'}</span>
          {sw}
        </MeRow>
        {popup}
      </>
    );
  }

  return (
    <div className="flex items-center justify-between p-4 rounded-lg mb-4" style={{ background: 'var(--color-surface-elevated)' }}>
      <div className="flex-1 min-w-0 pr-2">
        <h3 className="font-medium mb-1" style={{ color: 'var(--color-text)' }}>{title}</h3>
        {/* A div, not a p: on a TV the Change link sits in a focus wrapper. */}
        <div className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
          {LINE}
          {sub}
        </div>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <span className={`text-sm font-medium ${state.on ? 'text-success' : 'text-muted'}`}>{state.on ? 'On' : 'Off'}</span>
        {wrap ? wrap(sw, toggle) : sw}
      </div>
      {popup}
    </div>
  );
}
