'use client';

// "Keep my apps in step" (server/utils/watchCopy/inStep.js): sign in to two
// apps or more, see who is who, press Start. The first page of an account
// that only wants that (lib/arrange usePurpose), and there for anyone else.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckIcon, ChevronRightIcon, LockClosedIcon } from '@heroicons/react/24/outline';
import { Header } from '@/components/layout/Header';
import { CreateUserModal } from '@/components/modals/CreateUserModal';
import { Avatar, Button } from '@/components/ui';
import { LoadError } from '@/components/ui/LoadState';
import { toast } from '@/components/ui/Toast';
import { api, type InStepApp, type InStepPlace, type InStepRow, type InStepState } from '@/lib/api';
import { APPS, APP_ORDER } from '@/lib/appNames';
import { useLayoutMode } from '@/lib/layout-mode';
import { formatRelativeTime } from '@/lib/relativeTime';
import { PlacePicker } from './PlacePicker';

type Step = 'apps' | 'who' | 'on';
type Open = { row: number; app: InStepApp; key: string | null };

export function InStepPage() {
  const { layoutMode } = useLayoutMode();
  const [data, setData] = useState<InStepState | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  // Where the person went; without that, the rows that are on, or signing in.
  const [chosen, setChosen] = useState<Step | null>(null);
  const [draft, setDraft] = useState<string[][]>([]);
  const [signIn, setSignIn] = useState<InStepApp | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [busy, setBusy] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);

  const load = useCallback(async (fresh = false) => {
    try {
      const next = await api.getInStep(fresh);
      setData(next);
      setFailed(null);
      return next;
    } catch (e) {
      setFailed(e);
      return null;
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  const byKey = useMemo(() => new Map((data?.places || []).map((p) => [p.key, p])), [data]);
  const signedIn = APP_ORDER.filter((a) => data?.places.some((p) => p.app === a));
  const step: Step = chosen ?? (data?.rows.length ? 'on' : 'apps');

  // While it's on: what moved, and sooner while the first look is still going.
  const waiting = step === 'on' && !!data?.rows.some((r) => !r.lastPass && !r.error);
  useEffect(() => {
    if (step !== 'on' || open || busy) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, waiting ? 6000 : 30000);
    return () => clearInterval(t);
  }, [step, open, busy, waiting, load]);

  const go = (to: Step) => {
    setOpen(null);
    // Rows of two or more first; somebody on one app only comes after.
    if (to === 'who' && data) setDraft([...data.proposal].sort((a, b) => Number(b.length > 1) - Number(a.length > 1)));
    setChosen(to);
    window.scrollTo({ top: 0 });
  };

  // A locked profile waits for its PIN or password; one that is on already stays.
  const kept = new Set(data?.rows.flatMap((r) => r.places));
  const ready = (row: string[]) => row.filter((k) => kept.has(k) || !byKey.get(k)?.locked);

  const save = async (rows: string[][]) => {
    setBusy(true);
    try {
      const next = await api.saveInStep(rows.map(ready).filter((r) => r.length > 1));
      setData(next);
      setChosen(next.rows.length ? 'on' : 'apps');
      return true;
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not keep them in step');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const rows: string[][] = step === 'on' ? (data?.rows || []).map((r) => r.places) : draft;

  // Put a profile (or none) where `old` was. One that was on another row changes places with it.
  const put = (list: string[][], row: number, old: string | null, key: string | null) => {
    const from = key ? list.findIndex((r) => r.includes(key)) : -1;
    const next = list.map((r, i) => {
      if (i === row) return [...r.filter((k) => k !== old), ...(key ? [key] : [])];
      if (i === from) return [...r.filter((k) => k !== key), ...(old ? [old] : [])];
      return r;
    });
    // Left out: on a row of its own, so it can still be picked.
    if (old && from < 0) next.push([old]);
    return next.filter((r) => r.length);
  };
  const pick = async (key: string | null) => {
    if (!open) return;
    const next = put(rows, open.row, open.key, key);
    setOpen(null);
    if (step === 'on') await save(next);
    else setDraft(next);
  };

  const start = rows.some((r) => ready(r).length > 1);
  const trouble = (data?.rows || []).filter((r) => r.error);
  const line = step === 'apps' ? 'Sign in to two or more. That’s all it needs.'
    : step === 'who' ? 'Same person, same row. Matched by name; tap one to change it.'
    : trouble.length ? `${trouble.length === 1 ? faceOf(trouble[0].places, byKey).name : `${trouble.length} people`} ${trouble.length === 1 ? 'needs' : 'need'} a look`
    : waiting ? 'Taking a first look'
    : 'Everything is in step';
  const dot = step !== 'on' ? null : trouble.length ? 'var(--color-warning)' : waiting ? 'var(--color-primary)' : 'var(--color-success)';
  const status = <>{dot && <span className="mr-[7px] inline-block h-2 w-2 rounded-full align-middle" style={{ background: dot }} />}{line}</>;
  const inBar = layoutMode === 'nebula';

  return (
    <>
      {!inBar && <Header title="Keep my apps in step" subtitle={line} />}
      <div className="relative mx-auto w-full max-w-[660px] px-4 pb-10 pt-6 sm:px-5">
        {inBar && (
          <div className="mb-[18px] text-center">
            <h1 className="font-display text-2xl font-bold text-default">Keep my apps in step</h1>
            <p className="mt-1 text-sm text-muted" aria-live="polite">{status}</p>
          </div>
        )}

        {!data && (failed
          ? <LoadError what="your apps" error={failed} onRetry={() => { setFailed(null); void load(); }} />
          : <div className="h-72 animate-pulse rounded-[18px] border border-default bg-surface" />)}

        {data && step === 'apps' && (
          <Box>
            {APP_ORDER.map((a) => {
              const n = data.places.filter((p) => p.app === a).length;
              return (
                <button
                  key={a}
                  type="button"
                  onClick={() => { setSignIn(a); setSignInOpen(true); }}
                  className={`mt-2 flex w-full items-center gap-3.5 rounded-[14px] border px-3.5 py-[13px] text-left transition-colors first:mt-0 hover:border-primary ${n ? '' : 'border-transparent bg-surface-hover'}`}
                  style={n ? { background: 'color-mix(in srgb, var(--color-success) 8%, transparent)', borderColor: 'color-mix(in srgb, var(--color-success) 35%, transparent)' } : undefined}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={APPS[a].logo} alt="" className="h-[34px] w-[34px] shrink-0 rounded-[9px] object-contain" />
                  <span className="min-w-0 flex-1">
                    <b className="block text-[15px] text-default">{APPS[a].name}</b>
                    <span className="text-[13px] text-muted">{n ? `Signed in${n > 1 ? ` · ${n} profiles` : ''}` : 'Sign in'}</span>
                  </span>
                  {n ? <CheckIcon className="h-[18px] w-[18px] shrink-0 text-success" strokeWidth={2.4} /> : <ChevronRightIcon className="h-4 w-4 shrink-0 text-subtle" />}
                </button>
              );
            })}
            <Button variant="primary" className="mt-4 w-full" disabled={signedIn.length < 2} onClick={() => go('who')}>Next</Button>
            {data.rows.length > 0 && <Back onClick={() => go('on')} />}
          </Box>
        )}

        {data && step !== 'apps' && (
          <Box>
            {rows.map((keys, i) => {
              const places = keys.map((k) => byKey.get(k)).filter((p): p is InStepPlace => !!p);
              if (!places.length) return null;
              const face = faceOf(keys, byKey);
              const row = step === 'on' ? data.rows[i] : null;
              // What's on it, and while picking, the apps nobody is picked on yet.
              const chips: { app: InStepApp; p: InStepPlace | null }[] = row
                ? places.map((p) => ({ app: p.app, p }))
                : signedIn.flatMap((app): { app: InStepApp; p: InStepPlace | null }[] => {
                  const on = places.filter((p) => p.app === app);
                  return on.length ? on.map((p) => ({ app, p })) : [{ app, p: null }];
                });
              return (
                <div key={row?.id ?? keys[0]} className="flex gap-3.5 border-t border-default py-3.5 first:border-t-0 first:pt-1 last:pb-1">
                  <Avatar name={face.name} src={face.avatar} email={face.email} useGravatar={face.useGravatar} colorIndex={face.colorIndex} size="md" />
                  <div className="min-w-0 flex-1">
                    <b className="block truncate text-[15.5px] text-default">{face.name}</b>
                    {row && <RowLine row={row} />}
                    <div className="mt-2 flex flex-wrap gap-[7px]">
                      {chips.map(({ app, p }) => {
                        const key = p?.key ?? null;
                        const isOpen = open?.row === i && open.app === app && open.key === key;
                        return (
                          <button
                            key={key ?? app}
                            type="button"
                            disabled={busy}
                            aria-haspopup="dialog"
                            aria-expanded={isOpen}
                            aria-label={`${APPS[app].name}: ${p ? p.name : 'nobody picked'}`}
                            onClick={(e) => { anchor.current = e.currentTarget; setOpen(isOpen ? null : { row: i, app, key }); }}
                            className={`inline-flex max-w-full items-center gap-[7px] rounded-full border py-1.5 pl-[7px] pr-[11px] text-[13px] transition-colors hover:border-primary disabled:opacity-60 ${p && !p.locked ? 'border-transparent bg-surface-hover text-default' : 'border-dashed border-default text-subtle'}`}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={APPS[app].logo} alt="" className={`h-[18px] w-[18px] shrink-0 rounded-[5px] object-contain ${p && !p.locked ? '' : 'opacity-40'}`} />
                            <span className="truncate">{p ? p.name : 'Pick one'}</span>
                            {p?.locked && <LockClosedIcon className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })}
            {step === 'who' && (
              <>
                <Button variant="primary" className="mt-4 w-full" disabled={!start} isLoading={busy} onClick={() => void save(rows)}>Start</Button>
                <Back onClick={() => go('apps')} />
              </>
            )}
          </Box>
        )}

        {data && step === 'on' && (
          <div className="mt-3.5 flex flex-wrap justify-center gap-2">
            <button type="button" onClick={() => go('apps')} className={pill}>Add an app</button>
            <Link href="/tasks/aiosync" className={pill}>Copy older history</Link>
          </div>
        )}
      </div>

      {open && rows[open.row] && (
        <PlacePicker
          key={`${open.row}-${open.app}-${open.key}`}
          anchorRef={anchor}
          app={open.app}
          places={(data?.places || []).filter((p) => p.app === open.app)}
          current={(open.key && byKey.get(open.key)) || null}
          nameOn={(key) => {
            const at = rows.findIndex((r) => r.includes(key));
            return at >= 0 && at !== open.row && rows[at].length > 1 ? faceOf(rows[at], byKey).name : null;
          }}
          leaveOut={step === 'on' && rows[open.row].length === 2 ? 'Stop keeping them in step' : 'Leave out'}
          onPick={(key) => void pick(key)}
          onUnlocked={async (key) => {
            await load(true);
            if (step === 'who') setDraft(put(rows, open.row, open.key, key));
          }}
          onClose={() => setOpen(null)}
        />
      )}

      <CreateUserModal
        isOpen={signInOpen}
        app={signIn ?? 'stremio'}
        onClose={() => setSignInOpen(false)}
        onAdded={() => void load(true)}
      />
    </>
  );
}

const pill = 'rounded-full border border-default px-4 py-[9px] text-[13.5px] font-semibold text-default transition-colors hover:border-primary';

function Box({ children }: { children: React.ReactNode }) {
  return <div className="rounded-[18px] border border-default bg-surface p-[18px]">{children}</div>;
}

function Back({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} className="mt-2 w-full rounded-xl py-2 text-sm font-medium text-muted transition-colors hover:text-default">Back</button>;
}

/** Who a row is: the name most of its profiles go by, and the first picture there is. */
function faceOf(keys: string[], byKey: Map<string, InStepPlace>) {
  const places = keys.map((k) => byKey.get(k)).filter((p): p is InStepPlace => !!p);
  const count = (name: string) => places.filter((p) => p.name.toLowerCase() === name.toLowerCase()).length;
  const name = places.reduce((best, p) => (count(p.name) > count(best) ? p.name : best), places[0]?.name || '');
  const person = places.find((p) => p.person)?.person;
  return {
    name,
    avatar: person?.avatarUrl || places.find((p) => p.person?.avatarUrl)?.person?.avatarUrl || places.find((p) => p.avatar)?.avatar || undefined,
    email: person?.email || undefined,
    useGravatar: person?.useGravatar,
    colorIndex: person?.colorIndex,
  };
}

function RowLine({ row }: { row: InStepRow }) {
  if (row.error) return <Link href={`/users/${row.id}`} className="mt-px block text-[13px] text-warning hover:underline">{row.error}</Link>;
  const last = row.last;
  if (!last) return <p className="mt-px text-[13px] text-muted">What’s watched from now on shows up on the others</p>;
  // "Nuvio · Kids": the app is enough, unless both ends are on the same one.
  const app = (label: string) => label.split(' · ')[0];
  const same = last.to.some((l) => app(l) === app(last.from));
  const name = (label: string) => (same ? label.replace(' · ', ' ') : app(label));
  const episode = /S\d+ E\d+/.exec(last.what)?.[0];
  return (
    <p className="mt-px text-[13px] text-muted">
      {[[last.title, episode].filter(Boolean).join(' '), `${name(last.from)} → ${[...new Set(last.to.map(name))].join(', ')}`, (formatRelativeTime(last.at) || '').toLowerCase()].join(' · ')}
    </p>
  );
}
