'use client';

// "Keep my apps in step" (server/utils/watchCopy/inStep.js): sign in to two
// apps or more, see who is who, press Start. The first page of an account
// that only wants that (lib/arrange usePurpose), and there for anyone else.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { doesFocusableExist, setFocus } from '@noriginmedia/norigin-spatial-navigation';
import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, LockClosedIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { Header } from '@/components/layout/Header';
import { CreateUserModal } from '@/components/modals/CreateUserModal';
import { Tv } from '@/components/tv/Tv';
import { TVLink } from '@/components/tv/TVLink';
import { Avatar, Button } from '@/components/ui';
import { LoadError } from '@/components/ui/LoadState';
import { toast } from '@/components/ui/Toast';
import { api, type InStepApp, type InStepPlace, type InStepRow, type InStepState } from '@/lib/api';
import { APPS, APP_ORDER } from '@/lib/appNames';
import { IN_STEP_PAGE } from '@/lib/arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { useLayoutMode } from '@/lib/layout-mode';
import { formatRelativeTime } from '@/lib/relativeTime';
import { useBackWhereFrom } from '@/lib/useBackWhereFrom';
import { PlacePicker } from './PlacePicker';
import { SamePicker } from './SamePicker';

type Step = 'apps' | 'who' | 'on';
type Open = { row: number; app: InStepApp; key: string | null };

// On a TV every button here is a stop for the remote. These are their names,
// so the remote can be put on one after the page changes under it.
const BACK = 'instep-back';
const START = 'instep-start';
/** A profile on somebody's row, in the view it is shown in. */
const chipStop = (step: Step, key: string) => `instep-${step}-${key}`;
/** A profile that isn't matched yet. */
const aloneStop = (key: string) => `instep-alone-${key}`;

export function InStepPage() {
  const isTV = useIsTV();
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
  const page = useRef<HTMLDivElement | null>(null);
  // TV: a press can take its own button away (another view, a profile moving
  // to another row). Where the remote goes once the page has settled: the
  // first of these stops that is there, else the view's first button.
  const land = useRef<string[] | null>(null);
  // TV: the page opens with the remote on its first button, unless a key came first.
  const started = useRef(false);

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

  useEffect(() => {
    if (!isTV) return;
    const key = () => { started.current = true; };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [isTV]);
  useEffect(() => {
    if (!isTV || !data || busy || open || matching) return;
    if (!started.current) { started.current = true; land.current ??= []; }
    const want = land.current;
    if (!want) return;
    land.current = null;
    // A moment later: a pop-up that closes hands the remote back to the button
    // it opened from first, and that button may be the one that went.
    setTimeout(() => {
      const first = page.current?.querySelector(`[data-tv-stop]:not([data-tv-key="${BACK}"])`)?.getAttribute('data-tv-key');
      const key = [...want, first].find((k): k is string => !!k && doesFocusableExist(k));
      if (key) setFocus(key);
    }, 50);
  });

  // TV: a pop-up that closes hands the browser's focus back to the button it
  // opened from. The ring already shows where the remote is, so that button
  // was outlined a second time, and stayed so after the remote had moved on.
  useEffect(() => {
    if (!isTV || open || matching) return;
    const a = document.activeElement;
    if (a instanceof HTMLElement && page.current?.contains(a)) a.blur();
  }, [isTV, open, matching]);

  /** `stay`: the stop that was pressed, when it is still there in the next view. */
  const go = (to: Step, stay?: string) => {
    setOpen(null);
    setMatching(null);
    if (to === 'who' && data) setDraft(data.proposal);
    setChosen(to);
    land.current = stay ? [stay] : [];
    window.scrollTo({ top: 0 });
  };

  // A locked profile waits for its PIN or password; one that is on already stays.
  const kept = new Set(data?.rows.flatMap((r) => r.places));
  const ready = (row: string[]) => row.filter((k) => kept.has(k) || !byKey.get(k)?.locked);

  /** `then`, `failed`: where the remote goes on a TV when it is saved, and when it isn't. */
  const save = async (rows: string[][], then: string[], failed: string[]) => {
    setBusy(true);
    try {
      const next = await api.saveInStep(rows.map(ready).filter((r) => r.length > 1));
      setData(next);
      setChosen(next.rows.length ? 'on' : 'apps');
      land.current = then;
      return true;
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not keep them in step');
      land.current = failed;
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
    // TV: on to the profile that was picked; with none, to who is left on the row.
    const others = rows[open.row].filter((k) => k !== open.key).map((k) => chipStop(step, k));
    const was = open.key ? [chipStop(step, open.key)] : [];
    setOpen(null);
    if (step === 'on') await save(next, [...(key ? [chipStop(step, key)] : []), ...others], was);
    else {
      setDraft(next);
      land.current = [...(key ? [chipStop(step, key)] : []), ...(open.key ? [aloneStop(open.key)] : []), ...others];
    }
  };

  // Who a profile on its own could be: everyone matched, and the other apps' unmatched ones.
  const alone = matching ? byKey.get(matching) : undefined;
  const options = alone ? rows.flatMap((keys, row) => {
    const first = byKey.get(keys[0]);
    if (!first || keys.includes(alone.key) || (keys.length < 2 && first.app === alone.app)) return [];
    return [{ row, name: faceOf(keys, byKey).name, app: first.app }];
  }).sort((a, b) => rows[b.row].length - rows[a.row].length) : [];
  const match = (row: number) => {
    if (matching) {
      setDraft(rows.map((r, i) => (i === row ? [...r, matching] : r.filter((k) => k !== matching))).filter((r) => r.length));
      land.current = [chipStop(step, matching)];
    }
    setMatching(null);
  };
  const takeOff = (row: number, key: string) => {
    setDraft(put(rows, row, key, null));
    land.current = [aloneStop(key)];
  };
  const signInTo = (app: InStepApp) => { setSignIn(app); setSignInOpen(true); };

  const inside = step === 'who' ? 'apps' : step === 'apps' && data?.rows.length ? 'on' : null;
  const hasBack = !!inside || !!leave;
  const back = () => { if (inside) go(inside, BACK); else leave?.(); };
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
      {!inBar && <Header title="Keep my apps in step" subtitle={line} leading={hasBack && <Back onClick={back} />} />}
      {/* TV: while a pop-up has the remote, the ring is on its row, not also on the profile behind it.
          At once, not eased: the pop-up lines up with the profile as it is drawn then. */}
      <div ref={page} className={isTV && (open || alone) ? 'relative mx-auto w-full max-w-[660px] px-4 pb-10 pt-6 sm:px-5 [&_[data-tv-stop]]:!scale-100 [&_[data-tv-stop]]:!shadow-none [&_[data-tv-stop]]:!transition-none' : 'relative mx-auto w-full max-w-[660px] px-4 pb-10 pt-6 sm:px-5'}>
        {inBar && hasBack && <div className="-ml-2 mb-2"><Back onClick={back} /></div>}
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
                // On a TV the stop is the box in the list, so the gap above the tile is the stop's.
                // As wide as the card, it keeps its size: grown, its ring ran over the card's edge.
                <Tv key={a} on={isTV} focusKey={`instep-app-${a}`} className="mt-2 first:mt-0 !scale-100" onEnter={() => signInTo(a)}>
                  <button
                    type="button"
                    onClick={() => signInTo(a)}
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
                </Tv>
              );
            })}
            <Tv on={isTV} focusKey="instep-next" className="mt-4 flex !scale-100" onEnter={() => { if (signedIn.length > 1) go('who'); }}>
              <Button variant="primary" className={isTV ? 'w-full' : 'mt-4 w-full'} disabled={signedIn.length < 2} onClick={() => go('who')}>Next</Button>
            </Tv>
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
                    <Chip
                      key={p.key}
                      place={p}
                      stop={chipStop('who', p.key)}
                      aria-label={p.locked ? `${APPS[p.app].name}: ${p.name}, needs its ${p.locked === 'pin' ? 'PIN' : 'password'}` : `Take ${p.name} on ${APPS[p.app].name} off`}
                      aria-haspopup={p.locked ? 'dialog' : undefined}
                      aria-expanded={p.locked ? isOpen : undefined}
                      onPress={(el) => {
                        setMatching(null);
                        if (!p.locked) { takeOff(i, p.key); return; }
                        anchor.current = el;
                        setOpen(isOpen ? null : { row: i, app: p.app, key: p.key });
                      }}
                    >
                      {p.locked ? <LockClosedIcon className="h-3.5 w-3.5 shrink-0" /> : <XMarkIcon className="h-3.5 w-3.5 shrink-0 text-subtle" />}
                    </Chip>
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
                    <Chip
                      key={p.key}
                      place={p}
                      stop={aloneStop(p.key)}
                      plain
                      aria-haspopup="dialog"
                      aria-expanded={matching === p.key}
                      aria-label={`${APPS[p.app].name}: ${p.name}`}
                      onPress={(el) => { anchor.current = el; setOpen(null); setMatching(matching === p.key ? null : p.key); }}
                    />
                  ))}
                </div>
              </div>
            )}
            <Tv on={isTV} focusKey={START} className="mt-4 flex !scale-100" onEnter={() => { if (start && !busy) void save(rows, [], [START]); }}>
              <Button variant="primary" className={isTV ? 'w-full' : 'mt-4 w-full'} disabled={!start} isLoading={busy} onClick={() => void save(rows, [], [START])}>Start</Button>
            </Tv>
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
                      <Chip
                        key={p.key}
                        place={p}
                        stop={chipStop('on', p.key)}
                        disabled={busy}
                        aria-haspopup="dialog"
                        aria-expanded={isOpen}
                        aria-label={`${APPS[p.app].name}: ${p.name}`}
                        onPress={(el) => { anchor.current = el; setOpen(isOpen ? null : { row: i, app: p.app, key: p.key }); }}
                      >
                        {p.locked && <LockClosedIcon className="h-3.5 w-3.5 shrink-0" />}
                      </Chip>
                    );
                  })}
                </Person>
              );
            })}
          </Box>
        )}

        {data && step === 'on' && (
          <div className="mt-3.5 flex flex-wrap justify-center gap-2">
            <Tv on={isTV} focusKey="instep-add" className="inline-flex" onEnter={() => go('apps')}>
              <button type="button" onClick={() => go('apps')} className={pill}>Add an app</button>
            </Tv>
            <TVLink href="/tasks/aiosync" focusWrapperClassName="inline-flex" className={pill}>Copy older history</TVLink>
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
            land.current = [chipStop(step, key), ...(open.key ? [chipStop(step, open.key)] : [])];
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
  // On a TV, Up and Down go a row at a time through what is in it (TVFocusable):
  // from Back, straight down missed the people and landed under them.
  const isTV = useIsTV();
  return <div data-tv-rows={isTV ? '' : undefined} className="rounded-[18px] border border-default bg-surface p-[18px]">{children}</div>;
}

function Back({ onClick }: { onClick: () => void }) {
  const isTV = useIsTV();
  return (
    <Tv on={isTV} focusKey={BACK} className="inline-flex" onEnter={onClick}>
      <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={onClick}>Back</Button>
    </Tv>
  );
}

const chip = (on: boolean) => `inline-flex max-w-full items-center gap-[7px] rounded-full border py-1.5 pl-[7px] pr-[11px] text-[13px] transition-colors hover:border-primary disabled:opacity-60 ${on ? 'border-transparent bg-surface-hover text-default' : 'border-dashed border-default text-subtle'}`;

function Logo({ app, dim = false }: { app: InStepApp; dim?: boolean }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={APPS[app].logo} alt="" className={`h-[18px] w-[18px] shrink-0 rounded-[5px] object-contain ${dim ? 'opacity-40' : ''}`} />;
}

/**
 * One profile: its app's logo, its name, and what the row adds after it.
 * `onPress`: a click, or OK on a TV remote, with the button it happened on.
 * `plain`: drawn as ready even while it is locked (one that isn't matched yet).
 */
function Chip({ place, stop, plain = false, onPress, children, ...rest }: {
  place: InStepPlace;
  /** Its name as a stop for the remote, on a TV. */
  stop: string;
  plain?: boolean;
  onPress: (el: HTMLButtonElement) => void;
  children?: React.ReactNode;
} & Pick<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'aria-haspopup' | 'aria-expanded' | 'disabled'>) {
  const isTV = useIsTV();
  const button = useRef<HTMLButtonElement | null>(null);
  const locked = !plain && !!place.locked;
  return (
    <Tv on={isTV} focusKey={stop} className="inline-flex min-w-0 max-w-full" onEnter={() => { if (button.current && !button.current.disabled) onPress(button.current); }}>
      <button ref={button} type="button" {...rest} onClick={(e) => onPress(e.currentTarget)} className={chip(!locked)}>
        <Logo app={place.app} dim={locked} />
        <span className="truncate">{place.name}</span>
        {children}
      </button>
    </Tv>
  );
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
  if (row.error) return <TVLink href={`/users/${row.id}`} focusWrapperClassName="flex w-fit max-w-full" className="mt-px block text-[13px] text-warning hover:underline">{row.error}</TVLink>;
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
