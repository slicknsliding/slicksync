'use client';

// A Vault key's History: each time it was shown, copied, tested, changed, added or
// left SlickSync (a recovery kit, a move code, another check address), from which
// device and address, newest first (server/utils/vaultAccess.js).
// The clock button on a Classic card opens it; in v2 it is History in the
// card's menu. Either way the box opens next to the card, not on it.

import { useEffect, useRef, useState } from 'react';
import { ClockIcon } from '@heroicons/react/24/outline';
import { HistoryPopup, HistoryRow } from '@/components/ui/HistoryPopup';
import { LoadErrorInline } from '@/components/ui/LoadState';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { api, type VaultHistoryEntry } from '@/lib/api';
import { formatWhen } from '@/lib/relativeTime';

const ACTION: Record<VaultHistoryEntry['action'], string> = {
  shown: 'Shown',
  copied: 'Copied',
  moved: 'Moved to Addons',
  changed: 'Key changed',
  added: 'Added',
  swapped: 'Swapped with its backup key',
  tested: 'Tested',
  address: 'Now checked at a new address',
  kit: 'Saved in a recovery kit',
  sent: 'Sent to a new server',
};

/** "Tested: it works" / "Tested: rejected (403)"; a rejection reads amber. */
function testedLabel(result?: string | null): { text: string; bad: boolean } {
  if (result === 'ok') return { text: 'Tested: it works', bad: false };
  if (result?.startsWith('rejected')) {
    const code = result.split(':')[1];
    return { text: code ? `Tested: rejected (${code})` : 'Tested: rejected', bad: true };
  }
  return { text: 'Tested: no clear answer', bad: false };
}

function labelOf(e: VaultHistoryEntry): { text: string; bad: boolean } {
  if (e.action === 'tested') return testedLabel(e.result);
  if (e.action === 'address' && e.result) return { text: `Now checked at ${e.result}`, bad: false };
  return { text: ACTION[e.action] || e.action, bad: false };
}

function useVaultHistory(entryId: string, open: boolean) {
  const [entries, setEntries] = useState<VaultHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    setError(null);
    api.getVaultHistory(entryId).then((r) => setEntries(r.entries)).catch((e: Error) => setError(e?.message || 'Could not read the history'));
  }, [open, entryId, attempt]);
  return { entries, error, retry: () => setAttempt((n) => n + 1) };
}

/** The box itself, beside whatever `anchor` points at. */
export function VaultHistoryPopup({ entryId, name, open, anchor, around, onClose }: {
  entryId: string;
  name: string;
  open: boolean;
  anchor: () => DOMRect | null;
  /** The key's card: the box opens beside it, never on it. */
  around?: () => HTMLElement | null;
  onClose: () => void;
}) {
  const { entries, error, retry } = useVaultHistory(entryId, open);
  return (
    <HistoryPopup
      open={open}
      anchor={anchor}
      around={around}
      onClose={onClose}
      title={`History of ${name}’s key`}
      line="Each time it was shown, copied, tested, changed or saved in a kit, newest first."
      note="Kept for a year."
    >
      {error ? (
        <LoadErrorInline error={error} onRetry={retry} />
      ) : !entries ? (
        <div className="h-24 rounded-xl skeleton-fill" />
      ) : entries.length === 0 ? (
        <p className="text-xs text-subtle">Nothing yet. A line appears here the next time this key is shown, copied, tested, changed or saved in a kit.</p>
      ) : (
        <div className="space-y-2">
          {entries.map((e) => {
            const label = labelOf(e);
            const where = [e.device, e.ip].filter(Boolean).join(' · ') || (e.action === 'swapped' ? 'By SlickSync, after a failed check' : '');
            return (
              <HistoryRow key={e.id} head={<span className={label.bad ? 'text-warning' : undefined}>{`${formatWhen(e.at)} · ${label.text}`}</span>}>
                {where && <p className="text-subtle">{where}</p>}
              </HistoryRow>
            );
          })}
        </div>
      )}
    </HistoryPopup>
  );
}

/** The clock button on a Classic Vault card. */
export function VaultHistoryButton({ entryId, name }: { entryId: string; name: string }) {
  const isTV = useIsTV();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen((v) => !v);
  const btn = (
    <button
      ref={button}
      type="button"
      onClick={toggle}
      title="History"
      aria-label={`History of ${name}’s key`}
      aria-expanded={open}
      className="p-2 rounded-lg transition-colors"
      style={{ background: 'var(--color-surface-hover)' }}
    >
      <ClockIcon className="w-4 h-4" style={{ color: 'var(--color-text)' }} />
    </button>
  );
  return (
    <>
      {isTV ? <TVFocusable onEnterPress={toggle}>{btn}</TVFocusable> : btn}
      <VaultHistoryPopup
        entryId={entryId}
        name={name}
        open={open}
        anchor={() => button.current?.getBoundingClientRect() ?? null}
        around={() => button.current?.closest<HTMLElement>('[data-vault-card]') ?? null}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
