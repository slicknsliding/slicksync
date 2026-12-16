'use client';

// The v2 look of the notifications bell panel (NotificationsDropdown draws
// this when Page design is v2): Today and Earlier, an icon for the kind of
// thing in a tinted circle, a dot for unread, the button that deals with it
// where there is one, and links to the notification settings and Activity in
// the foot. What is listed, what a tap opens, Mark all read, Clear and
// dismissing one are the dropdown's own.

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { TwoStepButton } from '@/components/ui/TwoStepButton';
import { EmptyState } from '@/components/ui/EmptyState';
import { XMarkIcon } from '@heroicons/react/24/outline';
import { SwipeToDismiss } from '@/components/ui/SwipeToDismiss';
import { fxOn } from '@/lib/effects';
import { Glide } from '@/components/ui/Glide';
import { ChevronDownIcon } from '@heroicons/react/24/outline';
import type { FoldEntry } from '@/lib/bellFold';
import { MembershipBellActions, type MembershipRowData } from '@/components/ui/MembershipBellActions';
import { BellFixAction } from '@/components/ui/BellFixAction';
import type { BellFix } from '@/lib/api';

// Clear: how many rows leave one after another (the rest go with the last), and how far apart.
const SWEEP_ROWS = 8;
const SWEEP_STEP_MS = 45;

export type BellItem = {
  id: string;
  type: string;
  title: string;
  message: string;
  timestamp: Date;
  read: boolean;
  poster?: string;
  data?: { id?: string; membership?: MembershipRowData; fix?: BellFix; storedId?: string } | null;
};

// One tint per kind, so a glance says what sort of thing it is.
const TINT: Record<string, string> = {
  activity: '#60a5fa',
  invite: '#a78bfa',
  task: '#22c55e',
  user: '#60a5fa',
  request: '#a78bfa',
  episode: '#22c55e',
  addon: '#f59e0b',
  sync: '#60a5fa',
  vault: '#f59e0b',
  mismatch: '#f59e0b',
  update: '#22c55e',
  announcement: '#a78bfa',
  device: '#60a5fa',
  recap: '#a78bfa',
};

export function NotificationsPanelV2({
  items, entries, openFolds, onToggleFold, onDismissMany, icon, when, canOpen, swipe, tv = false, onOpen, onDismiss, onAccept, onReject, onMarkAll, onClear, onSettings, onActivity,
}: {
  items: BellItem[];
  /** The list as drawn: a person's rows for one show folded into one (Settings → Notifications → One notification for several episodes). */
  entries?: FoldEntry<BellItem>[];
  openFolds?: Set<string>;
  onToggleFold?: (id: string) => void;
  onDismissMany?: (ids: string[]) => void;
  icon: (type: string) => ReactNode;
  when: (d: Date) => string;
  canOpen: (n: BellItem) => boolean;
  swipe: boolean;
  /** A TV remote stops on each row, and OK opens it. */
  tv?: boolean;
  onOpen: (n: BellItem) => void;
  onDismiss: (id: string) => void;
  onAccept: (e: MouseEvent, reqId: string) => void;
  onReject: (e: MouseEvent, reqId: string) => void;
  onMarkAll: () => void;
  /** `stay`: the bell is left open (the panel shows it worked itself). */
  onClear: (stay?: boolean) => void;
  onSettings: () => void;
  onActivity: () => void;
}) {
  // Clear (Effects → Clearing lists): the rows sweep away one after another,
  // then "All clear" stands in the open bell until something new arrives.
  const [sweeping, setSweeping] = useState(false);
  const [cleared, setCleared] = useState(false);
  const sweepTimer = useRef<number | null>(null);
  useEffect(() => () => { if (sweepTimer.current) window.clearTimeout(sweepTimer.current); }, []);
  const clear = () => {
    if (tv || !fxOn('clear')) { onClear(); return; }
    if (sweeping) return;
    setSweeping(true);
    sweepTimer.current = window.setTimeout(() => {
      setSweeping(false);
      setCleared(true);
      onClear(true);
    }, Math.min(items.length, SWEEP_ROWS) * SWEEP_STEP_MS + 200);
  };
  let rowIndex = 0;

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const drawn: FoldEntry<BellItem>[] = entries ?? items.map((item) => ({ kind: 'one', item }));
  const at = (e: FoldEntry<BellItem>) => (e.kind === 'one' ? e.item.timestamp : e.timestamp).getTime();
  const today = drawn.filter((e) => at(e) >= startOfToday.getTime());
  const earlier = drawn.filter((e) => at(e) < startOfToday.getTime());
  const entry = (e: FoldEntry<BellItem>) => (e.kind === 'one' ? row(e.item) : foldRow(e));

  const label = (t: string) => (
    <p className="text-[11.5px] font-semibold uppercase tracking-wider text-muted px-4 pt-2.5 pb-1.5">{t}</p>
  );

  const row = (n: BellItem) => {
    const tint = TINT[n.type] || '#60a5fa';
    const isRequest = n.type === 'request' && n.data;
    const order = rowIndex++;
    return (
      <div key={n.id} className={sweeping ? 'fx-sweep' : undefined} style={sweeping ? { animationDelay: `${Math.min(order, SWEEP_ROWS) * SWEEP_STEP_MS}ms` } : undefined}>
      <SwipeToDismiss enabled={swipe && n.type !== 'request'} onDismiss={() => onDismiss(n.id)} className="rounded-[14px]">
        {/* Set in from the panel's edge and rounded, like the options in
            other menus; the one you are on lights with the menu highlight. */}
        <div
          data-mh-item=""
          onClick={() => onOpen(n)}
          tabIndex={tv ? 0 : undefined}
          onKeyDown={tv ? (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); e.stopPropagation(); onOpen(n); } } : undefined}
          className={`flex items-start gap-3 px-4 py-3 rounded-[14px] transition-colors duration-500 ${canOpen(n) ? 'cursor-pointer' : ''} ${n.read ? 'notif-read' : 'notif-lit'}`}
        >
          {n.poster ? (
            <div className="w-9 h-[52px] rounded-lg overflow-hidden shrink-0 border border-default">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={n.poster}
                alt=""
                className="w-full h-full object-cover"
                onError={(e) => { (e.currentTarget.parentElement as HTMLElement | null)?.remove(); }}
              />
            </div>
          ) : (
            <span
              className="shrink-0 flex items-center justify-center rounded-full"
              style={{ width: 34, height: 34, color: tint, background: `color-mix(in srgb, ${tint} 16%, transparent)` }}
              aria-hidden="true"
            >
              {icon(n.type)}
            </span>
          )}
          <div className="flex-1 min-w-0">
            <div className="flex items-start gap-2">
              <p className="text-sm font-semibold flex-1 min-w-0 line-clamp-3 break-words">{n.title}</p>
              {!n.read && <span className="w-2 h-2 rounded-full shrink-0 mt-1.5" style={{ background: 'var(--color-primary)' }} aria-label="Unread" />}
            </div>
            <p className="text-[12.5px] text-muted mt-0.5 line-clamp-2 break-words">{n.message} · {when(n.timestamp)}</p>
            {n.data?.membership && <MembershipBellActions rowId={n.id} data={n.data.membership} v2 />}
            {n.data?.fix && n.data.storedId && <BellFixAction rowId={n.id} storedId={n.data.storedId} fix={n.data.fix} v2 />}
            {isRequest && (
              <div className="flex gap-1.5 mt-2.5">
                <button type="button" className="v2-btn v2-btn-main" onClick={(e) => onAccept(e, n.data!.id as string)}>Accept</button>
                <button type="button" className="v2-btn" onClick={(e) => onReject(e, n.data!.id as string)}>Reject</button>
              </div>
            )}
          </div>
          {n.type !== 'request' && !swipe && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onDismiss(n.id); }}
              className="p-1 rounded-md shrink-0 text-subtle hover:text-default hover:bg-surface transition-colors"
              aria-label="Dismiss notification"
              title="Dismiss"
            >
              <XMarkIcon className="w-4 h-4" />
            </button>
          )}
        </div>
      </SwipeToDismiss>
      </div>
    );
  };

  // One notification for several episodes: the person's rows for one show as one row, its count
  // and an arrow; pressing it shows each one, set in under it.
  const foldRow = (f: Extract<FoldEntry<BellItem>, { kind: 'fold' }>) => {
    const open = !!openFolds?.has(f.id);
    const ids = f.items.map((n) => n.id);
    const order = rowIndex++;
    const tint = TINT.activity;
    return (
      <div key={f.id} className={sweeping ? 'fx-sweep' : undefined} style={sweeping ? { animationDelay: `${Math.min(order, SWEEP_ROWS) * SWEEP_STEP_MS}ms` } : undefined}>
        <SwipeToDismiss enabled={swipe} onDismiss={() => onDismissMany?.(ids)} className="rounded-[14px]">
          <div
            data-mh-item=""
            role="button"
            tabIndex={0}
            aria-expanded={open}
            onClick={() => onToggleFold?.(f.id)}
            onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); e.stopPropagation(); onToggleFold?.(f.id); } }}
            className={`flex items-start gap-3 px-4 py-3 rounded-[14px] transition-colors duration-500 cursor-pointer ${f.read ? 'notif-read' : 'notif-lit'}${open ? ' bell-fold-open' : ''}`}
          >
            {f.poster ? (
              <div className="w-9 h-[52px] rounded-lg overflow-hidden shrink-0 border border-default">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={f.poster} alt="" className="w-full h-full object-cover" onError={(e) => { (e.currentTarget.parentElement as HTMLElement | null)?.remove(); }} />
              </div>
            ) : (
              <span className="shrink-0 flex items-center justify-center rounded-full" style={{ width: 34, height: 34, color: tint, background: `color-mix(in srgb, ${tint} 16%, transparent)` }} aria-hidden="true">
                {icon('activity')}
              </span>
            )}
            <div className="flex-1 min-w-0">
              <div className="flex items-start gap-2">
                <p className="text-sm font-semibold flex-1 min-w-0 line-clamp-3 break-words">{f.title}</p>
                {!f.read && <span className="w-2 h-2 rounded-full shrink-0 mt-1.5" style={{ background: 'var(--color-primary)' }} aria-label="Unread" />}
              </div>
              <p className="text-[12.5px] text-muted mt-0.5 break-words">
                {f.message} · {when(f.timestamp)}
                <span className="bell-count" aria-label={`${f.items.length} notifications`}>{f.items.length}</span>
                <ChevronDownIcon className="bell-chev w-3.5 h-3.5" aria-hidden="true" />
              </p>
            </div>
            {!swipe && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onDismissMany?.(ids); }}
                className="p-1 rounded-md shrink-0 text-subtle hover:text-default hover:bg-surface transition-colors"
                aria-label={`Dismiss these ${f.items.length} notifications`}
                title="Dismiss all of them"
              >
                <XMarkIcon className="w-4 h-4" />
              </button>
            )}
          </div>
        </SwipeToDismiss>
        <Glide open={open}>
          <div className="bell-sub flex flex-col gap-1.5 pt-1.5">{f.items.map(row)}</div>
        </Glide>
      </div>
    );
  };

  return (
    <div className="popup-panel max-h-[min(560px,80dvh)] flex flex-col overflow-hidden rounded-[22px] max-sm:rounded-b-none!">
      <div className="flex items-center gap-3 px-4 py-3.5 shrink-0">
        <h3 className="text-base font-bold flex-1">Notifications</h3>
        {items.length > 0 && (
          <>
            <button type="button" className="text-[13px]" style={{ color: 'var(--color-primary)' }} onClick={onMarkAll}>Mark all read</button>
            <TwoStepButton onConfirm={clear} label="Clear" armedLabel="Clear?" className="text-[13px] text-muted hover:text-default" />
          </>
        )}
      </div>

      <div className="overflow-y-auto flex-1 min-h-0">
        {items.length === 0 && cleared ? (
          <div className="fx-allclear p-8 text-center" role="status">
            <div className="fx-tick mx-auto mb-2.5 grid place-items-center rounded-full" style={{ width: 46, height: 46, background: 'color-mix(in srgb, var(--color-success, #22c55e) 18%, transparent)' }}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--color-success, #22c55e)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            </div>
            <p className="text-sm font-semibold text-default">All clear</p>
          </div>
        ) : items.length === 0 ? (
          <EmptyState tight art="bell" title="No new notifications" line="New episodes, sync results and alerts land here." />
        ) : (
          <>
            {today.length > 0 && <>{label('Today')}<div className="flex flex-col gap-1.5 px-1.5 pb-1.5">{today.map(entry)}</div></>}
            {earlier.length > 0 && <>{label('Earlier')}<div className="flex flex-col gap-1.5 px-1.5 pb-1.5">{earlier.map(entry)}</div></>}
          </>
        )}
      </div>

      {/* On a phone this foot is the bottom of a sheet: the extra padding keeps it above an iPhone's home bar. */}
      <div className="flex items-center justify-between gap-3 text-[12.5px] text-muted px-4 py-3 max-sm:pb-[calc(0.75rem+env(safe-area-inset-bottom))] border-t shrink-0" style={{ borderColor: 'var(--color-surface-border)' }}>
        <button type="button" className="hover:text-default" onClick={onSettings}>Notification settings</button>
        <button type="button" className="hover:text-default" onClick={onActivity}>See everything in Activity →</button>
      </div>
    </div>
  );
}
