'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { StarIcon, ClockIcon, FilmIcon, PlayIcon, XMarkIcon, BookmarkIcon as BookmarkSolidIcon, ShieldCheckIcon } from '@heroicons/react/24/solid';
import { BookmarkIcon as BookmarkOutlineIcon, ChevronLeftIcon, ChevronDownIcon, HandThumbUpIcon, HandThumbDownIcon, CheckCircleIcon, CheckIcon as CheckIconMini, BellIcon } from '@heroicons/react/24/outline';
import { Modal } from './Modal';
import { Badge } from './Badge';
import { AddToListButton, CatalogPickerMenu } from './AddToListButton';
import { buildAioStreamsAppUrl } from '@/lib/aiostreamsLink';
import { OpenWithButton } from './OpenWithButton';
import { AppOpenNote } from './AppOpenNote';
import { useAppOpenCheck } from '@/lib/useAppOpenCheck';
import { CastMenu, type CastMenuTarget } from './CastMenu';
import { metacriticColor as metacriticTextColor } from './RatingBadges';
import { api, MediaDetails, DiscoverItem, SeriesSeason, type ContinueWatchingItem, type EpisodeResume } from '@/lib/api';
import { EpisodeTiles } from '@/components/ui/EpisodeTiles';
import { toast } from './Toast';
import { buildStremioAppUrl, buildNuvioAppUrl } from '@/lib/appLinks';
import { usePersonalFeatures } from '@/lib/hooks/usePersonalFeatures';
import { posterUrl } from '@/lib/posterUrl';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { useDragScroll } from '@/lib/hooks/useDragScroll';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { useFocusable, FocusContext, setFocus } from '@noriginmedia/norigin-spatial-navigation';
import { ScrollRow } from '@/components/ui/ScrollRow';
import { usePageDesign } from '@/lib/arrange';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { copyToClipboard } from '@/lib/clipboard';
import { TitleActions, TitleFoldHeader, TitleWatching, TITLE_FOLD_RULE, TITLE_MENU_ICONS, type TitleApp, type TitleViewer } from '@/components/v2/TitleV2';
import type { V2MenuItem } from '@/components/v2/V2Detail';

interface MediaDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  itemId: string;
  itemType: 'movie' | 'series';
  videoId?: string | null;
  fallbackTitle: string;
  fallbackPoster?: string | null;
  // Rating/year OVERRIDES — not just fallbacks for when details is missing
  // them. Cinemeta runs two separate backends that can genuinely disagree
  // on the same title (confirmed real example: Americana showed 2023/★5.9
  // in the Discover grid, sourced from v3-cinemeta.strem.io's catalog, but
  // 2025/★6.0 in this modal, sourced from cinemeta-live.strem.io's per-item
  // lookup — same IMDb id, two different answers). Rather than silently
  // overwrite the number a user just saw in the grid with the OTHER
  // backend's answer for the same field, callers that already know the
  // grid's numbers (Discover, Recommendations, Watchlist) pass them here
  // and they win over `details`. Cast/genres/runtime/trailer still only
  // exist on the detail lookup, so those are unaffected either way.
  fallbackRating?: string | null;
  fallbackReleaseInfo?: string | null;
  // Same "grid already knows, don't wait on / overwrite it" reasoning as
  // fallbackRating above, but for OMDb's Rotten Tomatoes/Metacritic scores.
  // The modal's own detail lookup (Cinemeta) never returns these at all, so
  // without a caller-supplied value the row falls back to the bare IMDb
  // number even when the caller already fetched a fuller RatingBadges-style
  // batch (Discover's useRatingsBatch) for the same item.
  fallbackRottenTomatoes?: string | null;
  fallbackMetacritic?: string | null;
  // Fires after the modal's own watchlist toggle succeeds (or fails and
  // reverts), so a caller with its own watchlist list/grid — Discover, in
  // practice — can stay in sync. Without this the modal's add/remove was a
  // dead end: it really did persist to the account's watchlist, but nothing
  // told the page that opened the modal, so its poster-card badges and its
  // Watchlist tab (both reading from the page's own already-fetched list,
  // not a fresh request) kept showing the old state until a full reload.
  onWatchlistChange?: (itemId: string, inWatchlist: boolean) => void;
}

// The account's AIOStreams servers, read once per page load (see
// lib/aiostreamsLink.ts). An empty list hides Open in AIOStreams.
let aioServersPromise: Promise<{ address: string; people: string[] }[]> | null = null;
function loadAioServers() {
  if (!aioServersPromise) aioServersPromise = api.getAioStreamsServers().then((r) => r.servers || []).catch(() => []);
  return aioServersPromise;
}

// Bookmark and Watched as small soft pills - under the title on a computer,
// after the ratings on a phone (with + Catalog beside them).
function SmallPill({ on, tint, onClick, busy, icon, label, title }: {
  on: boolean; tint: string; onClick: () => void; busy?: boolean; icon: React.ReactNode; label: string; title: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={title}
      aria-pressed={on}
      className={`inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 rounded-full text-xs sm:text-[13px] font-medium whitespace-nowrap border transition-colors ${on ? 'pill-tint-on' : 'pill-tint-off'} ${busy ? 'opacity-60 cursor-wait' : ''}`}
      style={{ '--tint': tint } as React.CSSProperties}
    >
      {icon}
      {label}
    </button>
  );
}

export function MediaDetailModal({
  isOpen,
  onClose,
  itemId,
  itemType,
  videoId,
  fallbackTitle,
  fallbackPoster,
  fallbackRating,
  fallbackReleaseInfo,
  fallbackRottenTomatoes,
  fallbackMetacritic,
  onWatchlistChange,
}: MediaDetailModalProps) {
  const [details, setDetails] = useState<MediaDetails | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [hasFetched, setHasFetched] = useState(false);
  const [isTrailerPlaying, setIsTrailerPlaying] = useState(false);
  // Set exactly once per play session (auto-trigger or manual click) and
  // never recomputed afterward - critically, NOT derived reactively from
  // mute state. Confirmed real bug: unmuting via fullscreen used to update a
  // `trailerMuted` state that the iframe's `src` read from, so React changed
  // the iframe's src attribute, the browser reloaded the iframe's document
  // to apply it, and that reload forcibly killed fullscreen and restarted
  // the video right back at the embedded (non-fullscreen) view. All
  // muting/unmuting after the iframe exists must go through the YouTube
  // Player API (trailerPlayerRef below) instead, never by changing src.
  const [trailerSrc, setTrailerSrc] = useState<string | null>(null);
  // Real YouTube IFrame Player API controller, attached to the trailer
  // iframe once it's playing - needed to call unMute() on fullscreen (see
  // the effect near trailerId below for why a raw <iframe src> alone can't
  // do this).
  const trailerIframeRef = useRef<HTMLIFrameElement>(null);
  const trailerPlayerRef = useRef<any>(null);

  const buildTrailerSrc = useCallback((id: string, muted: boolean) => {
    const origin = typeof window !== 'undefined' ? encodeURIComponent(window.location.origin) : '';
    return `https://www.youtube.com/embed/${id}?autoplay=1${muted ? '&mute=1' : ''}&enablejsapi=1&origin=${origin}`;
  }, []);

  // "More Like This" drill-down - clicking a related poster swaps the
  // modal's effective item in place instead of closing and asking whatever
  // opened this modal (5 different callers: Dashboard, Discover, Activity,
  // Settings, UpcomingEpisodesPanel) to manage a second item. Self-contained
  // here so none of them need changes. null = showing the item the caller
  // actually opened; set = drilled into a related title. Reset whenever the
  // EXTERNAL itemId changes (see the effect below) so reopening the modal
  // for a different poster doesn't carry over a stale drill-down.
  const [overrideItem, setOverrideItem] = useState<{
    id: string;
    type: 'movie' | 'series';
    name: string;
    poster: string | null;
    imdbRating?: string | null;
    releaseInfo?: string | null;
  } | null>(null);
  // Cast/crew deep-dive: when a cast member with a TMDb id is clicked, load
  // their filmography into this panel (optional feature - see discover.js's
  // /person route). `unavailable` carries WHY it is empty: 'nokey' is the
  // feature being off, 'failed' is the request not going through. They read
  // identically to the user otherwise, and conflating them once had someone
  // checking a TMDb key that was set and fine.
  const [personView, setPersonView] = useState<null | {
    id: number | string;
    name: string;
    loading: boolean;
    credits: Array<{ tmdbId: number; mediaType: 'movie' | 'tv'; title: string; year: string | null; poster: string | null; role: string | null }>;
    unavailable?: 'nokey' | 'failed';
  }>(null);

  // Follows for people, keyed by TMDb id. Loaded alongside the show follow
  // so the cast panel can show its own state without a second round trip.
  const [personFollows, setPersonFollows] = useState<Record<string, { id: string; muted: boolean }>>({});
  const [personFollowBusy, setPersonFollowBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!isOpen) return;
    api.getFollows()
      .then((r) => {
        const map: Record<string, { id: string; muted: boolean }> = {};
        for (const f of (Array.isArray(r) ? r : [])) {
          if (f.kind === 'person') map[String(f.subjectId)] = { id: f.id, muted: f.muted };
        }
        setPersonFollows(map);
      })
      .catch(() => { /* following is additive - a failure just hides the state */ });
  }, [isOpen]);

  const togglePersonFollow = useCallback(async (tmdbId: string, name: string) => {
    if (personFollowBusy) return;
    setPersonFollowBusy(tmdbId);
    try {
      const existing = personFollows[tmdbId];
      if (!existing) {
        const row = await api.followSubject('person', tmdbId, name);
        setPersonFollows((prev) => ({ ...prev, [tmdbId]: { id: row.id, muted: row.muted } }));
        toast.success(`Following ${name}`, { line: 'You’ll hear when they have something new out.' });
      } else if (existing.muted) {
        await api.muteFollow(existing.id, false);
        setPersonFollows((prev) => ({ ...prev, [tmdbId]: { ...existing, muted: false } }));
        toast.success(`Alerts for ${name} turned back on`);
      } else {
        // Mute rather than unfollow, same as shows: the row survives, so
        // turning it back on doesn't replay news already announced.
        await api.muteFollow(existing.id, true);
        setPersonFollows((prev) => ({ ...prev, [tmdbId]: { ...existing, muted: true } }));
        toast.success(`Muted ${name}`, { line: 'Still followed, just quiet.' });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not update following');
    } finally {
      setPersonFollowBusy(null);
    }
  }, [personFollows, personFollowBusy]);

  // Their page in Discover: who they are, and everything they've been in.
  // Already on Discover, the page is told who instead of reloading.
  const router = useRouter();
  const seeEverything = useCallback((id: number | string, name: string) => {
    onClose();
    if (window.location.pathname.startsWith('/discover')) {
      window.dispatchEvent(new CustomEvent('slicksync:discover-person', { detail: { id: Number(id) || null, name } }));
    } else {
      router.push(`/discover?person=${encodeURIComponent(String(id))}&name=${encodeURIComponent(name)}`);
    }
  }, [onClose, router]);

  const openPerson = useCallback(async (member: { name: string; tmdbId?: number | string | null }, keepOpen = false) => {
    if (member.tmdbId == null || member.tmdbId === '') return;
    // Clicking the same cast member again closes the filmography row
    // instead of re-fetching the same data - reads as a toggle, same as
    // any other disclosure in this modal. "Show their titles here" from the
    // cast menu only ever opens it.
    if (personView && personView.id === member.tmdbId) {
      if (!keepOpen) setPersonView(null);
      return;
    }
    setPersonView({ id: member.tmdbId, name: member.name, loading: true, credits: [] });
    const res = await api.getPersonCredits(member.tmdbId);
    if (!res.ok) {
      setPersonView({ id: member.tmdbId, name: member.name, loading: false, credits: [], unavailable: res.reason });
      return;
    }
    setPersonView({ id: member.tmdbId, name: res.person?.name || member.name, loading: false, credits: res.credits });
  }, [personView]);

  // Mouse grab-drag for the person-filmography row (touch/trackpad scroll it
  // natively already; this adds the desktop drag affordance it was missing).
  const creditsDrag = useDragScroll();

  const openCredit = useCallback(async (credit: { tmdbId: number; mediaType: 'movie' | 'tv'; title: string; poster: string | null }) => {
    // Suppress the click that ends a drag-scroll (otherwise dragging the row
    // and releasing over a poster would also navigate).
    if (creditsDrag.isDragging()) return;
    const res = await api.resolveImdbId(credit.tmdbId, credit.mediaType);
    if (res?.imdbId) {
      setOverrideItem({ id: res.imdbId, type: res.type, name: credit.title, poster: credit.poster });
    }
  }, [creditsDrag]);

  useEffect(() => {
    if (!isOpen) return;
    setOverrideItem(null);
    setPersonView(null);
  }, [isOpen, itemId, itemType, videoId]);
  const effectiveId = overrideItem?.id ?? itemId;
  const effectiveType = overrideItem?.type ?? itemType;
  const effectiveVideoId = overrideItem ? null : videoId;
  const effectiveFallbackTitle = overrideItem?.name ?? fallbackTitle;
  const effectiveFallbackPoster = overrideItem?.poster ?? fallbackPoster;
  const effectiveFallbackRating = overrideItem ? (overrideItem.imdbRating ?? null) : fallbackRating;
  const effectiveFallbackReleaseInfo = overrideItem ? (overrideItem.releaseInfo ?? null) : fallbackReleaseInfo;
  // Drill-down (cast credit) items never carry a Rotten Tomatoes/Metacritic
  // fallback of their own - details.rottenTomatoes/metacritic (if OMDb ever
  // starts returning them there) is all a drilled-into item can show.
  const effectiveFallbackRottenTomatoes = overrideItem ? null : fallbackRottenTomatoes;
  const effectiveFallbackMetacritic = overrideItem ? null : fallbackMetacritic;

  // The cast filmography belongs to the title it was opened from, so it has
  // to go the moment the modal moves to a different one - by ANY route.
  // Clearing it inside the cast-credit handler alone was not enough: the
  // other drill-downs (More Like This, a collection part, and Back) left the
  // previous title's actor row sitting under a new title's cast, which reads
  // as the popup having lost track of what it is showing. Keyed on
  // effectiveId, so every navigation path is covered by construction - the
  // same reset the seasons, More Like This and collection panels already do.
  useEffect(() => {
    setPersonView(null);
  }, [effectiveId]);

  const { enableWatchlist, rpdbEnabled, enableAutoplayTrailer, autoplayTrailerStartMuted, enableReactions, enableWatchProviders, enableWatchedIndicators, enableWatchTogether } = usePersonalFeatures();
  const isTV = useIsTV();
  // v2 (Themes → Page design): who is on it, one main Open/Resume button,
  // the folds. TV keeps Classic.
  const { design } = usePageDesign();
  const v2 = design === 'v2' && !isTV;
  const isNarrow = useIsMobile(640);
  // Everyone here with this title in Continue Watching - the "Watching" line
  // and the app the main button opens.
  const [householdOn, setHouseholdOn] = useState<ContinueWatchingItem[]>([]);
  useEffect(() => {
    if (!v2 || !isOpen) return;
    let cancelled = false;
    api.getContinueWatching()
      .then((r) => { if (!cancelled) setHouseholdOn(Array.isArray(r) ? r : []); })
      .catch(() => { /* the line is additive - without it the window is just Open */ });
    return () => { cancelled = true; };
  }, [v2, isOpen]);
  // The app picked with the arrow: this visit, and remembered on this device.
  const [sessionApp, setSessionApp] = useState<TitleApp | null>(null);
  const [rememberedTitleApp, setRememberedTitleApp] = useState<TitleApp | null>(null);
  useEffect(() => {
    try {
      const v = localStorage.getItem('slicksync-title-app');
      if (v === 'stremio' || v === 'nuvio') setRememberedTitleApp(v);
    } catch { /* storage blocked: Stremio is the default */ }
  }, []);
  const [castOpen, setCastOpen] = useState(true);
  const [catalogOpen, setCatalogOpen] = useState(false);

  // usePersonalFeatures resolves asynchronously (starts from a default of
  // true, then updates once the real Settings value loads) - the
  // item-fetch effect below isn't keyed on these values (that would
  // needlessly re-fetch/reset an already-playing trailer whenever a
  // background settings refresh resolves), so it reads these refs instead
  // of closing over the hook values directly. Otherwise, if getMediaDetails
  // resolves before usePersonalFeatures does, the autoplay decision would
  // fire using the stale default and never get re-checked - a real,
  // confirmed case of the autoplay setting appearing to be ignored.
  const enableAutoplayTrailerRef = useRef(enableAutoplayTrailer);
  const autoplayTrailerStartMutedRef = useRef(autoplayTrailerStartMuted);
  useEffect(() => { enableAutoplayTrailerRef.current = enableAutoplayTrailer; }, [enableAutoplayTrailer]);
  useEffect(() => { autoplayTrailerStartMutedRef.current = autoplayTrailerStartMuted; }, [autoplayTrailerStartMuted]);

  // TV mode: the whole modal body (trailer button, Watchlist / Open in
  // Stremio / Open in Nuvio) is one focus group, so D-pad up/down/left/
  // right moves naturally between them by actual on-screen position - this
  // is the actual payoff moment ("read it, watch the trailer, pick an
  // app") the TV app exists for, so it shouldn't require hunting for it
  // with the remote first. Retries on a backoff for the same reason
  // TVPageProvider does - details load asynchronously, so a single
  // fixed-delay focusSelf() could fire before any button exists yet.
  // TV-only. On phone/desktop init() never runs, so registering here feeds
  // an engine with no layout adapter - every mount/unmount then dies inside
  // its async measureLayout ('this.layoutAdapter' undefined), confirmed by
  // betatest stall telemetry as co-timed with multi-second iOS freezes on
  // modal open AND close. isTV is stable for the entire session (see
  // useIsTV), so the conditional hook call below never changes order for a
  // mounted component in practice.
  // A focus boundary: the remote stays inside the open window. Without it,
  // Right from the last button in a row (or Down past the last row) moved
  // the remote onto the page behind while the window stayed open.
  const fallbackModalRef = useRef<HTMLDivElement>(null);
  const noopFocusModal = useCallback(() => {}, []);
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const tvFocus = isTV ? useFocusable<object, HTMLDivElement>({ trackChildren: true, isFocusBoundary: true }) : null;
  const modalRef = tvFocus ? tvFocus.ref : fallbackModalRef;
  const modalFocusKey = tvFocus?.focusKey ?? 'media-detail-modal';
  const focusModal = tvFocus ? tvFocus.focusSelf : noopFocusModal;
  const hasFocusedChild = tvFocus ? tvFocus.hasFocusedChild : false;
  const hasFocusedChildRef = useRef(false);
  useEffect(() => {
    hasFocusedChildRef.current = hasFocusedChild;
  }, [hasFocusedChild]);
  useEffect(() => {
    if (!isTV || !isOpen || !details) return;
    const delays = [50, 200, 500, 1000];
    const timers = delays.map((delay) => setTimeout(() => {
      if (!hasFocusedChildRef.current) focusModal();
    }, delay));
    return () => timers.forEach(clearTimeout);
  }, [isTV, isOpen, details, focusModal]);

  // Watchlist state — optimistic-toggle so the icon flips instantly on click
  // and the request happens in the background. Reset on effectiveId change
  // (not just itemId) so drilling into a related title via "More Like This"
  // re-checks watchlist status for THAT title, not the originally-opened
  // one. Skipped entirely when the Watchlist personal feature is disabled.
  // Following a SHOW: alerts when it is renewed, canceled, or gets a
  // premiere date - the gap the episode calendar doesn't cover, because it
  // only knows about shows that are already airing. Movies aren't followable
  // (there is no ongoing status to report), so this only appears for series.
  const [followRow, setFollowRow] = useState<{ id: string; muted: boolean } | null>(null);
  const [followBusy, setFollowBusy] = useState(false);
  useEffect(() => {
    if (!isOpen || !effectiveId || effectiveType !== 'series') { setFollowRow(null); return; }
    let cancelled = false;
    api.getFollows()
      .then((rows) => {
        if (cancelled) return;
        const hit = rows.find((r) => r.kind === 'show' && r.subjectId === effectiveId);
        setFollowRow(hit ? { id: hit.id, muted: hit.muted } : null);
      })
      .catch(() => { /* following is additive - a failure just hides the state */ });
    return () => { cancelled = true; };
  }, [isOpen, effectiveId, effectiveType]);

  // A person's own pages (/user) open this window too; they can't set the
  // household's TMDb key, so the no-key notes point them at whoever runs it.
  const personSide = /^\/user(\/|$)/.test(usePathname() || '');
  const openTmdbKeySetting = () => { router.push(`/settings?tab=integrations&highlight=${encodeURIComponent('TMDb API key')}`); onClose(); };

  const toggleFollow = async () => {
    if (!effectiveId || followBusy) return;
    setFollowBusy(true);
    try {
      if (!followRow) {
        const row = await api.followSubject('show', effectiveId, details?.title || effectiveFallbackTitle || effectiveId, details?.poster || effectiveFallbackPoster || null);
        setFollowRow({ id: row.id, muted: row.muted });
        if (row.tmdbKey === false) {
          // Without a TMDb key nothing about renewals or dates can arrive.
          toast.success('Following, with no alerts yet', {
            line: personSide
              ? 'Renewals, cancellations and dates come from TMDb, and no TMDb key is set. Whoever runs SlickSync can add one.'
              : 'Renewals, cancellations and dates come from TMDb, and no TMDb key is set.',
            actions: personSide ? undefined : [{ label: 'Add a key', onClick: openTmdbKeySetting }],
          });
        } else {
          toast.success('Following', { line: 'You’ll hear when it’s renewed, canceled or dated.' });
        }
      } else if (followRow.muted) {
        await api.muteFollow(followRow.id, false);
        setFollowRow({ ...followRow, muted: false });
        toast.success('Alerts for this show turned back on');
      } else {
        // Mute rather than unfollow: the row survives, so turning it back on
        // doesn't replay news already announced.
        await api.muteFollow(followRow.id, true);
        setFollowRow({ ...followRow, muted: true });
        toast.success('Muted', { line: 'Still followed, just quiet.' });
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not update following');
    } finally {
      setFollowBusy(false);
    }
  };

  // Anime extras (AniList): only ever attempted for series whose genres say
  // Animation, so a normal show never pays a lookup for nothing. Everything
  // here is additive - if AniList has no match, the modal is unchanged.
  const [anime, setAnime] = useState<{ anilistId: number; nextEpisode: { episode: number; label: string } | null; siteUrl: string | null } | null>(null);
  const [animeOrder, setAnimeOrder] = useState<{ mainLine: Array<{ anilistId: number; name: string; episodes: number | null; year: number | null }> } | null>(null);
  useEffect(() => {
    const looksAnimated = Array.isArray(details?.genres) && details.genres.some((g) => /animation|anime/i.test(String(g)));
    if (!isOpen || effectiveType !== 'series' || !looksAnimated || !details?.title) { setAnime(null); setAnimeOrder(null); return; }
    let cancelled = false;
    // MediaDetails carries releaseInfo ("2023-" / "2023"), not a year field.
    const yearMatch = String(details.releaseInfo || '').match(/\d{4}/);
    api.lookupAnime(details.title, yearMatch ? Number(yearMatch[0]) : undefined)
      .then((r) => {
        if (cancelled || !r.found || !r.anilistId) return;
        setAnime({ anilistId: r.anilistId, nextEpisode: r.nextEpisode || null, siteUrl: r.siteUrl || null });
        return api.getAnimeWatchOrder(r.anilistId).then((o) => { if (!cancelled) setAnimeOrder({ mainLine: o.mainLine }); });
      })
      .catch(() => { /* additive only */ });
    return () => { cancelled = true; };
  }, [isOpen, effectiveType, details?.title, details?.releaseInfo, details?.genres]);

  // Seasons and episodes (series only). Lazy on purpose: a long-running show
  // has hundreds of episodes, and the detail popup is opened far more often
  // to glance at a title than to browse its season list - so this is fetched
  // when someone actually expands it, not on every open.
  const [seasons, setSeasons] = useState<SeriesSeason[] | null>(null);
  const [seasonsOpen, setSeasonsOpen] = useState(false);
  const [seasonsLoading, setSeasonsLoading] = useState(false);
  const [activeSeason, setActiveSeason] = useState<number | null>(null);
  // The show's usual length, and where someone here stopped partway through.
  const [seasonRuntime, setSeasonRuntime] = useState<number | null>(null);
  const [seasonResume, setSeasonResume] = useState<EpisodeResume | null>(null);
  useEffect(() => {
    // Reset whenever the modal moves to a different title.
    setSeasons(null); setSeasonsOpen(false); setActiveSeason(null); setSeasonRuntime(null); setSeasonResume(null);
  }, [effectiveId]);
  // Marking episodes watched or not watched for the household (right-click or
  // hold an episode). The admin's pages only: a person's own portal (/user)
  // opens this window too, and has no say over the household's marks.
  const pathname = usePathname();
  const canMarkEpisodes = !(pathname === '/user' || pathname?.startsWith('/user/'));
  const markEpisodes = async (season: number, list: number[], watched: boolean) => {
    if (!effectiveId || !list.length) return;
    const before = seasons;
    const shownAs = (s: SeriesSeason) => {
      if (s.season !== season) return s;
      const eps = s.episodes.map((e) => (list.includes(e.episode) ? { ...e, watched } : e));
      return { ...s, episodes: eps, watchedCount: eps.filter((e) => e.watched).length };
    };
    setSeasons((cur) => (cur ? cur.map(shownAs) : cur));
    try {
      await api.markEpisodesWatched(effectiveId, list.map((episode) => ({ season, episode })), watched);
      // Continue Watching may have moved (a mark taken back puts a card back).
      window.dispatchEvent(new CustomEvent('slicksync:watched-marks', { detail: { itemId: effectiveId } }));
      const r = await api.getMediaEpisodes(effectiveId);
      setSeasons(r.seasons || []);
      setSeasonResume(r.resume ?? null);
    } catch {
      setSeasons(before);
      toast.error(list.length > 1 ? 'Couldn’t mark those episodes' : 'Couldn’t mark that episode');
    }
  };
  const loadSeasons = async () => {
    setSeasonsOpen((v) => !v);
    if (seasons || seasonsLoading || !effectiveId) return;
    setSeasonsLoading(true);
    try {
      const r = await api.getMediaEpisodes(effectiveId);
      setSeasons(r.seasons || []);
      setSeasonRuntime(r.runtime ?? null);
      setSeasonResume(r.resume ?? null);
      // Open on the season the current episode belongs to, falling back to
      // the first - landing on season 1 of a show you are deep into is the
      // kind of small wrongness that makes a feature feel unfinished.
      // MediaDetails carries the episode's title but not its numbers; the
      // season comes from the videoId the modal was opened with
      // (tt123:2:5), when there is one.
      // Without one, the season someone here stopped partway through.
      const current = Number(String(effectiveVideoId || '').split(':')[1]);
      const resumeSeason = r.resume?.season;
      setActiveSeason(Number.isFinite(current) && r.seasons.some((x) => x.season === current) ? current
        : resumeSeason != null && r.seasons.some((x) => x.season === resumeSeason) ? resumeSeason
          : (r.seasons[0]?.season ?? null));
    } catch {
      setSeasons([]);
    } finally {
      setSeasonsLoading(false);
    }
  };

  const [inWatchlist, setInWatchlist] = useState(false);
  const [watchlistBusy, setWatchlistBusy] = useState(false);
  useEffect(() => {
    if (!isOpen || !effectiveId || !enableWatchlist) return;
    // Ask the watchlist for our current status. Cheap round-trip since we
    // only care about one id — the batched watched-status endpoint isn't
    // needed here.
    let cancelled = false;
    api.getWatchlist().then((list) => {
      if (cancelled) return;
      setInWatchlist(list.some((i) => i.itemId === effectiveId));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen, effectiveId, enableWatchlist]);
  const toggleWatchlist = async () => {
    if (watchlistBusy) return;
    setWatchlistBusy(true);
    const next = !inWatchlist;
    setInWatchlist(next); // optimistic
    onWatchlistChange?.(effectiveId, next);
    try {
      if (next) {
        await api.addToWatchlist({
          itemId: effectiveId,
          itemType: effectiveType,
          name: details?.title || effectiveFallbackTitle,
          poster: details?.poster || effectiveFallbackPoster || null,
        });
      } else {
        await api.removeFromWatchlist(effectiveId);
      }
    } catch {
      setInWatchlist(!next); // revert on failure
      onWatchlistChange?.(effectiveId, !next);
    } finally {
      setWatchlistBusy(false);
    }
  };

  // Reactions (thumbs up/down) - SlickTrax feedback that feeds recommendation
  // scoring (server/utils/recommendationEngine.js's computeSignedAdjustments),
  // not just decoration. Deliberately binary, replacing an earlier 👍/❤️/👎
  // (like/love/dislike) three-tier version that read as clutter - the
  // 'happy'/'sad' state values are a holdover from a brief face-emoji design
  // in between, kept as-is since they're what's already stored server-side;
  // only the icon changed. Same effectiveId-scoped reset and
  // optimistic-update-with-revert pattern as Watchlist above. Personal
  // ratings (1-10, per-season) stay backend-only for now - no UI yet, see
  // client/lib/api.ts's setRating/getRatings if that changes.
  const [reaction, setReactionState] = useState<'happy' | 'sad' | null>(null);
  const [reactionBusy, setReactionBusy] = useState(false);

  // Watched state + the unwatch option. The mechanism (ManualWatchOverride,
  // winning over polled history in either direction) predates this UI - the
  // poster context menu on Discover could already toggle it, but the detail
  // modal, the one place you're actually LOOKING at a title, had no way to
  // say "I didn't really watch this". Account-level, same as the indicators.
  const [selfWatched, setSelfWatched] = useState<boolean | null>(null);
  const [selfWatchedBusy, setSelfWatchedBusy] = useState(false);
  // Per-part watched map for the collection row's "watched X of N".
  const [partsWatched, setPartsWatched] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!isOpen || !effectiveId) return;
    let cancelled = false;
    setSelfWatched(null);
    api.getWatchedStatus([effectiveId])
      .then((m) => { if (!cancelled) setSelfWatched(!!m[effectiveId]); })
      .catch(() => { if (!cancelled) setSelfWatched(null); });
    return () => { cancelled = true; };
  }, [isOpen, effectiveId]);

  useEffect(() => {
    const parts = details?.collection?.parts;
    if (!isOpen || !parts || parts.length === 0) { setPartsWatched({}); return; }
    let cancelled = false;
    api.getWatchedStatus(parts.map((pt) => pt.id))
      .then((m) => { if (!cancelled) setPartsWatched(m); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen, details?.collection]);

  const toggleSelfWatched = async () => {
    if (selfWatchedBusy || selfWatched === null) return;
    setSelfWatchedBusy(true);
    const next = !selfWatched;
    setSelfWatched(next); // optimistic, same pattern as watchlist above
    try {
      await api.markWatched(effectiveId, next);
    } catch {
      setSelfWatched(!next);
    } finally {
      setSelfWatchedBusy(false);
    }
  };

  // Watching Together (series only) - watch-ahead protection's management
  // surface. A pact = this show + the members watching it together; once
  // saved, anyone starting an episode another member hasn't seen triggers
  // the household alert (server/utils/watchTogether.js). Data loads lazily
  // on first expand - most modal opens never touch this.
  const [wtOpen, setWtOpen] = useState(false);
  const [wtLoaded, setWtLoaded] = useState(false);
  const [wtUsers, setWtUsers] = useState<Array<{ id: string; username: string }>>([]);
  const [wtSelected, setWtSelected] = useState<Set<string>>(new Set());
  const [wtHasPact, setWtHasPact] = useState(false);
  const [wtFrontier, setWtFrontier] = useState<{ season: number; episode: number } | null>(null);
  const [wtWaitingOn, setWtWaitingOn] = useState<string[]>([]);
  const [wtBusy, setWtBusy] = useState(false);

  useEffect(() => {
    // Reset per title so a "More Like This" drill-down never shows the
    // previous show's pact.
    setWtOpen(false); setWtLoaded(false); setWtSelected(new Set());
    setWtHasPact(false); setWtFrontier(null); setWtWaitingOn([]);
  }, [effectiveId]);

  const loadWatchTogether = async () => {
    if (wtLoaded) return;
    try {
      const [users, pacts] = await Promise.all([api.getUsers(), api.getWatchTogether()]);
      setWtUsers(users.map((u) => ({ id: u.id, username: u.username || 'Unnamed' })));
      const pact = pacts.find((pt) => pt.showId === effectiveId);
      if (pact) {
        setWtHasPact(true);
        setWtSelected(new Set(pact.members.map((m) => m.userId)));
        setWtFrontier(pact.frontier);
        setWtWaitingOn(pact.waitingOn);
      }
      setWtLoaded(true);
    } catch { setWtLoaded(true); }
  };

  const saveWatchTogether = async () => {
    setWtBusy(true);
    try {
      await api.saveWatchTogether(effectiveId, details?.title || effectiveFallbackTitle || effectiveId, Array.from(wtSelected));
      setWtHasPact(true);
      toast.success('Spoiler guard on', { line: 'Anyone getting ahead now sets off the alarm.' });
      // Frontier may exist immediately (members may have history) - refresh.
      const pacts = await api.getWatchTogether().catch(() => []);
      const pact = pacts.find((pt) => pt.showId === effectiveId);
      if (pact) { setWtFrontier(pact.frontier); setWtWaitingOn(pact.waitingOn); }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save');
    } finally { setWtBusy(false); }
  };

  const removeWatchTogether = async () => {
    setWtBusy(true);
    try {
      await api.deleteWatchTogether(effectiveId);
      setWtHasPact(false); setWtSelected(new Set()); setWtFrontier(null); setWtWaitingOn([]);
      toast.success('Spoiler guard off', { line: 'Everyone is free to run ahead.' });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not remove');
    } finally { setWtBusy(false); }
  };

  useEffect(() => {
    if (!isOpen || !effectiveId || !enableReactions) return;
    let cancelled = false;
    setReactionState(null);
    api.getReactions([effectiveId]).then((r) => { if (!cancelled) setReactionState(r.reactions[effectiveId] || null); }).catch(() => {});
    return () => { cancelled = true; };
  }, [isOpen, effectiveId, enableReactions]);

  const toggleReaction = async (next: 'happy' | 'sad') => {
    if (reactionBusy) return;
    setReactionBusy(true);
    const prev = reaction;
    const willClear = reaction === next; // tapping the active reaction again clears it
    setReactionState(willClear ? null : next); // optimistic
    try {
      if (willClear) {
        await api.clearReaction(effectiveId);
      } else {
        await api.setReaction(effectiveId, effectiveType, next, details?.title || effectiveFallbackTitle, details?.poster || effectiveFallbackPoster || null);
      }
    } catch {
      setReactionState(prev); // revert on failure
    } finally {
      setReactionBusy(false);
    }
  };

  // Mouse-only grab-and-drag horizontal scrolling for the Cast row, matching
  // the Dashboard's Continue Watching row. Pointer capture is deliberately
  // deferred until an actual drag crosses the 5px threshold, not engaged on
  // every mouse-down - Continue Watching's fix (see page.tsx) found that
  // capturing eagerly on a plain click blocks Firefox's external-protocol
  // handoff for nuvio://\stremio:// links elsewhere in this same modal, and
  // there's no reason for this row to behave differently just because it
  // has no links of its own. Touch/pen are left alone - overflow-x-auto's
  // native scroll already handles those, and capturing every pointer type
  // fights the page's own vertical touch scroll.
  const castRowRef = useRef<HTMLDivElement>(null);

  // A tap on a cast member opens their titles under the cast; a finger held
  // on them (or a right-click) opens the cast menu (components/ui/CastMenu).
  // On an iPhone a held finger is not a tap - no click comes, and the phone
  // starts selecting the name instead - so the hold is timed here, and the
  // click some browsers still send afterwards is ignored.
  const castHold = useRef<{ timer: ReturnType<typeof setTimeout> | null; x: number; y: number; fired: boolean }>({ timer: null, x: 0, y: 0, fired: false });
  const castHoldStart = useCallback((e: React.PointerEvent, open: () => void) => {
    if (e.pointerType === 'mouse') return;
    const h = castHold.current;
    if (h.timer) clearTimeout(h.timer);
    h.fired = false;
    h.x = e.clientX;
    h.y = e.clientY;
    h.timer = setTimeout(() => { h.timer = null; h.fired = true; open(); }, 450);
  }, []);
  const castHoldMove = useCallback((e: React.PointerEvent) => {
    const h = castHold.current;
    if (h.timer && Math.hypot(e.clientX - h.x, e.clientY - h.y) > 10) { clearTimeout(h.timer); h.timer = null; }
  }, []);
  const castHoldEnd = useCallback(() => {
    const h = castHold.current;
    if (h.timer) { clearTimeout(h.timer); h.timer = null; }
  }, []);

  // The filmography opens under the cast row, which on a phone can be below
  // the screen - bring it into view so a tap visibly does something.
  const [castMenu, setCastMenu] = useState<(CastMenuTarget & { tmdbId: string }) | null>(null);
  const closeCastMenu = useCallback(() => setCastMenu(null), []);
  const openCastMenu = useCallback((member: { name: string; character?: string | null; photo?: string | null; tmdbId?: number | string | null }, el: HTMLElement) => {
    if (member.tmdbId == null || member.tmdbId === '') return;
    const photo = (el.querySelector('img, div') as HTMLElement | null) || el;
    setCastMenu({ id: String(member.tmdbId), tmdbId: String(member.tmdbId), name: member.name, character: member.character || null, photo: member.photo || null, anchor: photo.getBoundingClientRect() });
  }, []);
  const personPanelRef = useRef<HTMLDivElement>(null);
  const personViewId = personView?.id;
  useEffect(() => {
    if (personViewId == null) return;
    const t = setTimeout(() => personPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
    return () => clearTimeout(t);
  }, [personViewId]);
  const isCastPointerDownRef = useRef(false);
  const castDragStartXRef = useRef(0);
  const castDragStartScrollLeftRef = useRef(0);
  const hasCapturedCastPointerRef = useRef(false);

  const handleCastPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !castRowRef.current) return;
    isCastPointerDownRef.current = true;
    hasCapturedCastPointerRef.current = false;
    castDragStartXRef.current = e.clientX;
    castDragStartScrollLeftRef.current = castRowRef.current.scrollLeft;
  }, []);

  const handleCastPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || !isCastPointerDownRef.current || !castRowRef.current) return;
    // Same recovery as Continue Watching's row (see page.tsx): capture is
    // deferred until the drag threshold, so a release before that point (e.g.
    // mostly-vertical movement off the row) never reaches handleCastPointerUp.
    // Catch it here via e.buttons instead of letting a later hover compute
    // scrollLeft from a stale drag-start.
    if ((e.buttons & 1) === 0) {
      isCastPointerDownRef.current = false;
      return;
    }
    const dx = e.clientX - castDragStartXRef.current;
    if (Math.abs(dx) > 5 && !hasCapturedCastPointerRef.current) {
      castRowRef.current.setPointerCapture(e.pointerId);
      hasCapturedCastPointerRef.current = true;
    }
    castRowRef.current.scrollLeft = castDragStartScrollLeftRef.current - dx;
  }, []);

  const handleCastPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    isCastPointerDownRef.current = false;
    if (hasCapturedCastPointerRef.current) {
      castRowRef.current?.releasePointerCapture(e.pointerId);
      hasCapturedCastPointerRef.current = false;
    }
  }, []);

  // Same mouse-drag-scroll treatment as the Cast row above, for the "More
  // Like This" poster row - separate refs since it's a different DOM node.
  const similarRowRef = useRef<HTMLDivElement>(null);
  const isSimilarPointerDownRef = useRef(false);
  const similarDragStartXRef = useRef(0);
  const similarDragStartScrollLeftRef = useRef(0);
  const hasCapturedSimilarPointerRef = useRef(false);

  const handleSimilarPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !similarRowRef.current) return;
    isSimilarPointerDownRef.current = true;
    hasCapturedSimilarPointerRef.current = false;
    similarDragStartXRef.current = e.clientX;
    similarDragStartScrollLeftRef.current = similarRowRef.current.scrollLeft;
  }, []);

  const handleSimilarPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || !isSimilarPointerDownRef.current || !similarRowRef.current) return;
    if ((e.buttons & 1) === 0) {
      isSimilarPointerDownRef.current = false;
      return;
    }
    const dx = e.clientX - similarDragStartXRef.current;
    if (Math.abs(dx) > 5 && !hasCapturedSimilarPointerRef.current) {
      similarRowRef.current.setPointerCapture(e.pointerId);
      hasCapturedSimilarPointerRef.current = true;
    }
    similarRowRef.current.scrollLeft = similarDragStartScrollLeftRef.current - dx;
  }, []);

  const handleSimilarPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    isSimilarPointerDownRef.current = false;
    if (hasCapturedSimilarPointerRef.current) {
      similarRowRef.current?.releasePointerCapture(e.pointerId);
      hasCapturedSimilarPointerRef.current = false;
    }
  }, []);

  // Same mouse-drag-scroll treatment, for the "Part of the X Collection" row.
  const collectionRowRef = useRef<HTMLDivElement>(null);
  const isCollectionPointerDownRef = useRef(false);
  const collectionDragStartXRef = useRef(0);
  const collectionDragStartScrollLeftRef = useRef(0);
  const hasCapturedCollectionPointerRef = useRef(false);

  const handleCollectionPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !collectionRowRef.current) return;
    isCollectionPointerDownRef.current = true;
    hasCapturedCollectionPointerRef.current = false;
    collectionDragStartXRef.current = e.clientX;
    collectionDragStartScrollLeftRef.current = collectionRowRef.current.scrollLeft;
  }, []);

  const handleCollectionPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || !isCollectionPointerDownRef.current || !collectionRowRef.current) return;
    if ((e.buttons & 1) === 0) {
      isCollectionPointerDownRef.current = false;
      return;
    }
    const dx = e.clientX - collectionDragStartXRef.current;
    if (Math.abs(dx) > 5 && !hasCapturedCollectionPointerRef.current) {
      collectionRowRef.current.setPointerCapture(e.pointerId);
      hasCapturedCollectionPointerRef.current = true;
    }
    collectionRowRef.current.scrollLeft = collectionDragStartScrollLeftRef.current - dx;
  }, []);

  const handleCollectionPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    isCollectionPointerDownRef.current = false;
    if (hasCapturedCollectionPointerRef.current) {
      collectionRowRef.current?.releasePointerCapture(e.pointerId);
      hasCapturedCollectionPointerRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isOpen || !effectiveId) return;
    // Reset per-item, since the same modal instance is reused across clicks
    // (and across "More Like This" drill-downs, via effectiveId/effectiveType)
    setDetails(null);
    setHasFetched(false);
    setIsLoading(true);
    setIsTrailerPlaying(false);
    setTrailerSrc(null);

    let cancelled = false;
    api.getMediaDetails(effectiveId, effectiveType, effectiveVideoId).then((result) => {
      if (cancelled) return;
      setDetails(result);
      setIsLoading(false);
      setHasFetched(true);
      // Auto-start the moment a trailer is actually available - no separate
      // "wait for it to load, then play" step needed since this runs right
      // where the trailer id first becomes known.
      const autoTrailerId = result?.trailers?.[0];
      if (enableAutoplayTrailerRef.current && autoTrailerId) {
        setTrailerSrc(buildTrailerSrc(autoTrailerId, autoplayTrailerStartMutedRef.current));
        setIsTrailerPlaying(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [isOpen, effectiveId, effectiveType, effectiveVideoId]);

  // SlickTrax "More Like This" - always fresh, always unwatched by anyone
  // in the household (see the /similar route's own comment for why real
  // affinity only biases the genre search rather than supplying items
  // directly). Keyed on effectiveId so a "More Like This" click re-runs
  // this for the newly drilled-into title too, letting you chain through
  // related titles.
  const [similarItems, setSimilarItems] = useState<DiscoverItem[]>([]);
  const [similarHasRealSignal, setSimilarHasRealSignal] = useState(false);
  const [similarLoading, setSimilarLoading] = useState(false);
  // Collapsed by default - a full poster row made this the tallest thing in
  // the popup even for a title with no other details worth reading yet.
  // Data still loads eagerly in the background (cheap for this instance's
  // scale, see the route's own comment) so expanding is instant rather than
  // showing a spinner on click; only the disclosure's OPEN state is what's
  // deferred. Collapses again on every item change, including a "More Like
  // This" drill-down, so it never opens already-expanded on a fresh title.
  const [similarExpanded, setSimilarExpanded] = useState(false);
  useEffect(() => {
    setSimilarExpanded(false);
  }, [effectiveId]);
  // Same collapsed-by-default disclosure treatment as "More Like This" -
  // "Part of the X Collection" can run to 10+ posters (long-running
  // franchises) and shouldn't dominate the popup for a title with no other
  // details worth reading yet. Data (details.collection) already loads
  // eagerly with the rest of the details fetch, so this only defers the
  // OPEN state, not the fetch itself.
  const [collectionExpanded, setCollectionExpanded] = useState(false);
  useEffect(() => {
    setCollectionExpanded(false);
  }, [effectiveId]);
  useEffect(() => {
    setSessionApp(null);
    setCatalogOpen(false);
  }, [effectiveId]);
  useEffect(() => {
    if (!isOpen || !effectiveId) return;
    setSimilarItems([]);
    setSimilarLoading(true);
    let cancelled = false;
    api.getSimilarItems(effectiveId, effectiveType).then((result) => {
      if (cancelled) return;
      // An odd answer leaves the section empty rather than taking the whole window down.
      setSimilarItems(Array.isArray(result?.items) ? result.items : []);
      setSimilarHasRealSignal(!!result?.hasRealSignal);
    }).catch(() => {}).finally(() => {
      if (!cancelled) setSimilarLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, effectiveId, effectiveType]);

  const title = details?.episode?.title
    ? `${details?.title || effectiveFallbackTitle} — ${details.episode.title}`
    : (details?.title || effectiveFallbackTitle);
  // The title above already shows the episode NAME ("Cape Fear — The Scar"),
  // but not which episode that is - parsed from videoId (standard Cinemeta
  // format "tt1234567:season:episode") since the episode metadata endpoint
  // itself doesn't return the numbers, only title/overview/thumbnail. Kitsu
  // IDs ("kitsu:50008:4") have no season component, so this only matches the
  // 3-part numeric form both formats happen to share positionally - safe
  // since a non-matching id just renders nothing rather than a wrong number.
  const episodeLabel = (() => {
    if (!effectiveVideoId || !details?.episode) return null;
    const parts = effectiveVideoId.split(':');
    if (parts.length !== 3) return null;
    const season = parseInt(parts[1], 10);
    const episode = parseInt(parts[2], 10);
    if (Number.isNaN(episode)) return null;
    return Number.isNaN(season) || effectiveVideoId.startsWith('kitsu:')
      ? `E${String(episode).padStart(2, '0')}`
      : `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
  })();
  const heroImage = details?.episode?.thumbnail || details?.backdrop || details?.background || details?.poster || effectiveFallbackPoster;
  const overview = details?.episode?.overview || details?.description;
  const trailerId = details?.trailers?.[0];

  // Attaches the real YouTube IFrame Player API to the trailer iframe once
  // it's playing, purely so fullscreen can unmute it - going fullscreen via
  // the player's own button does NOT unmute a muted embed on its own (a raw
  // <iframe src> has no way to detect fullscreen or call unMute() at all).
  // Requires enablejsapi=1 in the iframe's src (see the src below) for the
  // API to actually take control of an already-existing iframe.
  useEffect(() => {
    if (!isTrailerPlaying || !trailerId) return;
    let cancelled = false;

    function attach() {
      if (cancelled || !trailerIframeRef.current) return;
      try {
        trailerPlayerRef.current = new (window as any).YT.Player(trailerIframeRef.current, {});
      } catch {}
    }

    if ((window as any).YT && (window as any).YT.Player) {
      attach();
    } else {
      if (!document.getElementById('youtube-iframe-api')) {
        const tag = document.createElement('script');
        tag.id = 'youtube-iframe-api';
        tag.src = 'https://www.youtube.com/iframe_api';
        document.body.appendChild(tag);
      }
      const previous = (window as any).onYouTubeIframeAPIReady;
      (window as any).onYouTubeIframeAPIReady = () => {
        previous?.();
        attach();
      };
    }

    const handleFullscreenChange = () => {
      if (document.fullscreenElement && document.fullscreenElement === trailerIframeRef.current) {
        // Only the real player API call here - never touch trailerSrc/React
        // state in response to this. Changing the iframe's src is what
        // forced a reload that killed fullscreen in the first place (see
        // trailerSrc's own comment above).
        try { trailerPlayerRef.current?.unMute?.(); } catch {}
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    return () => {
      cancelled = true;
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      trailerPlayerRef.current = null;
    };
  }, [isTrailerPlaying, trailerId]);

  // TV mode: one focus group for the whole modal body, so D-pad navigation
  // moves between the trailer button and the action row by actual on-
  // screen position instead of needing separate scopes stitched together.
  // Open in AIOStreams needs to know which AIOStreams servers people here use.
  const [aioServers, setAioServers] = useState<{ address: string; people: string[] }[]>([]);
  const [aioPickerOpen, setAioPickerOpen] = useState(false);
  const { watch: watchAio, shown: aioNoteShown, hide: hideAioNote } = useAppOpenCheck(isTV);
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    loadAioServers().then((list) => { if (!cancelled) setAioServers(list); });
    return () => { cancelled = true; };
  }, [isOpen]);

  // Bookmark and Watched as small pills (see SmallPill above).
  const personalPills = (
    <>
      {enableWatchlist && (
        <SmallPill
          on={inWatchlist}
          tint="var(--color-primary)"
          onClick={toggleWatchlist}
          busy={watchlistBusy}
          title={inWatchlist ? 'In your Watchlist - tap to remove' : 'Add to Watchlist'}
          icon={inWatchlist ? <BookmarkSolidIcon className="w-3.5 h-3.5" /> : <BookmarkOutlineIcon className="w-3.5 h-3.5" />}
          label={inWatchlist ? 'Bookmarked' : 'Bookmark'}
        />
      )}
      {enableWatchedIndicators && selfWatched !== null && (
        <SmallPill
          on={!!selfWatched}
          tint="var(--color-success)"
          onClick={toggleSelfWatched}
          busy={selfWatchedBusy}
          title={selfWatched ? 'Watched - tap to mark unwatched (the underlying history is kept)' : 'Mark as watched for the household'}
          icon={<CheckCircleIcon className="w-3.5 h-3.5" />}
          label={selfWatched ? 'Watched' : 'Not watched'}
        />
      )}
    </>
  );
  const hasPersonalPills = enableWatchlist || (enableWatchedIndicators && selfWatched !== null);

  const TVScope = isTV ? FocusContext.Provider : Fragment;
  const tvScopeProps = isTV ? { value: modalFocusKey } : {};

  // Stop the trailer THE INSTANT a close is triggered (X/backdrop/Escape all
  // route through Modal's onClose uniformly), not just when reopening for a
  // new item. Otherwise the YouTube iframe stays live and keeps decoding
  // video for the whole ~150ms exit transition, competing with the panel's
  // own transform/opacity animation for the same compositor - a real,
  // reported cause of the modal feeling like it lags on close specifically
  // after watching a trailer.
  const handleClose = useCallback(() => {
    // Tell the YouTube player to stop BEFORE clearing the state that unmounts
    // its iframe - not destroy() (that would let the YouTube API physically
    // remove the same DOM node React's own reconciler still owns, which can
    // throw on React's next commit). stopVideo() halts the actual decode/
    // playback work cheaply through the API that already has control of it,
    // so the iframe React removes a moment later is already idle rather than
    // still mid-decode. The comment above already identified iframe teardown
    // as a real, reported cause of a slow-feeling close after a trailer had
    // been playing; this is the part that comment's fix never actually did -
    // clearing trailerSrc unmounts the iframe promptly, but nothing ever told
    // the still-live embed to stop before that happened.
    try { trailerPlayerRef.current?.stopVideo?.(); } catch {}
    setIsTrailerPlaying(false);
    setTrailerSrc(null);
    onClose();
  }, [onClose]);

  // One picture: the one at the top, reaching down past the title and
  // fading into a plain panel - no second copy behind the whole panel.
  return (
    <Modal isOpen={isOpen} onClose={handleClose} size="full" ariaLabel={title || 'Media details'} lightweight hideCloseButton={isTrailerPlaying} sheet>
      <TVScope {...(tvScopeProps as any)}>
      <div className="-mx-6 -mt-6" data-fx-detail="" ref={isTV ? modalRef : undefined}>
        {isTrailerPlaying && trailerId && trailerSrc ? (
          // aspect-video (not a fixed height like the static hero below) -
          // YouTube's player always keeps its actual video content at 16:9
          // internally, so a fixed short height on a wide modal (size="full")
          // squished the container into a much wider-than-16:9 box and the
          // player letterboxed down to a thin strip in the middle of it.
          // Deriving height from width keeps the video itself full-size.
          //
          // max-w-[calc(60vh*16/9)] (not max-h-[60vh] directly on this box) -
          // capping height alone while width stays w-full breaks the
          // aspect-video ratio on a wide viewport (size="full" modal), which
          // recreated the exact letterboxing this was meant to avoid:
          // YouTube's player still renders the real 16:9 video inside a now
          // too-wide box, adding its own black bars to compensate. Capping
          // width to the aspect-consistent value for a 60vh-tall box instead
          // lets aspect-video derive an exactly-60vh height with no conflict,
          // centered via mx-auto (the modal's own surface fills the sides).
          <div className="relative w-full max-w-[calc(60vh*16/9)] aspect-video mx-auto overflow-hidden rounded-t-2xl bg-black">
            <iframe
              ref={trailerIframeRef}
              src={trailerSrc}
              title="Trailer"
              className="w-full h-full"
              allow="autoplay; encrypted-media; picture-in-picture"
              allowFullScreen
            />
            {/* Fades the video's bottom edge into the surface color below,
                matching the static hero's gradient - a hard cut from a black
                video box straight into the text content looked disjointed. */}
            <div
              className="absolute bottom-0 left-0 right-0 h-12 pointer-events-none"
              style={{ background: 'linear-gradient(180deg, transparent, var(--color-surface))' }}
            />
            {/* Positioned low and to the right, in the gradient fade zone
                below YouTube's own bottom-row icons (share/save) rather than
                overlapping them - past the right edge of its scrub bar.
                YouTube's own overlay isn't something we control, so this is
                an approximation, not a guarantee. Goes back to the poster/
                details view, not a full close - backdrop click and Escape
                still fully close the modal. */}
            <button
              type="button"
              onClick={() => setIsTrailerPlaying(false)}
              className="art-btn absolute bottom-2 right-2 z-10 p-1 rounded-md transition-colors"
              aria-label="Back to details"
            >
              <XMarkIcon className="w-4 h-4" />
            </button>
          </div>
        ) : heroImage && (
          <div className="relative w-full h-40 sm:h-56">
            {/* Taller than the space it takes: the picture carries on behind
                the title and ratings below, fading out under them. */}
            <div data-fx-hero="" className="absolute inset-x-0 top-0 h-[262px] sm:h-[330px] overflow-hidden rounded-t-2xl pointer-events-none" aria-hidden="true">
              <img
                src={heroImage}
                alt=""
                decoding="async"
                className="w-full h-full object-cover"
                style={{ objectPosition: 'center 15%' }}
              />
              <div
                className="absolute inset-0"
                style={{ background: 'linear-gradient(180deg, transparent 30%, color-mix(in srgb, var(--color-surface) 55%, transparent) 62%, var(--color-surface) 100%)' }}
              />
            </div>
            {trailerId && (isTV ? (
              <TVFocusable onEnterPress={() => { setTrailerSrc(buildTrailerSrc(trailerId, false)); setIsTrailerPlaying(true); }} className="absolute inset-0 flex items-center justify-center">
                <span
                  className="art-btn flex items-center gap-2 px-5 py-2.5 rounded-full font-medium text-sm"
                >
                  <PlayIcon className="w-5 h-5" />
                  Play Trailer
                </span>
              </TVFocusable>
            ) : (
              <button
                type="button"
                onClick={() => { setTrailerSrc(buildTrailerSrc(trailerId, false)); setIsTrailerPlaying(true); }}
                className="absolute inset-0 flex items-center justify-center group"
                aria-label="Play trailer"
                data-fx-wait=""
              >
                <span
                  className="art-btn flex items-center gap-2 px-5 py-2.5 rounded-full font-medium text-sm transition-transform group-hover:scale-105"
                >
                  <PlayIcon className="w-5 h-5" />
                  {v2 ? 'Play trailer' : 'Play Trailer'}
                </span>
              </button>
            ))}
          </div>
        )}

        <div className="relative z-[1] px-6 pb-2 pt-4">
          {/* Only shown mid drill-down (came here via a "More Like This"
              poster) - closing the modal from a related title would
              otherwise just lose the original one entirely, one click from
              a poster grid or not. */}
          {overrideItem && (isTV ? (
            <TVFocusable onEnterPress={() => setOverrideItem(null)} className="inline-block mb-2">
              <span className="flex items-center gap-1 text-sm font-medium text-muted">
                <ChevronLeftIcon className="w-4 h-4" />
                Back to {fallbackTitle}
              </span>
            </TVFocusable>
          ) : (
            <button
              type="button"
              onClick={() => setOverrideItem(null)}
              className="flex items-center gap-1 mb-2 text-sm font-medium text-muted hover:text-default transition-colors"
            >
              <ChevronLeftIcon className="w-4 h-4" />
              Back to {fallbackTitle}
            </button>
          ))}
          <h2 className="text-2xl font-bold font-display text-default" style={heroImage && !isTrailerPlaying ? { textShadow: '0 2px 12px rgba(0,0,0,.6)' } : undefined}>{title}</h2>
          {/* On a computer, Bookmark and Watched sit right under the title,
              where the eye lands first - not mixed in with the app buttons. */}
          {!isTV && !v2 && !isLoading && details?.imdb_id && hasPersonalPills && (
            <div className="hidden sm:flex items-center gap-2 mt-2">{personalPills}</div>
          )}

          {isLoading && (
            <div className="flex items-center gap-2 mt-4 text-base text-muted">
              <div className="w-5 h-5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              Loading details…
            </div>
          )}

          {!isLoading && hasFetched && !details && (
            <p className="mt-4 text-base text-muted">
              No additional details found for this title.
            </p>
          )}

          {!isLoading && details && (
            <div className="mt-3 space-y-4">
              {/* releaseInfo/imdbRating prefer the grid's own values (see the
                  fallbackRating/fallbackReleaseInfo prop comment) — Cinemeta's
                  two backends can disagree, and showing a different number
                  than what the user just clicked reads as a bug. */}
              <div className="flex flex-wrap items-center gap-3 text-base text-muted">
                {episodeLabel && (
                  <span className="px-2 py-0.5 rounded-md text-sm font-semibold bg-surface-hover text-default border border-default">
                    {episodeLabel}
                  </span>
                )}
                {(effectiveFallbackReleaseInfo || details.releaseInfo) && <span>{effectiveFallbackReleaseInfo || details.releaseInfo}</span>}
                {details.runtime && (
                  <span className="flex items-center gap-1.5">
                    <ClockIcon className="w-5 h-5" />
                    {details.runtime}
                  </span>
                )}
                {details.rated && (
                  <span
                    className="px-2 py-0.5 rounded-md text-sm font-semibold border"
                    style={{ color: 'var(--color-text)', borderColor: 'var(--color-surface-border)' }}
                    title="Content rating"
                  >
                    {details.rated}
                  </span>
                )}
                {(effectiveFallbackRating || details.imdbRating) && (
                  <span className="flex items-center gap-1.5 text-amber-400 font-medium">
                    <StarIcon className="w-5 h-5" />
                    {effectiveFallbackRating || details.imdbRating}
                    <span className="text-muted font-normal">/10</span>
                  </span>
                )}
                {(effectiveFallbackRottenTomatoes || details.rottenTomatoes) && (
                  <span className="flex items-center gap-1.5 font-medium" style={{ color: '#fa320a' }} title="Rotten Tomatoes">
                    <span aria-hidden>🍅</span>
                    {effectiveFallbackRottenTomatoes || details.rottenTomatoes}
                  </span>
                )}
                {(effectiveFallbackMetacritic || details.metacritic) && (
                  <span className="flex items-center gap-1.5 font-medium" style={{ color: metacriticTextColor(effectiveFallbackMetacritic || details.metacritic || '') }} title="Metacritic score">
                    <span aria-hidden>Ⓜ</span>
                    {effectiveFallbackMetacritic || details.metacritic}
                  </span>
                )}
                {typeof details.mdblistScore === 'number' && (
                  <span className="flex items-center gap-1.5 font-medium text-primary" title="MDBList Score (blended across multiple rating sources)">
                    <span aria-hidden className="text-[10px] font-bold px-1 py-0.5 rounded border border-current leading-none">MDB</span>
                    {details.mdblistScore}%
                  </span>
                )}
                {details.imdb_id && (
                  <a
                    href={`https://www.imdb.com/title/${details.imdb_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    IMDb
                  </a>
                )}
                {details.moviedb_id && (
                  <a
                    href={`https://www.themoviedb.org/${effectiveType === 'movie' ? 'movie' : 'tv'}/${details.moviedb_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    TMDb
                  </a>
                )}

                {/* Reactions - moved in next to the rating row (reads as
                    "your own rating," right next to everyone else's) rather
                    than a standalone row competing with the action buttons
                    below. Feeds recommendation scoring (see the state block
                    above), not just decoration. No TV-focus wiring yet
                    (unlike the action row below) - visible and usable with a
                    mouse/touch on PC and Mobile, just not yet D-pad-reachable
                    on TV. ml-auto pins it to the row's right edge on wide
                    screens; it simply wraps onto its own line on narrow ones. */}
                {enableReactions && !v2 && (
                  <div className="flex items-center gap-1.5 ml-auto">
                    <button
                      type="button"
                      onClick={() => toggleReaction('happy')}
                      disabled={reactionBusy}
                      aria-label="Thumbs up"
                      aria-pressed={reaction === 'happy'}
                      data-fx-mark=""
                      title="Thumbs up"
                      className={`w-9 h-9 flex items-center justify-center rounded-lg transition-colors ${
                        reaction === 'happy' ? 'bg-success/20 ring-1 ring-success text-success' : 'bg-surface-hover hover:bg-success/10 text-muted'
                      } ${reactionBusy ? 'opacity-60 cursor-wait' : ''}`}
                    >
                      <HandThumbUpIcon className="w-5 h-5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleReaction('sad')}
                      disabled={reactionBusy}
                      aria-label="Thumbs down"
                      aria-pressed={reaction === 'sad'}
                      data-fx-mark=""
                      title="Thumbs down"
                      className={`w-9 h-9 flex items-center justify-center rounded-lg transition-colors ${
                        reaction === 'sad' ? 'bg-error/20 ring-1 ring-error text-error' : 'bg-surface-hover hover:bg-error/10 text-muted'
                      } ${reactionBusy ? 'opacity-60 cursor-wait' : ''}`}
                    >
                      <HandThumbDownIcon className="w-5 h-5" />
                    </button>
                  </div>
                )}
              </div>

              {/* On a phone, Bookmark, Watched and + Catalog are one row of
                  small pills straight after the ratings. */}
              {!isTV && !v2 && details.imdb_id && (
                <div className="flex sm:hidden items-center gap-1 flex-nowrap">
                  {personalPills}
                  <AddToListButton
                    item={{ id: effectiveId, type: effectiveType, name: effectiveFallbackTitle, poster: effectiveFallbackPoster || null }}
                    pill
                  />
                </div>
              )}

              {/* "You might not even need an addon for this" - shown
                  unconditionally (not behind a disclosure like Collection
                  below) since it's meant to be seen at a glance, not opted
                  into. Subscription/free tiers only, see the type's own
                  comment for why rent/buy is excluded. Links to TMDb's
                  JustWatch attribution page, required by their API terms
                  when this data is displayed. */}

              {/* v2: who here is on it, then one main button in the right app
                  with Watchlist and Follow beside it, thumbs and the rest in
                  the menu. */}
              {v2 && details.imdb_id && (() => {
                const imdb = details.imdb_id!;
                const aioKind: 'movie' | 'series' = effectiveType === 'movie' ? 'movie' : 'series';
                const here = householdOn.filter((i) => i.showId === effectiveId);
                const lead = here[0];
                const leadApp: TitleApp | null = lead ? (lead.providerType === 'nuvio' ? 'nuvio' : 'stremio') : null;
                const app: TitleApp = sessionApp ?? leadApp ?? rememberedTitleApp ?? 'stremio';
                const ep = lead?.nextEpisode || lead?.lastWatched || null;
                const epText = ep ? `S${ep.season} E${ep.episode}` : '';
                const label = lead
                  ? (effectiveType === 'series' && epText ? `${lead.resume === false ? 'Continue with' : 'Resume'} ${epText}` : 'Resume')
                  : 'Open';
                const hrefs: Record<TitleApp, string> = {
                  stremio: lead && leadApp === 'stremio' && lead.appUrl ? lead.appUrl : buildStremioAppUrl(imdb, effectiveType),
                  nuvio: lead && leadApp === 'nuvio' && lead.appUrl ? lead.appUrl : buildNuvioAppUrl(imdb, effectiveType),
                };
                const viewers: TitleViewer[] = here.map((i) => {
                  const e = i.nextEpisode || i.lastWatched;
                  return {
                    name: i.username,
                    line: effectiveType === 'series' && e
                      ? `${i.resume === false ? 'is up to' : 'is on'} S${e.season} E${e.episode}`
                      : 'is partway through',
                  };
                });
                const menu: V2MenuItem[] = [];
                if (enableWatchedIndicators && selfWatched !== null) {
                  menu.push({ label: selfWatched ? 'Mark not watched' : 'Mark watched', icon: TITLE_MENU_ICONS.watched, disabled: selfWatchedBusy, onClick: toggleSelfWatched });
                }
                menu.push({ label: 'Add to a catalog', icon: TITLE_MENU_ICONS.catalog, onClick: () => setCatalogOpen((v) => !v) });
                menu.push({
                  label: 'Share',
                  icon: TITLE_MENU_ICONS.share,
                  onClick: async () => {
                    const url = `https://www.imdb.com/title/${imdb}`;
                    const name = details.title || effectiveFallbackTitle;
                    try {
                      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') { await navigator.share({ title: name, url }); return; }
                    } catch { /* cancelled or unavailable: copy it instead */ }
                    if (await copyToClipboard(url)) toast.success('Link copied');
                    else toast.error('Could not copy the link');
                  },
                });
                menu.push({
                  label: 'Not interested',
                  icon: TITLE_MENU_ICONS.notInterested,
                  onClick: async () => {
                    try {
                      const hideId = effectiveId;
                      await api.markNotInterested(hideId, effectiveType, details?.title || effectiveFallbackTitle || undefined, details?.poster || effectiveFallbackPoster || null);
                      toast.success('Got it', {
                        line: 'This won’t be suggested again.',
                        duration: 8000,
                        actions: [{
                          label: 'Undo',
                          onClick: () => {
                            api.unmarkNotInterested(hideId)
                              .catch((e) => toast.error(e instanceof Error ? e.message : 'Couldn’t bring it back'));
                          },
                        }],
                      });
                    } catch (e) {
                      toast.error(e instanceof Error ? e.message : 'Could not save that');
                    }
                  },
                });
                return (
                  <>
                    <TitleWatching viewers={viewers} />
                    <TitleActions
                      app={app}
                      onPickApp={(a) => {
                        setSessionApp(a);
                        setRememberedTitleApp(a);
                        try { localStorage.setItem('slicksync-title-app', a); } catch { /* not remembered */ }
                      }}
                      label={label}
                      hrefs={hrefs}
                      watchlist={enableWatchlist ? { on: inWatchlist, busy: watchlistBusy, onClick: toggleWatchlist } : undefined}
                      follow={effectiveType === 'series' ? {
                        label: !followRow ? 'Follow' : (followRow.muted ? 'Muted' : 'Following'),
                        on: !!followRow && !followRow.muted,
                        busy: followBusy,
                        title: !followRow
                          ? 'Follow - hear when this is renewed, canceled or dated'
                          : followRow.muted ? 'Alerts muted - tap to turn them back on' : 'Following - tap to mute',
                        onClick: toggleFollow,
                      } : undefined}
                      reactions={enableReactions ? { value: reaction, busy: reactionBusy, onToggle: toggleReaction } : undefined}
                      isNarrow={isNarrow}
                      menu={menu}
                      extra={<OpenWithButton imdbId={imdb} type={aioKind} />}
                    />
                    {catalogOpen && (
                      <div data-mh-root="" className="rounded-xl p-2 border border-default" style={{ background: 'var(--color-surface-hover)' }}>
                        <CatalogPickerMenu item={{ id: effectiveId, type: effectiveType, name: effectiveFallbackTitle, poster: effectiveFallbackPoster || null }} />
                      </div>
                    )}
                  </>
                );
              })()}

              {/* Anime extras: the next-episode countdown AniList publishes
                  exact air times for (better than a vague date), and the
                  franchise's real watch order - the thing people otherwise
                  go and google a chart for. Only ever present when AniList
                  matched an animated series. */}
              {anime && (anime.nextEpisode || (animeOrder?.mainLine?.length ?? 0) > 1) && (
                <div className="rounded-xl p-3" style={{ background: 'var(--color-surface-hover)' }}>
                  {anime.nextEpisode && (
                    <p className="text-sm text-default">
                      <span className="font-medium">Episode {anime.nextEpisode.episode}</span>
                      <span className="text-muted"> airs in {anime.nextEpisode.label}</span>
                    </p>
                  )}
                  {(animeOrder?.mainLine?.length ?? 0) > 1 && (
                    <div className={anime.nextEpisode ? 'mt-2' : ''}>
                      <p className="text-[10px] font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--color-text-muted)' }}>Watch order</p>
                      <ol className="space-y-0.5">
                        {animeOrder!.mainLine.map((entry, i) => (
                          <li key={entry.anilistId} className="text-xs text-muted">
                            <span className="text-default">{i + 1}. {entry.name}</span>
                            {entry.episodes ? ` · ${entry.episodes} eps` : ''}{entry.year ? ` · ${entry.year}` : ''}
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              )}

              {enableWatchProviders && details.watchProviders && details.watchProviders.providers.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-muted">Also streaming on</span>
                  {details.watchProviders.providers.map((p) => (
                    <a
                      key={p.name}
                      href={details.watchProviders!.link || undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={p.name}
                      className="flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full border transition-colors hover:border-primary"
                      style={{ borderColor: 'var(--color-surface-border)', background: 'var(--color-surface-hover)' }}
                    >
                      {p.logo ? (
                        <img src={p.logo} alt="" className="w-5 h-5 rounded-full" />
                      ) : null}
                      <span className="text-xs font-medium text-default">{p.name}</span>
                    </a>
                  ))}
                </div>
              )}

              {/* Neither link can "detect and fall back" if the target app
                  isn't installed/registered - a plain native <a href>, same
                  as Continue Watching's card, since JS-driven interception
                  of this exact kind of click has broken it before. Offered
                  as two plain options rather than picking one, since this
                  modal isn't tied to a specific managed user/provider the
                  way Continue Watching is. */}
              {/* Same fixed, theme-independent colors as each provider's
                  identity Badge elsewhere (Users page, next to "Synced") -
                  purple for Stremio, blue/orange for Nuvio - rather than the
                  generic accent color, so these read as "this specific
                  provider" the same way the badges already do. */}
              {!v2 && details.imdb_id && (() => {
                // sm:w-auto justify-center on each control - the mobile
                // grid below (2 columns) needs every cell's control to fill
                // its cell to actually read as a 2x2 grid rather than 4
                // left-aligned buttons in narrow cells; sm:contents/w-auto
                // hands width back to flex-wrap's own auto-sizing at the
                // desktop breakpoint where the old single-row layout stays.
                // Secondary actions are icon-only. Six labelled buttons wrapped
                // onto two rows and read as clutter (user feedback); the two
                // "open it" actions are the real call to action, so those keep
                // their labels and everything else becomes a compact toggle
                // with a tooltip and an obvious on-state.
                // `label` is optional, and Follow uses it on purpose: an
                // unlabelled bell in a row of icons is indistinguishable from
                // a notifications toggle, and the feature may as well not
                // exist if nobody can tell what it does.
                const iconBtn = (opts: {
                  onClick: () => void; busy?: boolean; on?: boolean;
                  tint: string; title: string; icon: React.ReactNode; label?: string;
                }) => (
                  <button
                    type="button"
                    onClick={opts.onClick}
                    disabled={opts.busy}
                    title={opts.title}
                    aria-label={opts.title}
                    aria-pressed={opts.on}
                    data-fx-mark=""
                    className={`flex items-center justify-center gap-1.5 ${opts.label ? 'px-3' : 'w-10'} h-10 rounded-lg transition-colors shrink-0 ${opts.on ? 'ibtn-tint-on' : 'ibtn-tint-off'} ${opts.busy ? 'opacity-60 cursor-wait' : ''}`}
                    style={{ '--tint': opts.tint } as React.CSSProperties}
                  >
                    {opts.icon}
                    {opts.label && <span className="text-sm font-medium">{opts.label}</span>}
                  </button>
                );

                const watchlistBtn = enableWatchlist && iconBtn({
                  onClick: toggleWatchlist,
                  busy: watchlistBusy,
                  on: inWatchlist,
                  tint: 'var(--color-primary)',
                  title: inWatchlist ? 'In your Watchlist - tap to remove' : 'Add to Watchlist',
                  icon: inWatchlist ? <BookmarkSolidIcon className="w-5 h-5" /> : <BookmarkOutlineIcon className="w-5 h-5" />,
                });

                const watchedBtn = enableWatchedIndicators && selfWatched !== null && iconBtn({
                  onClick: toggleSelfWatched,
                  busy: selfWatchedBusy,
                  on: selfWatched,
                  tint: 'var(--color-success)',
                  title: selfWatched
                    ? 'Watched - tap to mark unwatched (the underlying history is kept)'
                    : 'Mark as watched for the household',
                  icon: <CheckCircleIcon className="w-5 h-5" />,
                });

                const followBtn = effectiveType === 'series' && iconBtn({
                  onClick: toggleFollow,
                  busy: followBusy,
                  on: !!followRow && !followRow.muted,
                  tint: 'var(--color-primary)',
                  title: !followRow
                    ? 'Follow - hear when this is renewed, canceled or dated'
                    : followRow.muted ? 'Alerts muted - tap to turn them back on' : 'Following - tap to mute',
                  icon: <BellIcon className="w-5 h-5" />,
                  label: !followRow ? 'Follow' : (followRow.muted ? 'Muted' : 'Following'),
                });

                const stremioBtn = (
                  <a
                    href={buildStremioAppUrl(details.imdb_id, effectiveType)}
                    tabIndex={isTV ? -1 : undefined}
                    className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors w-full sm:w-auto"
                    style={{
                      background: 'rgba(167, 139, 250, 0.15)',
                      color: 'rgb(196, 181, 253)',
                      border: '1px solid rgba(167, 139, 250, 0.25)',
                    }}
                  >
                    {/* Fixed-width block on a phone, centred in the full-width
                        button, so every app button's play icon lines up. */}
                    <span className="inline-flex items-center gap-1.5 w-[11rem] sm:w-auto"><PlayIcon className="w-4 h-4 shrink-0" />Open in Stremio</span>
                  </a>
                );
                const nuvioBtn = (
                  <a
                    href={buildNuvioAppUrl(details.imdb_id, effectiveType)}
                    tabIndex={isTV ? -1 : undefined}
                    className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors w-full sm:w-auto"
                    style={{
                      // Blue/orange Nuvio identity split by a `/` diagonal
                      // (see Badge.tsx's 'nuvio' variant for the same treatment).
                      background: 'linear-gradient(115deg, rgba(56, 89, 158, 0.22) 0%, rgba(56, 89, 158, 0.22) 50%, rgba(255, 152, 0, 0.10) 50%, rgba(255, 152, 0, 0.10) 100%)',
                      color: 'rgb(186, 208, 240)',
                      border: '1px solid rgba(255, 152, 0, 0.18)',
                    }}
                  >
                    <span className="inline-flex items-center gap-1.5 w-[11rem] sm:w-auto"><PlayIcon className="w-4 h-4 shrink-0" />Open in Nuvio</span>
                  </a>
                );

                // AIOStreams: B2's soft lavender-to-indigo, "AIO" in white.
                // One server opens straight away; more than one asks which.
                const aioType: 'movie' | 'series' = effectiveType === 'movie' ? 'movie' : 'series';
                const aioLinks = aioServers
                  .map((srv) => ({ ...srv, url: buildAioStreamsAppUrl(srv.address, details.imdb_id!, aioType) }))
                  .filter((srv): srv is { address: string; people: string[]; url: string } => !!srv.url);
                const aioStyle = {
                  background: 'linear-gradient(110deg, rgba(212, 208, 255, 0.13), rgba(124, 111, 240, 0.22))',
                  color: 'rgb(212, 208, 255)',
                  border: '1px solid rgba(159, 146, 255, 0.25)',
                };
                const aioLabel = (
                  <>
                    <PlayIcon className="w-4 h-4" />
                    <span className="whitespace-nowrap">{'Open in '}<span style={{ color: '#ffffff', fontWeight: 600 }}>AIO</span>Streams</span>
                  </>
                );
                const aioClass = 'flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors w-full sm:w-auto';
                const aioBtn = aioLinks.length === 0 ? null : aioLinks.length === 1 ? (
                  <a href={aioLinks[0].url} onClick={() => watchAio(aioLinks[0].url)} tabIndex={isTV ? -1 : undefined} className={aioClass} style={aioStyle}>{aioLabel}</a>
                ) : (
                  <div className="relative w-full sm:w-auto">
                    <button type="button" onClick={() => setAioPickerOpen((o) => !o)} aria-expanded={aioPickerOpen} className={aioClass} style={aioStyle}>{aioLabel}</button>
                    {aioPickerOpen && (
                      <>
                        <div className="fixed inset-0 z-40" onClick={() => setAioPickerOpen(false)} />
                        <div data-mh-root="" className="absolute left-0 sm:left-auto sm:right-0 mt-2 w-72 max-w-[calc(100vw-2rem)] z-50 rounded-xl bg-surface border border-default shadow-xl p-2">
                          <p className="text-sm font-semibold text-default px-1.5 pb-1">Open in AIOStreams on…</p>
                          {aioLinks.map((srv) => (
                            <a key={srv.address} href={srv.url} onClick={() => { setAioPickerOpen(false); watchAio(srv.url); }} className="flex items-center gap-2.5 px-2 py-2 rounded-lg hover:bg-surface-hover">
                              <span className="flex-1 min-w-0">
                                <span className="block text-sm text-default truncate">{srv.people.join(', ') || 'AIOStreams'}</span>
                                <span className="block text-xs text-muted truncate">{srv.address.replace(/^https?:\/\//, '')}</span>
                              </span>
                            </a>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                );

                // TV mode: Norigin owns keyboard focus/activation itself
                // (it doesn't ride native DOM Tab order or native Enter-on-
                // link behavior) - so each control needs an explicit
                // onEnterPress that does what the click/native nav would
                // have done. tabIndex={-1} above keeps a stray native Tab
                // press from also landing on the underlying <a> and
                // double-handling the same keystroke.
                if (isTV) {
                  return (
                    <div className="flex flex-wrap gap-2 items-center">
                      {enableWatchlist && (
                        <TVFocusable onEnterPress={toggleWatchlist}>{watchlistBtn}</TVFocusable>
                      )}
                      {enableWatchedIndicators && selfWatched !== null && (
                        <TVFocusable onEnterPress={toggleSelfWatched}>{watchedBtn}</TVFocusable>
                      )}
                      {followBtn && (
                        <TVFocusable onEnterPress={toggleFollow}>{followBtn}</TVFocusable>
                      )}
                      <TVFocusable onEnterPress={() => { window.location.href = buildStremioAppUrl(details.imdb_id!, effectiveType); }}>
                        {stremioBtn}
                      </TVFocusable>
                      <TVFocusable onEnterPress={() => { window.location.href = buildNuvioAppUrl(details.imdb_id!, effectiveType); }}>
                        {nuvioBtn}
                      </TVFocusable>
                      {aioLinks.length === 1 && (
                        <TVFocusable onEnterPress={() => { watchAio(aioLinks[0].url); window.location.href = aioLinks[0].url; }}>
                          {aioBtn}
                        </TVFocusable>
                      )}
                      {/* Play on a device, when a Jellyfin app is open on one. */}
                      <OpenWithButton imdbId={details.imdb_id!} type={aioType} isTV />
                      {aioNoteShown && <AppOpenNote onClose={hideAioNote} isTV />}
                    </div>
                  );
                }

                return (
                  // One row: the two "open it" actions carry labels because
                  // they are what this modal is for, and the rest sit beside
                  // them as icons. Previously all six were labelled buttons
                  // that wrapped onto two lines on any normal width.
                  <div className="flex items-center gap-2 flex-wrap">
                    {stremioBtn}
                    {nuvioBtn}
                    {/* Jellyfin, AIOStreams or AIOMetadata people here: open it
                        in the app this device picked (components/ui/OpenWithButton). */}
                    <OpenWithButton imdbId={details.imdb_id!} type={aioType} />
                    <span className="hidden sm:block w-px h-6 mx-0.5" style={{ background: 'var(--color-surface-border)' }} />
                    <div className="flex items-center gap-1.5">
                      {followBtn}
                      {/* On a phone + Catalog is a pill after the ratings instead. */}
                      <div className="hidden sm:block">
                        <AddToListButton
                          item={{ id: effectiveId, type: effectiveType, name: effectiveFallbackTitle, poster: effectiveFallbackPoster || null }}
                          compact
                        />
                      </div>
                    </div>
                  </div>
                );
              })()}

              {details.genres && details.genres.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {details.genres.map((genre) => (
                    <Badge key={genre} variant="default" size="md">{genre}</Badge>
                  ))}
                </div>
              )}

              {overview && (
                <p className="text-base leading-relaxed text-default">{overview}</p>
              )}

              {details.director && details.director.length > 0 && (
                <p className="text-base">
                  <span className="text-muted">Director: </span>
                  <span className="text-default">{details.director.join(', ')}</span>
                </p>
              )}

              {/* Seasons and episodes. Series only, collapsed by default, and
                  the list is only fetched on expand - see loadSeasons. */}
              {effectiveType === 'series' && (
                <div className={v2 ? TITLE_FOLD_RULE : 'rounded-xl'} style={v2 ? undefined : { background: 'var(--color-surface-hover)' }}>
                  {v2 && (
                    <TitleFoldHeader
                      title="Seasons and episodes"
                      note={seasons && seasons.length > 0 ? `${seasons.length} season${seasons.length === 1 ? '' : 's'} · ${seasons.reduce((n, x) => n + x.episodes.length, 0)} episodes` : undefined}
                      open={seasonsOpen}
                      onToggle={loadSeasons}
                    />
                  )}
                  {!v2 && (() => {
                    // A remote stop on a TV, like the window's other folds.
                    const header = (
                      <button
                        type="button"
                        onClick={loadSeasons}
                        className="w-full flex items-center justify-between gap-3 p-3 text-left"
                      >
                        <span className="text-sm font-medium text-default">
                          Seasons &amp; episodes
                          {seasons && seasons.length > 0 && (
                            <span className="text-xs text-muted font-normal"> · {seasons.length} season{seasons.length === 1 ? '' : 's'}</span>
                          )}
                        </span>
                        <ChevronDownIcon className={`w-4 h-4 shrink-0 transition-transform ${seasonsOpen ? 'rotate-180' : ''}`} style={{ color: 'var(--color-text-muted)' }} />
                      </button>
                    );
                    // Down goes to the season's pill: the remote scores by
                    // centers, so on its own it skips the pills on the left
                    // for the first full-width tile.
                    const down = (direction: string) => {
                      if (direction !== 'down' || !seasonsOpen || !seasons?.length || activeSeason == null) return true;
                      try { setFocus(`ep-season-${activeSeason}`); } catch {}
                      return false;
                    };
                    return isTV ? <TVFocusable onEnterPress={loadSeasons} onArrowPress={down} className="block w-full">{header}</TVFocusable> : header;
                  })()}

                  {seasonsOpen && (
                    <div className="px-3 pb-3">
                      {seasonsLoading && <p className="text-xs text-muted py-2">Loading episodes…</p>}
                      {!seasonsLoading && seasons && seasons.length === 0 && (
                        <p className="text-xs text-muted py-2">No episode list is available for this title.</p>
                      )}
                      {!seasonsLoading && seasons && seasons.length > 0 && (
                        <>
                          <ScrollRow className="flex gap-1.5 pb-2">
                            {seasons.map((s) => {
                              const pill = (
                                <button
                                  key={s.season}
                                  type="button"
                                  onClick={() => setActiveSeason(s.season)}
                                  className={`px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap ${activeSeason === s.season ? 'bg-primary-solid text-white' : 'text-muted bg-surface'}`}
                                >
                                  Season {s.season}
                                  {s.watchedCount > 0 && (
                                    <span className={activeSeason === s.season ? 'opacity-80' : 'opacity-60'}> · {s.watchedCount}/{s.episodes.length}</span>
                                  )}
                                </button>
                              );
                              return isTV ? <TVFocusable key={s.season} focusKey={`ep-season-${s.season}`} onEnterPress={() => setActiveSeason(s.season)} className="shrink-0">{pill}</TVFocusable> : pill;
                            })}
                          </ScrollRow>
                          {(() => {
                            const cur = seasons.find((s) => s.season === activeSeason);
                            if (!cur || !details.imdb_id) return null;
                            // v2 opens the one app its main button uses; the original
                            // design offers both, like its Open in buttons.
                            const lead = householdOn.find((i) => i.showId === effectiveId);
                            const leadApp = lead ? (lead.providerType === 'nuvio' ? 'nuvio' : 'stremio') : null;
                            const one = sessionApp ?? leadApp ?? rememberedTitleApp ?? 'stremio';
                            return (
                              <EpisodeTiles
                                key={cur.season}
                                imdbId={details.imdb_id}
                                season={cur.season}
                                episodes={cur.episodes}
                                runtime={seasonRuntime}
                                resume={seasonResume}
                                started={!!seasonResume || seasons.some((s) => s.watchedCount > 0)}
                                apps={v2 ? [one] : ['stremio', 'nuvio']}
                                isTV={isTV}
                                aboveFocusKey={`ep-season-${cur.season}`}
                                onMark={canMarkEpisodes ? (list, watched) => { void markEpisodes(cur.season, list, watched); } : undefined}
                              />
                            );
                          })()}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Spoiler guard. Collapsed it is a single inline control, not
                  a full-width bar holding two words and a lot of nothing -
                  it only takes real space once it is actually opened. */}
              {effectiveType === 'series' && enableWatchTogether && (
                <div className={v2 ? TITLE_FOLD_RULE : (wtOpen ? 'rounded-xl border border-default bg-surface-hover/40' : '')}>
                  {v2 && (
                    <TitleFoldHeader
                      title="Spoiler guard"
                      icon={<ShieldCheckIcon className={`w-4 h-4 shrink-0 ${wtHasPact ? 'text-primary' : 'text-muted'}`} />}
                      note={wtHasPact
                        ? `${wtSelected.size} people${wtFrontier ? ` · everyone is at S${wtFrontier.season}E${wtFrontier.episode}${wtWaitingOn.length ? ` (waiting on ${wtWaitingOn.join(', ')})` : ''}` : ' · not everyone has started yet'}`
                        : 'Set up'}
                      open={wtOpen}
                      onToggle={() => { setWtOpen((v) => !v); if (!wtOpen) loadWatchTogether(); }}
                    />
                  )}
                  {!v2 && <button
                    type="button"
                    onClick={() => { setWtOpen((v) => !v); if (!wtOpen) loadWatchTogether(); }}
                    className={wtOpen
                      ? 'w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left'
                      : 'inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-left transition-colors bg-surface-hover'}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <ShieldCheckIcon className={`w-4 h-4 shrink-0 ${wtHasPact ? 'text-primary' : 'text-muted'}`} />
                      <span className="text-sm font-medium text-default">Spoiler guard</span>
                      {wtHasPact && (
                        <span className="text-xs text-muted truncate">
                          {wtSelected.size} people
                          {wtFrontier
                            ? ` · everyone is at S${wtFrontier.season}E${wtFrontier.episode}${wtWaitingOn.length ? ` (waiting on ${wtWaitingOn.join(', ')})` : ''}`
                            : ' · not everyone has started yet'}
                        </span>
                      )}
                    </div>
                    <span className="text-xs text-muted shrink-0">{wtOpen ? 'Hide' : wtHasPact ? 'Edit' : 'Set up'}</span>
                  </button>}
                  {wtOpen && (
                    <div className="px-3 pb-3">
                      <p className="text-xs text-muted mb-2">
                        Pick who is watching this show together. When anyone starts an episode someone else here has not seen, the household gets told - by name.
                      </p>
                      {!wtLoaded ? (
                        <p className="text-xs text-subtle">Loading...</p>
                      ) : wtUsers.length < 2 ? (
                        <p className="text-xs text-subtle">The spoiler guard takes at least two users on this instance.</p>
                      ) : (
                        <>
                          <div className="flex flex-wrap gap-2 mb-3">
                            {wtUsers.map((u) => {
                              const on = wtSelected.has(u.id);
                              return (
                                <button
                                  key={u.id}
                                  type="button"
                                  onClick={() => setWtSelected((prev) => { const n = new Set(prev); if (n.has(u.id)) n.delete(u.id); else n.add(u.id); return n; })}
                                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors border ${on ? 'chip-solid-on' : 'chip-solid-off'}`}
                                >
                                  {u.username}
                                </button>
                              );
                            })}
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={wtBusy || wtSelected.size < 2}
                              onClick={saveWatchTogether}
                              className="px-3 py-1.5 rounded-lg text-xs font-medium transition-opacity disabled:opacity-40"
                              style={{ background: 'var(--color-primary)', color: 'var(--color-bg)' }}
                            >
                              {wtHasPact ? 'Update' : 'Turn on spoiler guard'}
                            </button>
                            {wtHasPact && (
                              <button
                                type="button"
                                disabled={wtBusy}
                                onClick={removeWatchTogether}
                                className="px-3 py-1.5 rounded-lg text-xs font-medium text-muted hover:text-default transition-colors"
                              >
                                Stop
                              </button>
                            )}
                            {wtSelected.size === 1 && (
                              <span className="text-xs text-subtle">Pick at least one more person</span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {details.cast && details.cast.length > 0 && (
                <div className={v2 ? TITLE_FOLD_RULE : undefined}>
                  {v2 ? (
                    <TitleFoldHeader title="Cast" note={String(details.cast.length)} open={castOpen} onToggle={() => setCastOpen((o) => !o)} />
                  ) : (
                    <p className="text-base text-muted mb-2">Cast</p>
                  )}
                  <div
                    ref={castRowRef}
                    onPointerDown={handleCastPointerDown}
                    onPointerMove={handleCastPointerMove}
                    onPointerUp={handleCastPointerUp}
                    // Room above and left of the photos: the row hides what
                    // overflows it, and the hover ring sits outside the photo.
                    className={`flex gap-4 overflow-x-auto pt-1.5 pl-1 pb-1 pr-6 -mt-1.5 -ml-1 no-scrollbar cursor-grab active:cursor-grabbing select-none${v2 && !castOpen ? ' hidden' : ''}`}
                  >
                    {details.cast.slice(0, 10).map((member) => {
                      const clickable = member.tmdbId != null && member.tmdbId !== '';
                      return (
                      <button
                        key={member.name}
                        type="button"
                        // Only a real click (not a drag) fires - the cast row's
                        // drag-scroll only captures the pointer after 5px of
                        // movement, so a stationary click still reaches here.
                        onClick={() => {
                          if (castHold.current.fired) { castHold.current.fired = false; return; }
                          if (clickable) openPerson(member);
                        }}
                        onPointerDown={(e) => {
                          if (!clickable) return;
                          const el = e.currentTarget;
                          castHoldStart(e, () => openCastMenu(member, el));
                        }}
                        onPointerMove={castHoldMove}
                        data-hold={clickable ? '450' : undefined}
                        onPointerUp={castHoldEnd}
                        onPointerCancel={castHoldEnd}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          // Android sends this for a held finger too; the timer may already have opened it.
                          if (clickable && !castHold.current.fired) openCastMenu(member, e.currentTarget);
                        }}
                        disabled={!clickable}
                        title={clickable ? `See ${member.name}'s other titles` : member.name}
                        className={`shrink-0 w-24 text-center ${clickable ? 'cursor-pointer group/cast' : 'cursor-default'}`}
                        // No text selection or callout on a held finger - that
                        // is the phone's Copy / Look Up bubble, not ours.
                        style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
                      >
                        {member.photo ? (
                          <img
                            src={member.photo}
                            alt={member.name}
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                            onDragStart={(e) => e.preventDefault()}
                            className={`w-20 h-20 rounded-full object-cover mx-auto bg-surface-hover pointer-events-none transition-transform ${clickable ? 'group-hover/cast:scale-105 group-hover/cast:ring-2 group-hover/cast:ring-primary' : ''}`}
                          />
                        ) : (
                          <div className="w-20 h-20 rounded-full mx-auto bg-surface-hover flex items-center justify-center text-muted text-xl font-medium">
                            {member.name.charAt(0)}
                          </div>
                        )}
                        <p
                          className={`mt-2 text-sm font-medium leading-tight ${clickable ? 'text-default group-hover/cast:text-primary transition-colors' : 'text-default'}`}
                          style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                          title={member.name}
                        >
                          {member.name}
                        </p>
                        {member.character && (
                          <p
                            className="text-xs text-subtle leading-tight"
                            style={{ display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                            title={member.character}
                          >
                            {member.character}
                          </p>
                        )}
                      </button>
                      );
                    })}
                  </div>

                  {/* Filmography deep-dive for a clicked cast member. Inline
                      under the Cast row so it reads as an expansion of it, not
                      a context switch. Clicking a title resolves its IMDb id
                      and re-drives the whole modal to that title (setOverrideItem),
                      same navigation "More Like This" uses. */}
                  {castMenu && (
                    <CastMenu
                      target={castMenu}
                      title={details?.title || effectiveFallbackTitle || null}
                      follow={personFollows[castMenu.tmdbId] || null}
                      titlesOpen={!!personView && String(personView.id) === castMenu.tmdbId}
                      onClose={closeCastMenu}
                      onSeeEverything={() => seeEverything(castMenu.tmdbId, castMenu.name)}
                      onShowHere={() => {
                        if (personView && String(personView.id) === castMenu.tmdbId) setPersonView(null);
                        else openPerson({ name: castMenu.name, tmdbId: castMenu.tmdbId }, true);
                      }}
                      onFollow={() => togglePersonFollow(castMenu.tmdbId, castMenu.name)}
                    />
                  )}
                  {personView && (
                    <div ref={personPanelRef} className={`mt-4 rounded-xl border border-default bg-surface-hover/40 p-3 scroll-mt-4${v2 && !castOpen ? ' hidden' : ''}`}>
                      <div className="flex items-center justify-between mb-2">
                        <p className="text-sm font-semibold text-default">
                          {personView.name}
                          <span className="text-muted font-normal"> — more titles</span>
                        </p>
                        <div className="flex items-center gap-2 shrink-0">
                          {/* Following a person had no way in at all before
                              this: the server accepted it, nothing in the app
                              asked for it. Here is where someone is already
                              looking at that person's work. */}
                          <button
                            type="button"
                            onClick={() => togglePersonFollow(String(personView.id), personView.name)}
                            disabled={personFollowBusy === String(personView.id)}
                            title={!personFollows[String(personView.id)]
                              ? `Follow ${personView.name} - hear when they have something new out`
                              : personFollows[String(personView.id)].muted
                                ? 'Alerts muted - tap to turn them back on'
                                : 'Following - tap to mute'}
                            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${personFollows[String(personView.id)] && !personFollows[String(personView.id)].muted ? 'ibtn-tint-on' : 'ibtn-tint-off'}`}
                            style={{ '--tint': 'var(--color-primary)' } as React.CSSProperties}
                          >
                            <BellIcon className="w-3.5 h-3.5" />
                            {!personFollows[String(personView.id)]
                              ? 'Follow'
                              : personFollows[String(personView.id)].muted ? 'Muted' : 'Following'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setPersonView(null)}
                            className="text-xs text-muted hover:text-default transition-colors"
                          >
                            Close
                          </button>
                        </div>
                      </div>
                      {personView.loading ? (
                        <p className="text-sm text-muted py-4 text-center">Loading filmography…</p>
                      ) : personView.unavailable ? (
                        <p className="text-xs text-subtle py-3">
                          {personView.unavailable !== 'nokey'
                            ? 'Could not load this filmography just now. Tap the name again to retry.'
                            : personSide
                              ? 'Cast details need a TMDb key, which whoever runs SlickSync can add.'
                              : <>Cast details need a TMDb key. <button type="button" onClick={openTmdbKeySetting} className="font-semibold" style={{ color: 'var(--color-primary)' }}>Add one</button></>}
                        </p>
                      ) : personView.credits.length === 0 ? (
                        <p className="text-sm text-muted py-3">No other titles found.</p>
                      ) : (
                        <div
                          ref={creditsDrag.ref}
                          onPointerDown={creditsDrag.handlers.onPointerDown}
                          onPointerMove={creditsDrag.handlers.onPointerMove}
                          onPointerUp={creditsDrag.handlers.onPointerUp}
                          onPointerLeave={creditsDrag.handlers.onPointerLeave}
                          className="flex gap-3 overflow-x-auto pb-1 no-scrollbar cursor-grab active:cursor-grabbing select-none"
                        >
                          {personView.credits.map((c) => (
                            <button
                              key={`${c.mediaType}-${c.tmdbId}`}
                              type="button"
                              onClick={() => openCredit(c)}
                              title={`${c.title}${c.role ? ` · ${c.role}` : ''}`}
                              className="shrink-0 w-20 text-left group/cred"
                            >
                              <div className="aspect-[2/3] rounded-lg overflow-hidden bg-surface border border-default">
                                {c.poster ? (
                                  <img src={c.poster} alt={c.title} loading="lazy" decoding="async" draggable={false} className="w-full h-full object-cover transition-transform group-hover/cred:scale-105" />
                                ) : (
                                  <div className="w-full h-full flex items-center justify-center text-muted text-xs p-1 text-center">{c.title}</div>
                                )}
                              </div>
                              <p className="mt-1 text-[11px] font-medium text-default leading-tight line-clamp-2 group-hover/cred:text-primary transition-colors">{c.title}</p>
                              {c.year && <p className="text-[10px] text-subtle">{c.year}</p>}
                            </button>
                          ))}
                        </div>
                      )}
                      {!personView.loading && !personView.unavailable && (
                        <button
                          type="button"
                          onClick={() => seeEverything(personView.id, personView.name)}
                          className="mt-2.5 text-sm font-semibold transition-opacity hover:opacity-80"
                          style={{ color: 'color-mix(in srgb, var(--color-primary) 45%, #ffffff)' }}
                        >
                          See more about {personView.name} →
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {details.awards && (
                <p className="text-sm text-muted flex items-start gap-1.5">
                  <FilmIcon className="w-5 h-5 shrink-0 mt-0.5" />
                  {details.awards}
                </p>
              )}

              {details.boxOffice && (
                <p className="text-sm text-muted flex items-start gap-1.5">
                  <span className="w-5 h-5 shrink-0 mt-0.5 flex items-center justify-center" aria-hidden>💰</span>
                  Box office: {details.boxOffice}
                </p>
              )}

              {/* TMDb "belongs_to_collection" grouping - e.g. Dune (2021) ->
                  "Part of the Dune Collection" -> the other films in it,
                  each clickable via the same setOverrideItem navigation
                  "More Like This" already uses to swap the modal's content
                  in place. Movies only; null entirely for TV or a movie
                  not part of one, so this section just doesn't render. */}
              {details.collection && details.collection.parts.length > 0 && (
                <div>
                  {(() => {
                    const toggleLabel = (
                      <span className="flex items-center justify-between w-full py-1 text-base text-muted hover:text-default transition-colors">
                        <span className="flex items-center gap-2">
                          Part of the {details.collection.name}
                          {(() => {
                            // Membership = this title + the other parts; the
                            // completion count is the collection's entire
                            // reason to exist as a stat.
                            const others = details.collection.parts;
                            const watchedOthers = others.filter((pt) => partsWatched[pt.id]).length;
                            const watchedTotal = watchedOthers + (selfWatched ? 1 : 0);
                            const total = others.length + 1;
                            const done = watchedTotal >= total;
                            return (
                              <span className={`text-xs ${done ? 'text-success' : ''}`}>
                                {done ? 'saga complete' : `watched ${watchedTotal} of ${total}`}
                              </span>
                            );
                          })()}
                        </span>
                        <ChevronDownIcon className={`w-4 h-4 transition-transform ${collectionExpanded ? 'rotate-180' : ''}`} />
                      </span>
                    );
                    const onToggle = () => setCollectionExpanded((v) => !v);
                    return isTV ? (
                      <TVFocusable onEnterPress={onToggle} className="block w-full">
                        {toggleLabel}
                      </TVFocusable>
                    ) : (
                      <button type="button" onClick={onToggle} className="block w-full">
                        {toggleLabel}
                      </button>
                    );
                  })()}
                  {collectionExpanded && (
                    <div
                      ref={collectionRowRef}
                      onPointerDown={handleCollectionPointerDown}
                      onPointerMove={handleCollectionPointerMove}
                      onPointerUp={handleCollectionPointerUp}
                      className="flex gap-3 overflow-x-auto pb-1 pr-6 mt-2 no-scrollbar cursor-grab active:cursor-grabbing select-none"
                    >
                      {details.collection.parts.map((part) => {
                        const goToPart = () => setOverrideItem({
                          id: part.id,
                          type: 'movie',
                          name: part.title,
                          poster: part.poster,
                          releaseInfo: part.releaseYear || undefined,
                        });
                        return (
                          <button
                            key={part.id}
                            type="button"
                            onClick={goToPart}
                            className="shrink-0 w-28 text-left group tap-card"
                          >
                            <div className="w-28 h-40 rounded-lg overflow-hidden bg-surface-hover relative">
                              {partsWatched[part.id] && (
                                <span className="absolute top-1.5 right-1.5 z-10 w-5 h-5 rounded-full flex items-center justify-center" style={{ background: 'var(--color-success)' }}>
                                  <CheckIconMini className="w-3.5 h-3.5 text-white" />
                                </span>
                              )}
                              {part.poster ? (
                                <img
                                  src={part.poster}
                                  alt={part.title}
                                  loading="lazy"
                                  decoding="async"
                                  draggable={false}
                                  onDragStart={(e) => e.preventDefault()}
                                  className="w-full h-full object-cover pointer-events-none transition-transform group-hover:scale-105"
                                />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-muted">
                                  <FilmIcon className="w-8 h-8" />
                                </div>
                              )}
                            </div>
                            <p className="mt-1.5 text-sm font-medium text-default leading-tight group-hover:text-primary transition-colors line-clamp-2">
                              {part.title}
                            </p>
                            {part.releaseYear && <p className="text-xs text-subtle">{part.releaseYear}</p>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* SlickTrax "More Like This" - a disclosure, collapsed by
                  default, rather than an always-open poster row that made
                  this the tallest section in the whole popup regardless of
                  whether anyone wanted it. Hidden entirely once loaded if
                  the /similar route came back empty (a title Cinemeta has no
                  genre data for, on top of nobody in the household having
                  watched it) - no point showing a toggle for nothing.
                  hasRealSignal swaps the label - real household affinity is
                  a stronger, more specific claim than the generic
                  genre-backfill copy. */}
              {(similarLoading || similarItems.length > 0) && (
                <div>
                  {(() => {
                    const toggleLabel = (
                      <span className="flex items-center justify-between w-full py-1 text-base text-muted hover:text-default transition-colors">
                        <span className="flex items-center gap-2">
                          {similarHasRealSignal ? "Because you're into titles like this" : 'More Like This'}
                          {!similarLoading && (
                            <span className="text-xs text-subtle">({similarItems.length})</span>
                          )}
                        </span>
                        {similarLoading ? (
                          <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
                        ) : (
                          <ChevronDownIcon className={`w-4 h-4 transition-transform ${similarExpanded ? 'rotate-180' : ''}`} />
                        )}
                      </span>
                    );
                    const onToggle = () => { if (!similarLoading) setSimilarExpanded((v) => !v); };
                    return isTV ? (
                      <TVFocusable onEnterPress={onToggle} className="block w-full">
                        {toggleLabel}
                      </TVFocusable>
                    ) : (
                      <button type="button" onClick={onToggle} disabled={similarLoading} className="block w-full">
                        {toggleLabel}
                      </button>
                    );
                  })()}
                  {similarExpanded && !similarLoading && (
                    <div
                      ref={similarRowRef}
                      onPointerDown={handleSimilarPointerDown}
                      onPointerMove={handleSimilarPointerMove}
                      onPointerUp={handleSimilarPointerUp}
                      className="flex gap-3 overflow-x-auto pb-1 pr-6 mt-2 no-scrollbar cursor-grab active:cursor-grabbing select-none"
                    >
                      {similarItems.map((item) => {
                        const goToItem = () => setOverrideItem({
                          id: item.id,
                          type: item.type,
                          name: item.name,
                          poster: item.poster,
                          imdbRating: item.imdbRating,
                          releaseInfo: item.releaseInfo,
                        });
                        const card = (
                          <button
                            type="button"
                            onClick={goToItem}
                            tabIndex={isTV ? -1 : undefined}
                            className="shrink-0 w-28 text-left group tap-card"
                          >
                            <div className="w-28 h-40 rounded-lg overflow-hidden bg-surface-hover">
                              {item.poster ? (
                                <img
                                  src={posterUrl(item, rpdbEnabled)}
                                  alt={item.name}
                                  loading="lazy"
                                  decoding="async"
                                  draggable={false}
                                  onDragStart={(e) => e.preventDefault()}
                                  className="w-full h-full object-cover pointer-events-none transition-transform group-hover:scale-105"
                                />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-muted">
                                  <FilmIcon className="w-8 h-8" />
                                </div>
                              )}
                            </div>
                            <p
                              className="mt-1.5 text-sm font-medium text-default leading-tight group-hover:text-primary transition-colors"
                              style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                              title={item.name}
                            >
                              {item.name}
                            </p>
                          </button>
                        );
                        return isTV ? (
                          <TVFocusable key={item.id} onEnterPress={goToItem}>{card}</TVFocusable>
                        ) : (
                          <Fragment key={item.id}>{card}</Fragment>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {/* While the details load the window keeps its full height: without this
          it opened short, sat there until they arrived, then jumped to full size. */}
      {isLoading && <div aria-hidden="true" style={{ height: '100dvh' }} />}
      </TVScope>
    </Modal>
  );
}
