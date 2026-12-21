'use client';

// "From Vault" on a key field of the addon settings window: a small button
// that opens a list of the Vault's keys of the kind the field wants. Picking
// one fills the field. The list shows each key's name and last four
// characters only; the whole value comes from the Vault's own reveal (the
// same one the Vault page uses, recorded in the key's History) after the
// pick, and goes straight into the field, never into a message or address.

import { useCallback, useEffect, useRef, useState } from 'react';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { KeyIcon } from '@heroicons/react/24/outline';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { toast } from '@/components/ui/Toast';
import { api, type VaultPickerKey } from '@/lib/api';
import { vaultKeysFor } from '@/lib/vaultKeyKinds';

export function VaultKeyButton({ fieldKey, onPick }: {
  fieldKey: string;
  /** The chosen key's value and the Vault entry's name. */
  onPick: (value: string, entryName: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState<VaultPickerKey[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picking, setPicking] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);

  // The list is read when the popup opens (a key added in the Vault since shows up).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setFailed(false);
    api.getVaultKeyPicker()
      .then((r) => { if (!cancelled) setAll(r.entries); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [open]);

  const pick = async (entry: VaultPickerKey) => {
    if (picking) return;
    setPicking(true);
    try {
      const { secret } = await api.revealVaultSecret(entry.id, 'copy');
      onPick(secret, entry.name);
      setOpen(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not read that key from the Vault');
    } finally {
      setPicking(false);
    }
  };

  const { kind, keys } = vaultKeysFor(fieldKey, all ?? []);
  const row = 'w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg text-left text-[13.5px] hov-surface transition-colors';

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-subtle hover:text-default transition-colors normal-case"
      >
        <KeyIcon className="w-3.5 h-3.5" aria-hidden />
        <span>From Vault</span>
      </button>
      {open && (
        <AnchoredPopup anchorRef={anchorRef} onClose={close} label={kind ? `${kind} keys in your Vault` : 'Keys in your Vault'} width={300} align="end" caret closeButton={false} remote>
          <div className="text-[13.5px] font-bold text-default pb-2 border-b border-default">
            {kind ? `${kind} keys in your Vault` : 'Keys in your Vault'}
          </div>
          <div className="py-1.5 flex flex-col">
            {failed ? (
              <p className="px-3 py-2 text-[13px] text-muted">Could not read the Vault.</p>
            ) : all === null ? (
              <p className="px-3 py-2 text-[13px] text-muted">Loading…</p>
            ) : keys.length === 0 ? (
              <p className="px-3 py-2 text-[13px] text-muted">{kind ? `No ${kind} key in your Vault yet` : 'No keys in your Vault yet'}</p>
            ) : keys.map((k) => (
              <button key={k.id} type="button" disabled={picking} onClick={() => pick(k)} className={row}>
                <span className="min-w-0 truncate font-semibold text-default">{k.name}</span>
                <span className="shrink-0 font-mono text-xs text-subtle">{`••••${k.tail}`}</span>
              </button>
            ))}
          </div>
          <div className="pt-1.5 border-t border-default">
            <Link href="/vault" onClick={close} className={`${row} text-muted`}>Open the Vault</Link>
          </div>
        </AnchoredPopup>
      )}
    </>
  );
}
