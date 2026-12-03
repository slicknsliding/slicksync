'use client';

// "Update my rows when catalogs change", in the person's own Settings: their
// choice, off by default (server/utils/traxCatalogFollow.js). On, a catalog
// that is added, renamed or removed reaches the rows on their Stremio or
// Nuvio home within about a minute. Shown only with SlickTrax on for them.

import { useEffect, useState, type ReactNode } from 'react';
import { ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { MeRow } from '@/components/v2/MeBits';
import { userSync } from '@/lib/user-api';

const TITLE = 'Update my rows when catalogs change';
const LINE = 'When a catalog is added, renamed or removed, the rows on your Stremio or Nuvio home change to match within a minute. Off: your rows stay as they are.';

export function FollowCatalogsSetting({ userId, authKey, variant, wrap }: {
  userId: string | null | undefined;
  authKey: string | null | undefined;
  /** classic: a card under the account details; v2: a row in the You box. */
  variant: 'classic' | 'v2';
  /** The page's TV wrapper for the switch (classic only; the newer design never shows on TV). */
  wrap?: (node: ReactNode, onEnter: () => void) => ReactNode;
}) {
  const [state, setState] = useState<{ available: boolean; on: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!userId || !authKey) return;
    userSync.getFollowCatalogs(userId, authKey).then(setState).catch(() => setState(null));
  }, [userId, authKey]);

  if (!state?.available || !userId || !authKey) return null;

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await userSync.setFollowCatalogs(userId, authKey, !state.on);
      setState({ available: next.available !== false, on: next.on === true });
      toast.success(next.on ? 'Your rows will follow catalog changes' : 'Your rows stay as they are');
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not change that');
    } finally {
      setBusy(false);
    }
  };

  const sw = <ToggleSwitch checked={state.on} onChange={toggle} disabled={busy} title={TITLE} />;

  if (variant === 'v2') {
    return <MeRow title={TITLE} line={LINE}>{sw}</MeRow>;
  }

  return (
    <div className="flex items-center justify-between p-4 rounded-lg mt-4" style={{ background: 'var(--color-surface-elevated)' }}>
      <div className="flex-1 min-w-0 pr-2">
        <h3 className="font-medium mb-1" style={{ color: 'var(--color-text)' }}>{TITLE}</h3>
        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>{LINE}</p>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <span className={`text-sm font-medium ${state.on ? 'text-success' : 'text-muted'}`}>{state.on ? 'On' : 'Off'}</span>
        {wrap ? wrap(sw, toggle) : sw}
      </div>
    </div>
  );
}
