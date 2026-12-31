'use client';

// Themes → Layout: the small personal settings - how tight the pages are,
// where Now Playing shows who is watching, which page SlickSync opens on,
// where the Vault opens, and whether pages keep their filter. All
// saved to the account; each has a plain default.

import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { useCardBackground, useCwFirst, useEffectChoices, useHelperChoices, useTopbarWhere, useOutNow, useCwProgress, useCwTime, useCwWho, useDensity, useMotionChoice, useFoldArrows, useKeepFilters, usePeek, useWidePages, useSyncAllPreview, useNameFolds, useNowPlayingProgress, useNowPlayingWho, useStartPage, useVaultOpensOn } from '@/lib/arrange';
import { KIND_LABELS } from '@/lib/vaultKinds';
import { switchesBackOn, type TopbarWhere } from '@/lib/quickHelpers';
import { showResetWithUndo } from '@/components/ui/undoToast';
import { ADMIN_MENU } from '@/lib/adminMenu';
import { V2SetRow, V2Seg, V2Switch, V2_SELECT_CLASS } from '@/components/v2/SettingsV2';

const START_PAGES = [...ADMIN_MENU.map((i) => ({ href: i.href, label: i.label })), { href: '/tasks', label: 'Tasks' }, { href: '/in-step', label: 'Keep my apps in step' }];
// Where the Vault opens: See all (the default), the way it was left, or one kind's tab.
const VAULT_OPENS_ON = [{ id: 'all', label: 'See all' }, { id: 'last', label: 'Where I left it' }, ...Object.entries(KIND_LABELS).map(([id, label]) => ({ id, label }))];
const VAULT_OPENS_ON_LINE = 'See all shows every entry at once. Where I left it opens the Vault the way you left it';

// Pages and cards → Top bar tucks away when you scroll.
const TOPBAR_OPTIONS: { id: TopbarWhere; label: string }[] = [
  { id: 'both', label: 'Phones and computers' },
  { id: 'phones', label: 'Phones only' },
  { id: 'off', label: 'Off' },
];
const MOTION_OPTIONS = [
  { id: 'device' as const, label: 'Device' },
  { id: 'reduced' as const, label: 'Reduced' },
  { id: 'full' as const, label: 'Full' },
];
const MOTION_LINE = 'Device follows your phone or computer’s reduce-motion setting. Reduced stops sliding, zooming and shimmering.';

/** Themes → Layout → Motion, saved to the account. */
export function MotionRow({ v2 = false }: { v2?: boolean }) {
  const { motion, setMotion } = useMotionChoice();
  if (v2) {
    return (
      <V2SetRow
        title="Motion"
        line={MOTION_LINE}
        control={<V2Seg<'device' | 'reduced' | 'full'> label="Motion" value={motion} options={MOTION_OPTIONS} onChange={setMotion} />}
      />
    );
  }
  return (
    <div className="mt-5 rounded-xl p-4" style={{ border: '1px solid var(--color-surface-border)' }}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex-1 min-w-[12rem]">
          <p className="font-medium text-sm text-default">Motion</p>
          <p className="text-xs text-muted">{MOTION_LINE}</p>
        </div>
        <div className="menu-seg" role="radiogroup" aria-label="Motion">
          {MOTION_OPTIONS.map((o) => (
            <button key={o.id} type="button" role="radio" aria-checked={motion === o.id} className={motion === o.id ? 'on' : ''} onClick={() => setMotion(o.id)}>
              {o.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Themes → Layout → Effects: a switch for each small motion, and Reset. Saved to the account. */
export function EffectsCard({ v2 = false }: { v2?: boolean }) {
  const { choices, setEffect, reset, restore, saved, changed } = useEffectChoices();
  const { motion } = useMotionChoice();
  const still = motion === 'reduced';
  const head = (
    <div className="flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className={v2 ? 'font-semibold text-[14.5px] text-default' : 'font-medium text-sm text-default'}>Effects</p>
        <p className={v2 ? 'text-muted text-[12.5px] mt-0.5' : 'text-xs text-muted'}>
          {still ? 'Motion is set to Reduced, so every effect is off.' : 'Small motions when you press, remove, clear or switch something. They stay off on a TV, except Long names slide.'}
        </p>
      </div>
      <button
        type="button"
        className="v2-btn"
        // Helpers → Undo after Reset: the message says what went back, and Undo sets the switches as they were.
        onClick={() => {
          const was = saved;
          reset();
          showResetWithUndo('Effects reset', switchesBackOn(changed), () => restore(was));
        }}
        disabled={changed === 0}
      >Reset</button>
    </div>
  );
  return (
    <div data-setting="Effects" className={v2 ? 'py-3' : 'mt-5 rounded-xl p-4'} style={v2 ? undefined : { border: '1px solid var(--color-surface-border)' }}>
      {head}
      <div className={`mt-2 ${still ? 'opacity-50 pointer-events-none' : ''}`}>
        {choices.map((e) => (
          <div key={e.id} data-fx-row="" className="flex items-center gap-3.5 py-2.5 border-t" style={{ borderColor: 'var(--color-surface-border)' }}>
            <div className="flex-1 min-w-0">
              <p className={v2 ? 'font-semibold text-[14px] text-default' : 'font-medium text-sm text-default'}>{e.title}</p>
              <p className={v2 ? 'text-muted text-[12.5px] mt-0.5' : 'text-xs text-muted'}>{e.line}</p>
            </div>
            {v2
              ? <V2Switch on={e.value} onChange={(on) => setEffect(e.id, on)} label={e.title} />
              : <ToggleSwitch checked={e.value} onChange={() => setEffect(e.id, !e.value)} />}
          </div>
        ))}
      </div>
    </div>
  );
}

/** `part`: only the rows of one group (Themes → Layout folds them into groups); all of them without it. */
export function PersonalTouches({ v2 = false, part }: { v2?: boolean; part?: 'np' | 'cw' | 'pages' } = {}) {
  const show = (group: 'np' | 'cw' | 'pages') => !part || part === group;
  const { density, setDensity } = useDensity();
  const { startPage, setStartPage } = useStartPage();
  const { opensOn: vaultOpensOn, setOpensOn: setVaultOpensOn } = useVaultOpensOn();
  const { keep, setKeep } = useKeepFilters();
  const { on: peek, setOn: setPeek } = usePeek();
  const { on: widePages, setOn: setWidePages } = useWidePages();
  const { on: syncPreview, setOn: setSyncPreview } = useSyncAllPreview();
  const { where, setWhere } = useNowPlayingWho();
  const { where: cwWhere, setWhere: setCwWhere } = useCwTime();
  const { where: cwWho, setWhere: setCwWho } = useCwWho();
  const { where: cwProgress, setWhere: setCwProgress } = useCwProgress();
  const { first: cwFirst, setFirst: setCwFirst } = useCwFirst();
  const { place: outNow, setPlace: setOutNow } = useOutNow();
  const { bg: cardBg, setBg: setCardBg } = useCardBackground();
  const { where: npProgress, setWhere: setNpProgress } = useNowPlayingProgress();
  const { shown: arrows, setShown: setArrows } = useFoldArrows();
  const { on: nameTap, setOn: setNameTap } = useNameFolds();
  // The small helpers (clear button, tap a setting, paste button, tab name): four more switches after Peek.
  const { choices: helpers, setHelper } = useHelperChoices();
  // Top bar tucks away when you scroll: a three-way choice rather than a switch.
  const { where: barWhere, setWhere: setBarWhere } = useTopbarWhere();
  // The v2 Settings draws these as rows.
  if (v2) {
    return (
      <>
        {show('pages') && (
          <V2SetRow
            title="Density"
            line="Compact fits more cards and rows on screen"
            control={<V2Seg<'comfortable' | 'compact'> label="Density" value={density as 'comfortable' | 'compact'} options={[{ id: 'comfortable' as const, label: 'Comfortable' }, { id: 'compact' as const, label: 'Compact' }]} onChange={setDensity} />}
          />
        )}
        {show('np') && (
          <V2SetRow
            title="Now Playing"
            line="Who’s watching: under the picture, or on it"
            control={<V2Seg<'under' | 'on'> label="Now Playing" value={where} options={[{ id: 'under' as const, label: 'Under' }, { id: 'on' as const, label: 'On the picture' }]} onChange={setWhere} />}
          />
        )}
        {show('np') && (
          <V2SetRow
            title="Now Playing progress"
            line="How far in and when it ends: on the picture, or under it"
            control={<V2Seg<'on' | 'under'> label="Now Playing progress" value={npProgress} options={[{ id: 'on' as const, label: 'On the picture' }, { id: 'under' as const, label: 'Under' }]} onChange={setNpProgress} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Continue Watching"
            line="Who’s watching: under the card, or on its picture"
            control={<V2Seg<'under' | 'on'> label="Continue Watching" value={cwWho} options={[{ id: 'under' as const, label: 'Under' }, { id: 'on' as const, label: 'On the picture' }]} onChange={setCwWho} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Continue Watching progress"
            line="How far in and where they stopped: on the picture, or under it"
            control={<V2Seg<'on' | 'under'> label="Continue Watching progress" value={cwProgress} options={[{ id: 'on' as const, label: 'On the picture' }, { id: 'under' as const, label: 'Under' }]} onChange={setCwProgress} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Continue Watching time left"
            line="Time left: on the picture, or under it with the episode name"
            control={<V2Seg<'on' | 'under'> label="Continue Watching time left" value={cwWhere} options={[{ id: 'on' as const, label: 'On the picture' }, { id: 'under' as const, label: 'Under' }]} onChange={setCwWhere} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Continue Watching first card"
            line="The latest title: one wide banner, or the same size as the rest"
            control={<V2Seg<'wide' | 'same'> label="Continue Watching first card" value={cwFirst} options={[{ id: 'wide' as const, label: 'Wide' }, { id: 'same' as const, label: 'Same size' }]} onChange={setCwFirst} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Out now"
            line="An episode that is out: a tag in the card’s corner, or a label above the poster"
            control={<V2Seg<'corner' | 'above'> label="Out now" value={outNow} options={[{ id: 'corner' as const, label: 'Corner' }, { id: 'above' as const, label: 'Above the poster' }]} onChange={setOutNow} />}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Fold arrows"
            line="The arrow beside each section’s name. Hidden by default; they always show while arranging"
            control={<V2Seg<'show' | 'hide'> label="Fold arrows" value={arrows} options={[{ id: 'show' as const, label: 'Show' }, { id: 'hide' as const, label: 'Hide' }]} onChange={setArrows} />}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Tap a name to fold"
            line="Tapping a section’s name, its count or “folded” folds and unfolds it"
            control={<V2Seg<'on' | 'off'> label="Tap a name to fold" value={nameTap ? 'on' : 'off'} options={[{ id: 'on' as const, label: 'On' }, { id: 'off' as const, label: 'Off' }]} onChange={(v) => setNameTap(v === 'on')} />}
          />
        )}
        {show('cw') && (
          <V2SetRow
            title="Card backgrounds"
            line="Continue Watching and Coming up: the show’s picture behind the words, or a plain background that’s easier to read"
            control={<V2Seg<'picture' | 'plain'> label="Card backgrounds" value={cardBg} options={[{ id: 'picture' as const, label: 'Picture' }, { id: 'plain' as const, label: 'Plain' }]} onChange={setCardBg} />}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Start page"
            line="Where SlickSync opens when you come back"
            control={(
              <select value={startPage} onChange={(e) => setStartPage(e.target.value)} className={V2_SELECT_CLASS} aria-label="Start page">
                {START_PAGES.map((p) => <option key={p.href} value={p.href}>{p.label}</option>)}
              </select>
            )}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Vault opens on"
            line={VAULT_OPENS_ON_LINE}
            control={(
              <select value={vaultOpensOn} onChange={(e) => setVaultOpensOn(e.target.value)} className={V2_SELECT_CLASS} aria-label="Vault opens on">
                {VAULT_OPENS_ON.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            )}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Keep each page’s filter"
            line="Users, Groups, Addons and Activity open on the filter and order you last picked. Reset beside the filters puts a page back"
            control={<V2Switch on={keep} onChange={setKeep} label="Keep each page’s filter" />}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Preview before Sync All"
            line="Sync All on Users and Groups first shows what it will change for each person. Off, it starts at once"
            control={<V2Switch on={syncPreview} onChange={setSyncPreview} label="Preview before Sync All" />}
          />
        )}
        {show('pages') && (
          <V2SetRow
            title="Peek at a person"
            line="On a computer, resting the mouse on someone’s card on Users opens a small card with what they’re watching"
            control={<V2Switch on={peek} onChange={setPeek} label="Peek at a person" />}
          />
        )}
        {show('pages') && helpers.map((h) => (
          <V2SetRow
            key={h.id}
            title={h.title}
            line={h.line}
            control={h.id === 'topbar'
              ? <V2Seg<TopbarWhere> label={h.title} value={barWhere} options={TOPBAR_OPTIONS} onChange={setBarWhere} />
              : <V2Switch on={h.value} onChange={(on) => setHelper(h.id, on)} label={h.title} />}
          />
        ))}
      </>
    );
  }
  return (
    <div className="mt-5 rounded-xl p-4 space-y-4" style={{ border: '1px solid var(--color-surface-border)' }}>
      {show('pages') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Density</p>
            <p className="text-xs text-muted">Compact fits more cards and rows on screen</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Density">
            {(['comfortable', 'compact'] as const).map((d) => (
              <button key={d} type="button" role="radio" aria-checked={density === d} className={density === d ? 'on' : ''} onClick={() => setDensity(d)}>
                {d === 'comfortable' ? 'Comfortable' : 'Compact'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('np') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Now Playing</p>
            <p className="text-xs text-muted">Who’s watching: under the picture, or on it</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Now Playing">
            {(['under', 'on'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={where === w} className={where === w ? 'on' : ''} onClick={() => setWhere(w)}>
                {w === 'under' ? 'Under' : 'On the picture'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Card backgrounds</p>
            <p className="text-xs text-muted">Continue Watching and Coming up: the show’s picture behind the words, or a plain background that’s easier to read</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Card backgrounds">
            {(['picture', 'plain'] as const).map((b) => (
              <button key={b} type="button" role="radio" aria-checked={cardBg === b} className={cardBg === b ? 'on' : ''} onClick={() => setCardBg(b)}>
                {b === 'picture' ? 'Picture' : 'Plain'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('np') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Now Playing progress</p>
            <p className="text-xs text-muted">How far in and when it ends: on the picture, or under it</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Now Playing progress">
            {(['on', 'under'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={npProgress === w} className={npProgress === w ? 'on' : ''} onClick={() => setNpProgress(w)}>
                {w === 'under' ? 'Under' : 'On the picture'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Continue Watching</p>
            <p className="text-xs text-muted">Who’s watching: under the card, or on its picture</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Continue Watching">
            {(['under', 'on'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={cwWho === w} className={cwWho === w ? 'on' : ''} onClick={() => setCwWho(w)}>
                {w === 'under' ? 'Under' : 'On the picture'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Continue Watching progress</p>
            <p className="text-xs text-muted">How far in and where they stopped: on the picture, or under it</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Continue Watching progress">
            {(['on', 'under'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={cwProgress === w} className={cwProgress === w ? 'on' : ''} onClick={() => setCwProgress(w)}>
                {w === 'on' ? 'On the picture' : 'Under'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Continue Watching time left</p>
            <p className="text-xs text-muted">Time left: on the picture, or under it with the episode name</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Continue Watching time left">
            {(['on', 'under'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={cwWhere === w} className={cwWhere === w ? 'on' : ''} onClick={() => setCwWhere(w)}>
                {w === 'on' ? 'On the picture' : 'Under'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Continue Watching first card</p>
            <p className="text-xs text-muted">The latest title: one wide banner, or the same size as the rest</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Continue Watching first card">
            {(['wide', 'same'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={cwFirst === w} className={cwFirst === w ? 'on' : ''} onClick={() => setCwFirst(w)}>
                {w === 'wide' ? 'Wide' : 'Same size'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('cw') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Out now</p>
            <p className="text-xs text-muted">An episode that is out: a tag in the card’s corner, or a label above the poster</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Out now">
            {(['corner', 'above'] as const).map((w) => (
              <button key={w} type="button" role="radio" aria-checked={outNow === w} className={outNow === w ? 'on' : ''} onClick={() => setOutNow(w)}>
                {w === 'corner' ? 'Corner' : 'Above the poster'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('pages') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Fold arrows</p>
            <p className="text-xs text-muted">The arrow beside each section’s name. Hidden by default; they always show while arranging</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Fold arrows">
            {(['show', 'hide'] as const).map((v) => (
              <button key={v} type="button" role="radio" aria-checked={arrows === v} className={arrows === v ? 'on' : ''} onClick={() => setArrows(v)}>
                {v === 'show' ? 'Show' : 'Hide'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('pages') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Tap a name to fold</p>
            <p className="text-xs text-muted">Tapping a section’s name, its count or “folded” folds and unfolds it</p>
          </div>
          <div className="menu-seg" role="radiogroup" aria-label="Tap a name to fold">
            {([true, false] as const).map((v) => (
              <button key={String(v)} type="button" role="radio" aria-checked={nameTap === v} className={nameTap === v ? 'on' : ''} onClick={() => setNameTap(v)}>
                {v ? 'On' : 'Off'}
              </button>
            ))}
          </div>
        </div>
      )}
      {show('pages') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Start page</p>
            <p className="text-xs text-muted">Where SlickSync opens when you come back</p>
          </div>
          <select
            value={startPage}
            onChange={(e) => setStartPage(e.target.value)}
            className="input-base px-3 py-2 text-sm rounded-lg"
            style={{ width: '11rem', background: 'var(--color-surface-hover)', color: 'var(--color-text)', border: '1px solid var(--color-surface-border)' }}
            aria-label="Start page"
          >
            {START_PAGES.map((p) => <option key={p.href} value={p.href}>{p.label}</option>)}
          </select>
        </div>
      )}
      {show('pages') && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-setting="Vault opens on">
          <div className="flex-1 min-w-[12rem]">
            <p className="font-medium text-sm text-default">Vault opens on</p>
            <p className="text-xs text-muted">{VAULT_OPENS_ON_LINE}</p>
          </div>
          <select
            value={vaultOpensOn}
            onChange={(e) => setVaultOpensOn(e.target.value)}
            className="input-base px-3 py-2 text-sm rounded-lg"
            style={{ width: '11rem', background: 'var(--color-surface-hover)', color: 'var(--color-text)', border: '1px solid var(--color-surface-border)' }}
            aria-label="Vault opens on"
          >
            {VAULT_OPENS_ON.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </div>
      )}
      {show('pages') && (
        <div className="flex items-center gap-4" data-fx-row="">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm text-default">Keep each page&apos;s filter</p>
            <p className="text-xs text-muted">Users, Groups, Addons and Activity open on the filter and order you last picked. Reset beside the filters puts a page back</p>
          </div>
          <ToggleSwitch checked={keep} onChange={() => setKeep(!keep)} />
        </div>
      )}
      {show('pages') && (
        <div className="flex items-center gap-4" data-setting="Preview before Sync All">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm text-default">Preview before Sync All</p>
            <p className="text-xs text-muted">Sync All on Users and Groups first shows what it will change for each person. Off, it starts at once</p>
          </div>
          <ToggleSwitch checked={syncPreview} onChange={() => setSyncPreview(!syncPreview)} />
        </div>
      )}
      {show('pages') && (
        <div className="flex items-center gap-4" data-setting="Peek at a person">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm text-default">Peek at a person</p>
            <p className="text-xs text-muted">On a computer, resting the mouse on someone&apos;s card on Users opens a small card with what they&apos;re watching</p>
          </div>
          <ToggleSwitch checked={peek} onChange={() => setPeek(!peek)} />
        </div>
      )}
      {show('pages') && (
        <div className="flex items-center gap-4" data-setting="Wide pages">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm text-default">Wide pages</p>
            <p className="text-xs text-muted">A person, a group, an addon and other one-column pages stretch across the whole screen. Off, they stay a comfortable width in the middle</p>
          </div>
          <ToggleSwitch checked={widePages} onChange={() => setWidePages(!widePages)} />
        </div>
      )}
      {show('pages') && helpers.map((h) => (
        <div key={h.id} className={h.id === 'topbar' ? 'flex flex-wrap items-center gap-x-4 gap-y-2' : 'flex items-center gap-4'} data-setting={h.title}>
          <div className={h.id === 'topbar' ? 'flex-1 min-w-[12rem]' : 'flex-1 min-w-0'}>
            <p className="font-medium text-sm text-default">{h.title}</p>
            <p className="text-xs text-muted">{h.line}</p>
          </div>
          {h.id === 'topbar' ? (
            <div className="menu-seg" role="radiogroup" aria-label={h.title}>
              {TOPBAR_OPTIONS.map((o) => (
                <button key={o.id} type="button" role="radio" aria-checked={barWhere === o.id} className={barWhere === o.id ? 'on' : ''} onClick={() => setBarWhere(o.id)}>
                  {o.label}
                </button>
              ))}
            </div>
          ) : (
            <ToggleSwitch checked={h.value} onChange={() => setHelper(h.id, !h.value)} />
          )}
        </div>
      ))}
    </div>
  );
}
