'use client';

// The menu on an Activity poster: right-click on a computer, press and hold on
// a phone. One menu for the whole page (the page keeps which card it's for),
// drawn at the click or the finger with the shared ContextMenu.
//
// "Remove from Activity" asks first, in the menu itself, because it takes the
// viewing out of that person's watch time and history too (into the Trash).
// The question carries a switch for each of their apps it can reach, off
// each time it is asked: AIOMetadata (from 4.3) takes out that one viewing
// (server/utils/removeViewingApps.js); Stremio, Nuvio, Jellyfin and
// AIOStreams keep one watched mark per film or episode, so there it turns
// unwatched - and when they watched it on another day too, the note says that
// watch goes as well (server/utils/removeViewingMarks.js).

import { useEffect, useRef, useState } from 'react';
import {
  InformationCircleIcon, FunnelIcon, UserIcon, BookmarkIcon, CheckCircleIcon, ArchiveBoxIcon, XCircleIcon,
} from '@heroicons/react/24/outline';
import { ContextMenu } from '@/components/ui/ContextMenu';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { api } from '@/lib/api';

interface RemoveApp { key: string; name: string }
const APP_LOGO: Record<string, string> = {
  aiometadata: '/logos/aiometadata.png', stremio: '/logos/stremio.svg', nuvio: '/logos/nuvio.png',
  jellyfin: '/logos/jellyfin.svg', aiostreams: '/logos/aiostreams.png',
};
// The one app that takes out a single viewing; the others mark it unwatched.
const PER_VIEWING = 'aiometadata';
// What each person's apps are, kept a few minutes: asked when the menu opens,
// so the question has it ready.
const appsCache = new Map<string, { at: number; apps: RemoveApp[] }>();
const APPS_TTL = 5 * 60 * 1000;
function cachedApps(userId: string): RemoveApp[] | null {
  const hit = appsCache.get(userId);
  return hit && Date.now() - hit.at < APPS_TTL ? hit.apps : null;
}
// Another day each person watched the card's title, asked when the menu opens.
const otherDays = new Map<string, { at: number; day: string | null }>();
const otherDayKey = (userId: string, v: MenuViewing) => `${userId}|${v.itemId}|${v.videoId || ''}|${v.day}`;
function cachedOtherDay(key: string): { day: string | null } | null {
  const hit = otherDays.get(key);
  return hit && Date.now() - hit.at < APPS_TTL ? hit : null;
}
function dayLabel(day: string): string {
  const d = new Date(`${day}T12:00:00`);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

export interface MenuWatcher { userId: string; userName: string; userEmail?: string; userAvatarUrl?: string | null; userUseGravatar?: boolean; userColorIndex?: number }
/** Which viewing the card is: the title, the episode for a show, and the day (YYYY-MM-DD). */
export interface MenuViewing { itemId: string; videoId: string | null; day: string }
export interface MenuTarget {
  x: number;
  y: number;
  title: string; // "Twin Peaks · S1 E2"
  detail: string; // "47 min · today 3:18 PM"
  isShow: boolean;
  watchers: MenuWatcher[];
  viewing?: MenuViewing;
}

/** Right-click and press-and-hold on one card. `suppressClick()` is true for
 * the tap that ends a hold, so it doesn't also open the details. */
export function useCardMenuPress(open: (x: number, y: number) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const held = useRef(false);
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  return {
    handlers: {
      'data-hold': '',
      onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); open(e.clientX, e.clientY); },
      onTouchStart: (e: React.TouchEvent) => {
        const t = e.touches[0];
        if (!t) return;
        held.current = false;
        start.current = { x: t.clientX, y: t.clientY };
        clear();
        timer.current = setTimeout(() => { held.current = true; timer.current = null; open(t.clientX, t.clientY); }, 500);
      },
      onTouchMove: (e: React.TouchEvent) => {
        const t = e.touches[0];
        if (!t || !start.current) return;
        if (Math.abs(t.clientX - start.current.x) > 10 || Math.abs(t.clientY - start.current.y) > 10) clear();
      },
      onTouchEnd: clear,
      onTouchCancel: clear,
    },
    suppressClick: () => { const h = held.current; held.current = false; return h; },
  };
}

export function ActivityCardMenu({ target, onClose, actions }: {
  target: MenuTarget | null;
  onClose: () => void;
  actions: {
    openDetails: () => void;
    onlyTitle: () => void;
    onlyPerson: (userId: string) => void;
    addToWatchlist: () => void;
    markNotWatched: () => void;
    buryShow: () => void;
    /** `apps`: the app keys whose switch was on. */
    remove: (watcher: MenuWatcher, apps: string[]) => Promise<void>;
  };
}) {
  // The question belongs to the card it was asked on. Right-clicking another
  // card while it showed used to carry it over, and Remove then went for the
  // new card's viewing under the old card's person - nothing was found.
  const [asked, setAsked] = useState<{ card: string; watcher: MenuWatcher } | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped when a person's apps arrive, to draw them; they live in appsCache.
  const [, setAppsArrived] = useState(0);
  // The switches that are on; emptied whenever the question is asked again.
  const [appsOn, setAppsOn] = useState<string[]>([]);
  const watcherIds = target ? target.watchers.map((w) => w.userId).join(',') : '';
  const viewing = target?.viewing;
  const viewingKey = viewing ? `${viewing.itemId}|${viewing.videoId || ''}|${viewing.day}` : '';
  useEffect(() => {
    if (!watcherIds) return;
    let live = true;
    const [itemId, videoId, day] = viewingKey.split('|');
    for (const id of watcherIds.split(',')) {
      if (!cachedApps(id)) {
        api.getRemoveViewingApps(id).then((r) => {
          appsCache.set(id, { at: Date.now(), apps: Array.isArray(r?.apps) ? r.apps : [] });
          if (live) setAppsArrived((n) => n + 1);
        }).catch(() => { /* no switch */ });
      }
      const v = { itemId, videoId: videoId || null, day };
      if (viewingKey && !cachedOtherDay(otherDayKey(id, v))) {
        api.getRemoveViewingOtherDay(id, v).then((r) => {
          otherDays.set(otherDayKey(id, v), { at: Date.now(), day: r?.day || null });
          if (live) setAppsArrived((n) => n + 1);
        }).catch(() => { /* no line about it */ });
      }
    }
    return () => { live = false; };
  }, [watcherIds, viewingKey]);
  if (!target) return null;
  // Which card: where it was opened and what it is (the page rebuilds the
  // target object on every refresh, so not the object itself).
  const card = `${target.x},${target.y}|${target.title}|${target.watchers.map((w) => w.userId).join(',')}`;
  const confirm = asked && asked.card === card ? asked.watcher : null;
  const setConfirm = (w: MenuWatcher | null) => { setAppsOn([]); setAsked(w ? { card, watcher: w } : null); };
  // A show's card that doesn't say which episode can't mark one unwatched.
  const confirmApps = (confirm ? appsCache.get(confirm.userId)?.apps || [] : [])
    .filter((app) => app.key === PER_VIEWING || !target.isShow || !!target.viewing?.videoId);
  const confirmOtherDay = confirm && target.viewing ? otherDays.get(otherDayKey(confirm.userId, target.viewing))?.day || null : null;
  const unit = target.isShow ? 'episode' : 'film';
  const close = () => { setConfirm(null); onClose(); };
  const item = 'w-full flex items-center gap-2.5 px-3 py-2 text-sm text-default hover:bg-surface-hover transition-colors text-left';
  const icon = 'w-4 h-4 text-muted shrink-0';
  const run = (fn: () => void) => () => { close(); fn(); };
  return (
    <ContextMenu isOpen position={{ x: target.x, y: target.y }} onClose={close}>
      <div className="w-[min(296px,calc(100vw-1.5rem))]">
        <div className="px-3.5 pt-2 pb-2.5 mb-1 border-b border-default">
          <div className="text-[15px] font-semibold text-default truncate">{target.title}</div>
          {/* Who watched it, each with their picture, in the theme's accent
              lightened for reading; when and how long underneath. */}
          <div className="mt-1.5 flex flex-col gap-1">
            {target.watchers.map((w) => (
              <div key={w.userId} className="flex items-center gap-2 min-w-0 text-[14px] font-semibold" style={{ color: 'color-mix(in srgb, var(--color-primary) 45%, #ffffff)' }}>
                <UserAvatar userId={w.userId} name={w.userName} email={w.userEmail} src={w.userAvatarUrl || undefined} useGravatar={w.userUseGravatar} colorIndex={w.userColorIndex} size="xs" />
                <span className="truncate">{w.userName}</span>
              </div>
            ))}
          </div>
          {target.detail && (
            <div className="text-[13px] truncate mt-1" style={{ color: 'color-mix(in srgb, var(--color-text) 78%, transparent)' }}>Watched {target.detail}</div>
          )}
        </div>
        {confirm ? (
          <div className="px-3 py-2">
            <p className="text-[15px] text-default font-medium">Remove {confirm.userName}&rsquo;s viewing?</p>
            <p className="text-[13px] text-muted mt-1">
              It comes off the Activity page and out of {confirm.userName}&rsquo;s watch time and history for that day, so their totals and stats drop too. The Trash keeps it for 30 days if you want it back.
            </p>
            {/* It reaches past SlickSync into their app, so it reads like the
                Graveyard's "Also remove it from their apps" and turns red when on. */}
            {confirmApps.map((app) => {
              const on = appsOn.includes(app.key);
              return (
                <button
                  key={app.key}
                  type="button"
                  role="switch"
                  aria-checked={on}
                  disabled={busy}
                  onClick={() => setAppsOn((list) => (list.includes(app.key) ? list.filter((k) => k !== app.key) : [...list, app.key]))}
                  className={`wipe-app-opt ${on ? 'wipe-app-opt-on' : ''}`}
                  style={{ marginTop: '0.75rem', padding: '0.625rem 0.75rem', gap: '0.625rem' }}
                >
                  <span className="wipe-app-mark" aria-hidden="true" style={APP_LOGO[app.key] ? { background: 'transparent', overflow: 'hidden' } : undefined}>
                    {APP_LOGO[app.key]
                      // eslint-disable-next-line @next/next/no-img-element
                      ? <img src={APP_LOGO[app.key]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '0.5625rem' }} />
                      : '!'}
                  </span>
                  {app.key === PER_VIEWING ? (
                    <span className="min-w-0 text-left">
                      <span className="block text-sm font-semibold text-default">Also remove it from {app.name}</span>
                      <span className="block text-xs text-muted mt-0.5 leading-relaxed">
                        Only this viewing goes from {confirm.userName}&rsquo;s history there; watched just once, it turns unwatched. Restoring from the Trash marks it watched there again.
                      </span>
                    </span>
                  ) : (
                    <span className="min-w-0 text-left">
                      <span className="block text-sm font-semibold text-default">Also mark it unwatched in {app.name}</span>
                      <span className="block text-xs text-muted mt-0.5 leading-relaxed">
                        {app.name} keeps one watched mark per {unit}, so it turns unwatched there.
                        {confirmOtherDay && (
                          <> <span className="wipe-app-strong">{confirm.userName} also watched it on {dayLabel(confirmOtherDay)}, and that watch goes from {app.name} too.</span></>
                        )}
                        {' '}Restoring from the Trash marks it watched there again.
                      </span>
                    </span>
                  )}
                  <span className="wipe-app-switch" aria-hidden="true"><i /></span>
                </button>
              );
            })}
            <div className="flex justify-end gap-2 mt-3">
              <button type="button" onClick={() => setConfirm(null)} className="px-3 py-1.5 rounded-lg text-sm text-default hover:bg-surface-hover">Cancel</button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => { setBusy(true); try { await actions.remove(confirm, appsOn.filter((k) => confirmApps.some((a) => a.key === k))); } finally { setBusy(false); close(); } }}
                className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white disabled:opacity-60"
                style={{ background: 'var(--color-error)' }}
              >
                {busy ? 'Removing…' : 'Remove'}
              </button>
            </div>
          </div>
        ) : (
          <>
            <button type="button" className={item} onClick={run(actions.openDetails)}><InformationCircleIcon className={icon} />Open details</button>
            <button type="button" className={item} onClick={run(actions.onlyTitle)}><FunnelIcon className={icon} /><span className="truncate">Only show {target.title.split(' · ')[0]}</span></button>
            {target.watchers.map((w) => (
              <button key={`only-${w.userId}`} type="button" className={item} onClick={run(() => actions.onlyPerson(w.userId))}><UserIcon className={icon} /><span className="truncate">Only show {w.userName}&rsquo;s activity</span></button>
            ))}
            <div className="h-px my-1 bg-[color:var(--color-surface-border)]" />
            <button type="button" className={item} onClick={run(actions.addToWatchlist)}><BookmarkIcon className={icon} />Add to Watchlist</button>
            <button type="button" className={item} onClick={run(actions.markNotWatched)}><CheckCircleIcon className={icon} />Mark as not watched</button>
            {target.isShow && <button type="button" className={item} onClick={run(actions.buryShow)}><ArchiveBoxIcon className={icon} />Bury show in the Graveyard</button>}
            <div className="h-px my-1 bg-[color:var(--color-surface-border)]" />
            {target.watchers.map((w) => (
              <button key={`rm-${w.userId}`} type="button" className={item} style={{ color: 'var(--color-error)' }} onClick={() => setConfirm(w)}>
                <XCircleIcon className="w-4 h-4 shrink-0" />
                <span className="truncate">{target.watchers.length > 1 ? `Remove ${w.userName}’s viewing` : 'Remove from Activity'}</span>
              </button>
            ))}
          </>
        )}
      </div>
    </ContextMenu>
  );
}
