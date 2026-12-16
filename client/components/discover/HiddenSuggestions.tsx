'use client';

// "Hidden from suggestions", folded under the For you rows: what anyone in the
// household marked Not interested, each with Bring back. Closed on every visit.
// Hiding is household-wide (NotInterestedItem has no person), so the fold says
// so: bringing a title back lets it show up for everyone again. Titles pushed
// down by a sad reaction are a different thing and are not listed here.

import { useEffect, useState } from 'react';
import { ChevronDownIcon } from '@heroicons/react/20/solid';
import { api, type HiddenSuggestion } from '@/lib/api';
import { toast } from '@/components/ui/Toast';
import { TVFocusable } from '@/components/tv/TVFocusable';

function Stop({ tv, onEnter, children }: { tv: boolean; onEnter: () => void; children: React.ReactElement }) {
  return tv ? <TVFocusable onEnterPress={onEnter}>{children}</TVFocusable> : children;
}

export function HiddenSuggestions({ refreshKey, tv = false }: {
  /** Changes when a title was hidden or brought back elsewhere on the page. */
  refreshKey: number;
  tv?: boolean;
}) {
  const [items, setItems] = useState<HiddenSuggestion[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    api.getNotInterested().then((r) => { if (live) setItems(r.items); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [refreshKey]);

  if (!items || items.length === 0) return null;

  const bringBack = async (item: HiddenSuggestion) => {
    setItems((prev) => (prev ? prev.filter((i) => i.itemId !== item.itemId) : prev));
    try {
      await api.unmarkNotInterested(item.itemId);
    } catch (e) {
      setItems((prev) => (prev && !prev.some((i) => i.itemId === item.itemId) ? [item, ...prev] : prev));
      toast.error(e instanceof Error ? e.message : 'Could not bring it back');
    }
  };

  const toggle = () => setOpen((o) => !o);
  const count = `${items.length} title${items.length === 1 ? '' : 's'}, hidden by the household`;

  return (
    <div className="mt-5 rounded-2xl border border-default bg-surface overflow-hidden">
      <Stop tv={tv} onEnter={toggle}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="w-full flex items-center gap-2.5 px-4 py-3 text-left hover:bg-surface-hover transition-colors"
        >
          <span className="text-sm font-semibold text-default">Hidden from suggestions</span>
          <span className="text-[12.5px] text-muted min-w-0 truncate">{count}</span>
          <span className="flex-1" />
          <ChevronDownIcon className={`w-4 h-4 text-muted shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </Stop>
      {open && (
        <div className="px-4 pb-4 pt-1">
          <p className="text-[13px] text-muted mb-3">
            Hiding is for the whole household: a title hidden by anyone stays out of everyone’s suggestions. Bring it back and it can show up for everyone again.
          </p>
          <div className="flex flex-wrap gap-3">
            {items.map((item) => {
              const name = item.itemName || item.itemId;
              return (
                <div key={item.itemId} className="w-28">
                  <div className="aspect-[2/3] rounded-xl overflow-hidden bg-surface-hover">
                    {item.poster && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={item.poster}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover"
                        onError={(e) => { e.currentTarget.remove(); }}
                      />
                    )}
                  </div>
                  <p className="text-xs text-default mt-1.5 truncate" title={name}>{name}</p>
                  <Stop tv={tv} onEnter={() => { void bringBack(item); }}>
                    <button
                      type="button"
                      onClick={() => { void bringBack(item); }}
                      aria-label={`Bring back ${name}`}
                      className="mt-1.5 w-full py-1.5 rounded-full text-xs font-semibold border border-default bg-surface-hover text-default hover:border-primary transition-colors"
                    >
                      Bring back
                    </button>
                  </Stop>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
