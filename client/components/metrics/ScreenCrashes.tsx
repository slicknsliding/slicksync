'use client';

// Metrics > Health, "Screen crashes": pages that broke for someone, newest
// first (server/utils/screenCrashes.js). Tapping one shows exactly what is
// kept. On a TV the rows are for reading only, so they are not remote stops.
import { useEffect, useState } from 'react';
import { ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import { Badge, Card } from '@/components/ui';
import { V2Status } from '@/components/v2/V2Bits';
import { api, type ScreenCrash } from '@/lib/api';
import { useIsTV } from '@/lib/hooks/useIsTV';

const KEPT = 'Kept: the kind of error, the page, the version and the browser. Never kept: the error text, names, titles, addresses or who it happened to.';
const EMPTY = 'No crashes reported. If a page breaks for anyone, it shows up here.';

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const people = (c: ScreenCrash) => (c.peopleCapped ? '100 or more' : String(c.people));

function line(c: ScreenCrash) {
  const who = c.peopleCapped ? '100+ people' : `${c.people} ${c.people === 1 ? 'person' : 'people'}`;
  return [c.version, c.browsers[0]?.name, who].filter(Boolean).join(' · ');
}

function Detail({ c }: { c: ScreenCrash }) {
  const rows: [string, string][] = [
    ['Error type', c.kind],
    ['Page', c.page],
    ['Version', c.version],
    ['Browser', c.browsers.map((b) => b.name).join(', ') || 'Unknown'],
    ['People', `${people(c)}, counted and never named`],
    ['First seen', when(c.firstSeen)],
    ['Last seen', when(c.lastSeen)],
  ];
  return (
    <div className="mt-2.5 rounded-xl bg-surface-hover p-3 text-[13px]">
      <dl className="grid grid-cols-[minmax(84px,auto)_1fr] gap-x-6 gap-y-1">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className="text-default font-semibold break-words min-w-0">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="text-muted mt-2.5 leading-snug">{KEPT}</p>
    </div>
  );
}

function useCrashes(refreshKey: unknown) {
  const [crashes, setCrashes] = useState<ScreenCrash[] | null>(null);
  useEffect(() => {
    let live = true;
    api.getScreenCrashes()
      .then((r) => { if (live) setCrashes(r.crashes || []); })
      .catch(() => { if (live) setCrashes((was) => was ?? []); });
    return () => { live = false; };
  }, [refreshKey]);
  return crashes;
}

/** The row's summary; a button that opens what is kept, except on a TV. */
function Toggle({ open, onToggle, tv, className, children }: { open: boolean; onToggle: () => void; tv: boolean; className: string; children: React.ReactNode }) {
  if (tv) return <div className={className}>{children}</div>;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} className={`${className} w-full text-left cursor-pointer`}>
      {children}
    </button>
  );
}

export function ScreenCrashesCard({ refreshKey, timeAgo }: { refreshKey?: unknown; timeAgo: (iso: string | null) => string }) {
  const crashes = useCrashes(refreshKey);
  const tv = useIsTV();
  const [open, setOpen] = useState<string | null>(null);
  if (!crashes) return null;
  return (
    <Card padding="lg">
      <div className="flex items-center gap-2.5 mb-3">
        <div className="w-9 h-9 rounded-lg flex items-center justify-center bg-primary/10 text-primary">
          <ExclamationTriangleIcon className="w-5 h-5" />
        </div>
        <div>
          <h3 className="text-sm font-semibold text-default">Screen crashes</h3>
          <p className="text-xs text-muted">When a page breaks for someone, newest first</p>
        </div>
      </div>
      {crashes.length === 0 ? (
        <p className="text-sm text-muted">{EMPTY}</p>
      ) : (
        <div className="max-h-[28rem] overflow-y-auto">
          {crashes.map((c) => (
            <div key={c.id} className="py-2 border-t border-default first:border-t-0 first:pt-0">
              <Toggle open={open === c.id} onToggle={() => setOpen(open === c.id ? null : c.id)} tv={tv} className="flex items-start gap-3">
                <span className="w-2 h-2 rounded-full mt-1.5 flex-shrink-0 bg-warning" />
                <span className="flex-1 min-w-0">
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-sm text-default truncate">{c.kind} on {c.pageName}</span>
                    <span className="text-xs text-subtle flex-shrink-0" title={new Date(c.lastSeen).toLocaleString()}>{timeAgo(c.lastSeen)}</span>
                  </span>
                  <span className="block text-xs text-muted">{line(c)}</span>
                </span>
                <Badge variant="default" size="sm" className="flex-shrink-0">Crash</Badge>
              </Toggle>
              {open === c.id && !tv && <div className="pl-5"><Detail c={c} /></div>}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function ScreenCrashesV2({ refreshKey, timeAgo }: { refreshKey?: unknown; timeAgo: (iso: string | null) => string }) {
  const crashes = useCrashes(refreshKey);
  const tv = useIsTV();
  const [open, setOpen] = useState<string | null>(null);
  if (!crashes) return null;
  return (
    <section aria-label="Screen crashes">
      <div className="flex items-baseline gap-2.5 flex-wrap mb-3">
        <h2 className="text-lg font-semibold">Screen crashes</h2>
        <span className="text-muted text-[13px]">when a page breaks for someone · newest first</span>
      </div>
      {crashes.length === 0 ? (
        <div className="v2-list"><div className="v2-row text-muted text-[14px]">{EMPTY}</div></div>
      ) : (
        <div className="v2-list max-h-[32rem] overflow-y-auto">
          {crashes.map((c) => (
            <div key={c.id} className="border-t border-default first:border-t-0">
              <Toggle open={open === c.id} onToggle={() => setOpen(open === c.id ? null : c.id)} tv={tv} className="v2-row !border-t-0">
                <V2Status tone="warn">Crash</V2Status>
                <span className="flex-1 min-w-0">
                  <b className="text-default block break-words">{c.kind} on {c.pageName}</b>
                  <span className="block text-muted text-[12.5px]">{line(c)}</span>
                </span>
                <span className="text-muted text-[12.5px] shrink-0" title={new Date(c.lastSeen).toLocaleString()}>{timeAgo(c.lastSeen)}</span>
              </Toggle>
              {open === c.id && !tv && <div className="px-4 sm:pl-[78px] pb-3 -mt-1"><Detail c={c} /></div>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
