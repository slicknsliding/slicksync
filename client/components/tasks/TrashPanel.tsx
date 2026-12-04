'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { toast } from '@/components/ui/Toast';
import { api } from '@/lib/api';
import { TrashIcon } from '@heroicons/react/24/outline';
import { fxBuzz, fxLeaveRow } from '@/lib/effects';
import { MembershipPickPopup } from '@/components/ui/MembershipPicker';

// Recently deleted things, restorable for 30 days - grown from catalogs and
// addons to the full destructive set: users, groups, group memberships,
// vault entries, graveyard wipes and history imports.
//
// The undo toast (see undoToast.tsx) covers the "I just did that by mistake"
// case; this covers "I deleted that last week and want it back". Same
// archive behind both.

type TrashRow = Awaited<ReturnType<typeof api.getTrash>>[number];

// The stored kind keys are compact - render them as words. An import entry
// inverts the verb: "restoring" it REMOVES the rows that import created.
const KIND_LABELS: Record<string, string> = {
  catalog: 'Catalog', addon: 'Addon', user: 'User', group: 'Group',
  membership: 'Group removal', vault: 'Vault entry', wipe: 'Graveyard wipe', import: 'History import', viewing: 'Removed viewing',
};

export function TrashPanel() {
  const [items, setItems] = useState<TrashRow[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Each row's element, for the way it leaves: aside when it is restored, red when it is deleted for good.
  const rows = useRef(new Map<string, HTMLDivElement>());
  // Someone whose membership ended comes back with a new end date, picked in a
  // popup under their Bring back button.
  const [picking, setPicking] = useState<string | null>(null);
  const pickAnchor = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.getTrash());
    } catch {
      // A trash list that cannot load is not worth an error banner - the
      // panel simply shows nothing.
      setItems([]);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const restore = async (item: TrashRow, days?: number) => {
    setBusyId(item.id);
    try {
      await api.restoreFromTrash(item.id, days === undefined ? undefined : { days });
      setPicking(null);
      toast.success(item.kind === 'import' ? `Import undone - ${item.label} removed again` : item.membershipEnded ? `Brought back ${item.label}` : `Restored ${item.label}`);
      await fxLeaveRow(rows.current.get(item.id), 'away');
      setItems((prev) => (prev || []).filter((i) => i.id !== item.id));
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Restore failed';
      toast.error(message);
      // Already back, or gone from here: the list is out of date.
      if (/already brought back/i.test(message)) { setPicking(null); load(); }
    } finally {
      setBusyId(null);
    }
  };

  const purge = async (item: TrashRow) => {
    // This is the one delete with nothing behind it, so it asks first.
    if (!confirm(`Permanently delete "${item.label}"? This cannot be undone.`)) return;
    setBusyId(item.id);
    try {
      await api.purgeTrashItem(item.id);
      fxBuzz();
      await fxLeaveRow(rows.current.get(item.id), 'gone');
      setItems((prev) => (prev || []).filter((i) => i.id !== item.id));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not remove that item');
    } finally {
      setBusyId(null);
    }
  };

  if (!items || items.length === 0) return null;

  return (
    <Card padding="lg">
      <h3 className="text-base font-semibold text-default mb-1">Recently deleted</h3>
      <p className="text-xs text-muted mb-4">
        Deleted users, people whose membership ended, groups, addons, catalogs, vault entries, graveyard wipes and history imports are kept for 30 days. Restoring puts one back as it was; someone whose membership ended comes back with a new end date.
      </p>
      <div className="space-y-2">
        {items.map((item) => (
          <div
            key={item.id}
            ref={(el) => { if (el) rows.current.set(item.id, el); else rows.current.delete(item.id); }}
            // Phones: the buttons go under the text, so a name is not squeezed to "P...".
            className="flex flex-wrap sm:flex-nowrap items-center gap-3 p-3 rounded-xl"
            style={{ background: 'var(--color-surface-hover)' }}
          >
            <TrashIcon className="w-4 h-4 text-subtle shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium text-default truncate">{item.label}</span>
                <Badge variant="muted" size="sm">{KIND_LABELS[item.kind] || item.kind}</Badge>
              </div>
              <p className="text-xs text-muted mt-0.5">
                {item.membershipEnded && item.endedOn
                  ? `Membership ended ${new Date(item.endedOn).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · watch history kept · ${item.expiresInDays} day${item.expiresInDays === 1 ? '' : 's'} left`
                  : `Deleted ${new Date(item.deletedAt).toLocaleDateString()} · ${item.expiresInDays} day${item.expiresInDays === 1 ? '' : 's'} left`}
              </p>
            </div>
            <div className="flex gap-2 shrink-0 max-sm:basis-full max-sm:pl-7">
              {item.membershipEnded ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="whitespace-nowrap"
                  isLoading={busyId === item.id}
                  aria-haspopup="dialog"
                  aria-expanded={picking === item.id}
                  onClick={(e) => { pickAnchor.current = e.currentTarget; setPicking(picking === item.id ? null : item.id); }}
                >
                  Bring back
                </Button>
              ) : (
                <Button variant="secondary" size="sm" className="whitespace-nowrap" isLoading={busyId === item.id} onClick={() => restore(item)}>{item.kind === 'import' ? 'Undo import' : 'Restore'}</Button>
              )}
              <Button variant="ghost" size="sm" className="whitespace-nowrap" disabled={busyId === item.id} onClick={() => purge(item)}>Delete forever</Button>
            </div>
          </div>
        ))}
      </div>
      {picking && (() => {
        const item = items.find((i) => i.id === picking);
        if (!item) return null;
        return (
          <MembershipPickPopup
            anchorRef={pickAnchor}
            title={`Bring ${item.label} back for`}
            from={new Date()}
            note="Their addons go back on at the next sync."
            confirmLabel="Bring back"
            busy={busyId === item.id}
            onConfirm={(days) => restore(item, days)}
            onClose={() => setPicking(null)}
          />
        );
      })()}
    </Card>
  );
}
