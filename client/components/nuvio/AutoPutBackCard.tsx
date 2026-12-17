'use client';

// The account-wide "Put wiped collections back by themselves" switch on the
// Nuvio Collections page, under the account picker. Off by default. The
// server does the work (utils/collectionsGuard.js); this only shows and saves
// the switch. One switch covers every Nuvio account.

import { useEffect, useState } from 'react';
import { Card, ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { api } from '@/lib/api';

export function AutoPutBackCard({ v2 = false }: { v2?: boolean }) {
  const isTV = useIsTV();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api.getCollectionsAutoRestore().then((r) => { if (alive) setOn(r.autoRestore === true); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const flip = async () => {
    if (busy) return;
    const next = !on;
    setBusy(true);
    setOn(next);
    try {
      const r = await api.setCollectionsAutoRestore(next);
      setOn(r.autoRestore === true);
    } catch {
      setOn(!next);
      toast.error('Could not save that');
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <div className="flex items-center gap-4">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-default">Put wiped collections back by themselves</p>
        <p className="text-xs text-subtle mt-0.5">
          If a profile’s collections are emptied completely, SlickSync puts back the last good copy once and tells you. If they’re wiped again, it stops and asks you instead. Home rows are always left to you.
        </p>
      </div>
      {isTV ? (
        <TVFocusable onEnterPress={flip}>
          <ToggleSwitch checked={on} onChange={flip} disabled={busy} title="Put wiped collections back by themselves" />
        </TVFocusable>
      ) : (
        <ToggleSwitch checked={on} onChange={flip} disabled={busy} title="Put wiped collections back by themselves" />
      )}
    </div>
  );

  return v2
    ? <div className="v2-box v2-box-pad mt-5">{body}</div>
    : <Card padding="lg" className="mb-6">{body}</Card>;
}
