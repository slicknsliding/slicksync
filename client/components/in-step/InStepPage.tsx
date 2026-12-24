'use client';

// "Keep my apps in step" (server/utils/watchCopy/inStep.js): sign in to two
// apps or more, see who is who, press Start. The first page of an account
// that only wants that (lib/arrange usePurpose), and there for anyone else.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, LockClosedIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { Header } from '@/components/layout/Header';
import { CreateUserModal } from '@/components/modals/CreateUserModal';
import { Avatar, Button } from '@/components/ui';
import { LoadError } from '@/components/ui/LoadState';
import { toast } from '@/components/ui/Toast';
import { api, type InStepApp, type InStepPlace, type InStepRow, type InStepState } from '@/lib/api';
import { APPS, APP_ORDER } from '@/lib/appNames';
import { IN_STEP_PAGE } from '@/lib/arrange';
import { useLayoutMode } from '@/lib/layout-mode';
import { formatRelativeTime } from '@/lib/relativeTime';
import { useBackWhereFrom } from '@/lib/useBackWhereFrom';
import { PlacePicker } from './PlacePicker';
import { SamePicker } from './SamePicker';

type Step = 'apps' | 'who' | 'on';
type Open = { row: number; app: InStepApp; key: string | null };

export function InStepPage() {
  const { layoutMode } = useLayoutMode();
  const leave = useBackWhereFrom(IN_STEP_PAGE);
  const [data, setData] = useState<InStepState | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  // Where the person went; without that, the rows that are on, or signing in.
  const [chosen, setChosen] = useState<Step | null>(null);
  const [draft, setDraft] = useState<string[][]>([]);
  const [signIn, setSignIn] = useState<InStepApp | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  // The profile being matched, by key.
  const [matching, setMatching] = useState<string | null>(null);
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
    setMatching(null);
    if (to === 'who' && data) setDraft(data.proposal);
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

  // Who a profile on its own could be: everyone matched, and the other apps' unmatched ones.
  const alone = matching ? byKey.get(matching) : undefined;
  const options = alone ? rows.flatMap((keys, row) => {
    const first = byKey.get(keys[0]);
    if (!first || keys.includes(alone.key) || (keys.length < 2 && first.app === alone.app)) return [];
    return [{ row, name: faceOf(keys, byKey).name, app: first.app }];
  }).sort((a, b) => rows[b.row].length - rows[a.row].length) : [];
  const match = (row: number) => {
    if (matching) setDraft(rows.map((r, i) => (i === row ? [...r, matching] : r.filter((k) => k !== matching))).filter((r) => r.length));
    setMatching(null);
  };
  const takeOff = (row: number, key: string) => setDraft(put(rows, row, key, null));

  const back = step === 'who' ? () => go('apps') : step === 'apps' && data?.rows.length ? () => go('on') : leave;
  const start = rows.some((r) => ready(r).length > 1);
  const trouble = (data?.rows || []).filter((r) => r.error);
  const line = step === 'apps' ? 'Sign in to two or more. That’s all it needs.'
    : step === 'who' ? 'Which profiles are the same person?'
    : trouble.length ? `${trouble.length === 1 ? faceOf(trouble[0].places, byKey).name : `${trouble.length} people`} ${trouble.length === 1 ? 'needs' : 'need'} a look`
    : waiting ? 'Taking a first look'
    : 'Everything is in step';
  const dot = step !== 'on' ? null : trouble.length ? 'var(--color-warning)' : waiting ? 'var(--color-primary)' : 'var(--color-success)';
  const status = <>{dot && <span className="mr-[7px] inline-block h-2 w-2 rounded-full align-middle" style={{ background: dot }} />}{line}</>;
  const inBar = layoutMode === 'nebula';

  return (
    <>
      {!inBar && <Header title="Keep my apps in step" subtitle={line} leading={back && <Back onClick={back} />} />}
      <div className="relative mx-auto w-full max-w-[660px] px-4 pb-10 pt-6 sm:px-5">
        {inBar && back && <div className="-ml-2 mb-2"><Back onClick={back} /></div>}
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
          </Box>
        )}

        {data && step === 'who' && (
          <Box>
            {!rows.some((r) => r.length > 1) && <p className="py-1.5 text-center text-sm text-muted">Nobody is matched yet. Tap a profile below.</p>}
            {rows.map((keys, i) => (keys.length > 1 ? (
              <Person key={keys[0]} face={faceOf(keys, byKey)}>
                {keys.map((k) => byKey.get(k)).filter((p): p is InStepPlace => !!p).map((p) => {
                  const isOpen = open?.row === i && open.key === p.key;
                  return (
                    <button
                      key={p.key}
                      type="button"
                      aria-label={p.locked ? `${APPS[p.app].name}: ${p.name}, needs its ${p.locked === 'pin' ? 'PIN' : 'password'}` : `Take ${p.name} on ${APPS[p.app].name} off`}
                      aria-haspopup={p.locked ? 'dialog' : undefined}
                      aria-expanded={p.locked ? isOpen : undefined}
                      onClick={(e) => {
                        setMatching(null);
                        if (!p.locked) { takeOff(i, p.key); return; }
                        anchor.current = e.currentTarget;
                        setOpen(isOpen ? null : { row: i, app: p.app, key: p.key });
                      }}
                      className={chip(!p.locked)}
                    >
                      <Logo app={p.app} dim={!!p.locked} />
                      <span className="truncate">{p.name}</span>
                      {p.locked ? <LockClosedIcon className="h-3.5 w-3.5 shrink-0" /> : <XMarkIcon className="h-3.5 w-3.5 shrink-0 text-subtle" />}
                    </button>
                  );
                })}
              </Person>
            ) : null))}
            {rows.some((r) => r.length === 1) && (
              <div className="mt-2 border-t border-default pt-4">
                <b className="block text-[14.5px] text-default">Not matched</b>
                <p className="mt-px text-[13px] text-muted">These stay as they are. Tap one to match it.</p>
                <div className="mt-2.5 flex flex-wrap gap-[7px]">
                  {rows.filter((r) => r.length === 1).map(([k]) => byKey.get(k)).filter((p): p is InStepPlace => !!p).map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      aria-haspopup="dialog"
                      aria-expanded={matching === p.key}
                      aria-label={`${APPS[p.app].name}: ${p.name}`}
                      onClick={(e) => { anchor.current = e.currentTarget; setOpen(null); setMatching(matching === p.key ? null : p.key); }}
                      className={chip(true)}
                    >
                      <Logo app={p.app} />
                      <span className="truncate">{p.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <Button variant="primary" className="mt-4 w-full" disabled={!start} isLoading={busy} onClick={() => void save(rows)}>Start</Button>
          </Box>
        )}

        {data && step === 'on' && (
          <Box>
            {data.rows.map((row, i) => {
              const places = row.places.map((k) => byKey.get(k)).filter((p): p is InStepPlace => !!p);
              if (!places.length) return null;
              return (
                <Person key={row.id} face={faceOf(row.places, byKey)} line={<RowLine row={row} apps={places.map((p) => APPS[p.app].name)} />}>
                  {places.map((p) => {
                    const isOpen = open?.row === i && open.key === p.key;
                    return (
                      <button
                        key={p.key}
                        type="button"
                        disabled={busy}
                        aria-haspopup="dialog"
                        aria-expanded={isOpen}
                        aria-label={`${APPS[p.app].name}: ${p.name}`}
                        onClick={(e) => { anchor.current = e.currentTarget; setOpen(isOpen ? null : { row: i, app: p.app, key: p.key }); }}
                        className={chip(!p.locked)}
                      >
                        <Logo app={p.app} dim={!!p.locked} />
                        <span className="truncate">{p.name}</span>
                        {p.locked && <LockClosedIcon className="h-3.5 w-3.5 shrink-0" />}
                      </button>
                    );
                  })}
                </Person>
              );
            })}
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

      {alone && <SamePicker key={alone.key} anchorRef={anchor} name={alone.name} options={options} onPick={match} onClose={() => setMatching(null)} />}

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
  return <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={onClick}>Back</Button>;
}

const chip = (on: boolean) => `inline-flex max-w-full items-center gap-[7px] rounded-full border py-1.5 pl-[7px] pr-[11px] text-[13px] transition-colors hover:border-primary disabled:opacity-60 ${on ? 'border-transparent bg-surface-hover text-default' : 'border-dashed border-default text-subtle'}`;

function Logo({ app, dim = false }: { app: InStepApp; dim?: boolean }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={APPS[app].logo} alt="" className={`h-[18px] w-[18px] shrink-0 rounded-[5px] object-contain ${dim ? 'opacity-40' : ''}`} />;
}

/** One person: their picture and name, and their profiles under it. */
function Person({ face, line, children }: { face: ReturnType<typeof faceOf>; line?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex gap-3.5 border-t border-default py-3.5 first:border-t-0 first:pt-1 last:pb-1">
      <Avatar name={face.name} src={face.avatar} email={face.email} useGravatar={face.useGravatar} colorIndex={face.colorIndex} size="md" />
      <div className="min-w-0 flex-1">
        <b className="block truncate text-[15.5px] text-default">{face.name}</b>
        {line}
        <div className="mt-2 flex flex-wrap gap-[7px]">{children}</div>
      </div>
    </div>
  );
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

/** What a row last did. `apps`: the app name of each of its profiles. */
function RowLine({ row, apps }: { row: InStepRow; apps: string[] }) {
  if (row.error) return <Link href={`/users/${row.id}`} className="mt-px block text-[13px] text-warning hover:underline">{row.error}</Link>;
  const last = row.last;
  if (!last) return <p className="mt-px text-[13px] text-muted">What’s watched from now on shows up on the others</p>;
  const app = (label: string) => label.split(' · ')[0];
  const episode = /S\d+ E\d+/.exec(last.what)?.[0];
  const missed = last.missed || [];
  const refused = last.refused || [];
  if (missed.length || refused.length) {
    // Here the app is enough unless another profile on the row or on this move is on the same one.
    const all = [last.from, ...last.to, ...missed, ...refused];
    const shared = (l: string) => apps.filter((a) => a === app(l)).length > 1 || all.some((o) => o !== l && app(o) === app(l));
    const names = (labels: string[]) => [...new Set(labels.map((l) => (shared(l) ? l.replace(' · ', ' ') : app(l))))].join(', ');
    return (
      <p className="mt-px text-[13px] text-warning">
        {[
          [last.title, episode].filter(Boolean).join(' '),
          missed.length > 0 && `couldn’t find it on ${names(missed)}`,
          refused.length > 0 && `couldn’t update ${names(refused)}`,
          (formatRelativeTime(last.at) || '').toLowerCase(),
        ].filter(Boolean).join(' · ')}
      </p>
    );
  }
  // "Nuvio · Kids": the app is enough, unless both ends are on the same one.
  const same = last.to.some((l) => app(l) === app(last.from));
  const name = (label: string) => (same ? label.replace(' · ', ' ') : app(label));
  return (
    <p className="mt-px text-[13px] text-muted">
      {[[last.title, episode].filter(Boolean).join(' '), `${name(last.from)} → ${[...new Set(last.to.map(name))].join(', ')}`, (formatRelativeTime(last.at) || '').toLowerCase()].join(' · ')}
    </p>
  );
}
