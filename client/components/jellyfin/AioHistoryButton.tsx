'use client';

// "AIOStreams history": every version of this person's AIOStreams
// configuration SlickSync has seen, what changed between them, and putting
// an earlier one back (server/utils/aioConfigHistory.js).
//
// Ways in: History in AioStreamsButton's box (the person page's AIOStreams
// pill, or its tile in the v2 design - the change alert opens it there with
// ?aioHistory=1), and AioHistoryPill - "History" on their Users card, in the
// same spot and the same box as Sync history on everyone else's card.

import { LoadErrorInline } from '@/components/ui/LoadState';
import { useEffect, useRef, useState } from 'react';
import { ClockIcon } from '@heroicons/react/24/outline';
import { ActionPill } from '@/components/user/ActionPill';
import { HistoryPopup } from '@/components/ui/HistoryPopup';
import { toast } from '@/components/ui/Toast';
import { Button, Modal } from '@/components/ui';
import { api, type AioHistory } from '@/lib/api';

const REASON: Record<string, string> = {
  seen: 'Seen',
  slicksync: 'Changed by SlickSync',
  restore: 'Put back',
  pause: 'Streaming paused by SlickSync',
  unpause: 'Streaming back on',
};

export type Kind = 'aiostreams' | 'aiometadata';
const TITLE = (name: string, kind: Kind = 'aiostreams') => `${kind === 'aiometadata' ? 'AIOMetadata' : 'AIOStreams'} history for ${name}`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const LINE = 'Every version of their configuration SlickSync has seen, newest first.';

export type Version = AioHistory['versions'][number];

/** Reads the history each time it opens, and again on Try again. */
export function useAioHistory(userId: string, open: boolean) {
  const [state, setState] = useState<AioHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    setError(null);
    api.getAioHistory(userId).then(setState).catch((e: any) => setError(e?.message || 'Could not read the history'));
  }, [open, userId, attempt]);
  return { state, setState, error, retry: () => setAttempt((n) => n + 1) };
}

export function AioHistoryBody({ state, error, retry, onPutBack, kind = 'aiostreams' }: {
  state: AioHistory | null;
  error: string | null;
  retry: () => void;
  onPutBack: (v: Version) => void;
  kind?: Kind;
}) {
  if (error) return <LoadErrorInline error={error} onRetry={retry} />;
  if (!state) return <div className="h-24 rounded-xl skeleton-fill" />;
  if (!state.available) return <p className="text-xs text-default">Only for someone added with their {kind === 'aiometadata' ? 'AIOMetadata' : 'AIOStreams'} configuration password.</p>;
  if (state.versions.length === 0) return <p className="text-xs text-subtle">Nothing kept yet - the configuration is read every 30 minutes.</p>;
  return (
    <div className="space-y-2">
      {state.versions.map((v) => (
        <div key={v.id} className="rounded-xl px-3 py-2 text-xs space-y-1" style={{ background: 'var(--color-surface-hover)' }}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-default">
              {new Date(v.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · {REASON[v.reason] || v.reason}
            </span>
            {/* The date is when it was first seen; this one is still the setup today. */}
            {v.current && (
              <span className="shrink-0 whitespace-nowrap text-[11px] font-medium" style={{ color: 'var(--color-success, #22c55e)' }}>
                In use now
              </span>
            )}
            {!v.current && (
              <button
                type="button"
                onClick={() => onPutBack(v)}
                className="shrink-0 whitespace-nowrap px-2 py-0.5 rounded-md border border-default text-[11px] text-default hover:bg-surface"
              >
                Put back
              </button>
            )}
          </div>
          <p className="text-subtle">
            {kind === 'aiometadata'
              ? `${plural(v.catalogs ?? 0, 'catalog')} · ${plural(v.users, 'household user')}`
              : `${plural(v.addons ?? 0, 'addon')} · ${plural(v.services ?? 0, 'service')} · ${plural(v.users, 'profile')}`}
          </p>
          {v.changes.length > 0 && <p className="text-muted">Since the one before: {v.changes.join(', ')}</p>}
        </div>
      ))}
    </div>
  );
}

/** "Put it back?" - choosing what to keep as it is now, then putting the version back. */
export function PutBackDialog({ userId, name, version, onClose, onDone, kind = 'aiostreams' }: {
  userId: string;
  name: string;
  kind?: Kind;
  version: Version | null;
  onClose: () => void;
  onDone: (state: AioHistory) => void;
}) {
  const [keep, setKeep] = useState({ services: true, users: true, apiKeys: true, signins: true });
  const aiom = kind === 'aiometadata';
  const [busy, setBusy] = useState(false);
  const doRestore = async () => {
    if (!version) return;
    setBusy(true);
    try {
      onDone(await api.restoreAioVersion(userId, version.id, keep));
      toast.success(`${name}'s ${aiom ? 'AIOMetadata' : 'AIOStreams'} configuration is back to how it was`);
      onClose();
    } catch (e: any) {
      toast.error(e?.message || 'Could not put that version back');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      isOpen={!!version}
      onClose={() => { if (!busy) onClose(); }}
      title={version ? `Put ${name}${aiom ? '’s AIOMetadata' : "'s"} configuration back to ${new Date(version.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}?` : ''}
    >
      <div className="space-y-4">
        <p className="text-sm text-muted">{aiom ? 'Its catalogs, language and settings come back.' : 'Its addons, filters and settings come back.'} Keep what is there now for:</p>
        <div className="space-y-2">
          {(aiom
            ? ([['users', 'Household users and their PINs'], ['signins', 'Other apps’ sign-ins to it'], ['apiKeys', 'API keys (TMDb, TVDB and others)']] as const)
            : ([['services', 'Debrid services and their keys'], ['users', 'Profiles and PINs'], ['apiKeys', 'API keys']] as const)
          ).map(([k, label]) => (
            <label key={k} className="flex items-center gap-2 text-sm text-default">
              <input type="checkbox" checked={keep[k]} onChange={(e) => setKeep((cur) => ({ ...cur, [k]: e.target.checked }))} />
              {label}
            </label>
          ))}
        </div>
        <div className="flex gap-3 justify-end">
          <Button variant="secondary" type="button" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="button" onClick={doRestore} isLoading={busy}>Put it back</Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * "History" on an AIOStreams person's Users card: the same pill and box as
 * Sync history on the other cards, between Limits and Caught up.
 */
export function AioHistoryPill({ userId, name, kind = 'aiostreams' }: { userId: string; name: string; kind?: Kind }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState<Version | null>(null);
  const history = useAioHistory(userId, open);
  const hasVersions = !!history.state?.available && history.state.versions.length > 0;
  return (
    // The card itself opens the person on a click; nothing done here - in
    // the pill, its popup or the Put back dialog - reaches it (React passes
    // a portal's events up through the component that rendered it).
    <span
      className="inline-flex max-w-full min-w-0"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <ActionPill ref={button} icon={ClockIcon} size="sm" open={open} onClick={() => setOpen((v) => !v)}>
        History
      </ActionPill>
      <HistoryPopup
        open={open}
        anchor={() => button.current?.getBoundingClientRect() ?? null}
        pointer="start"
        onClose={() => setOpen(false)}
        title={TITLE(name, kind)}
        line={LINE}
        note={hasVersions ? 'Read every 30 minutes.' : undefined}
      >
        <AioHistoryBody {...history} kind={kind} onPutBack={(v) => { setRestoring(v); setOpen(false); }} />
      </HistoryPopup>
      <PutBackDialog userId={userId} name={name} kind={kind} version={restoring} onClose={() => setRestoring(null)} onDone={history.setState} />
    </span>
  );
}
