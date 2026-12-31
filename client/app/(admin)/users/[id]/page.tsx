'use client';

import { LoadError } from '@/components/ui/LoadState';
import { pageColumn } from '@/lib/pageColumn';
import { useColumnPages } from '@/lib/arrange';
import { Fragment, useState, useCallback, memo, useMemo, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useParams, useRouter } from 'next/navigation';
import { api, Addon, StremioAddon, MergeCandidate, MergePreview, MergeInfo, User, type MetricsData } from '@/lib/api';
import { startAdaptivePoll } from '@/lib/adaptivePoll';
import { pausedAge, pausedLine, watchedUntil } from '@/lib/playbackFreshness';
import { copyToClipboard } from '@/lib/clipboard';
import { useTheme } from '@/lib/theme';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { Header, Breadcrumbs } from '@/components/layout/Header';
import { NebulaPageHeading } from '@/components/layout/NebulaTopbar';
import { PeopleNav } from '@/components/user/PeopleNav';
import { useLayoutMode } from '@/lib/layout-mode';
import { usePageArrangement, usePageDesign } from '@/lib/arrange';
import { showPersonDeletedWithUndo } from '@/components/ui/undoToast';
import { ArrangeBar, ArrangeButton, ArrangePanel, ArrangeSection, HiddenTray } from '@/components/ui/Arrange';
import { V2DetailHead, V2MoreMenu, V2Numbers, V2ToolTile, V2Box, V2Tiles, type V2MenuItem } from '@/components/v2/V2Detail';
import { V2Button, V2Status, type V2Tone } from '@/components/v2/V2Bits';
import { PlayingLine } from '@/components/user/PlayingLine';
import { usePersonPlaying } from '@/lib/useNowPlayingCounts';
import { sameOr, useNowPlayingRefresh } from '@/lib/useNowPlayingRefresh';
import { useSharedNowText } from '@/lib/useSharedNow';
import { PillTool, CopyHistoryTool, TitleRows } from '@/components/v2/PersonV2';
import { Button, Card, StatCard, Avatar, Badge, StatusBadge, Modal, ConfirmModal, ColorPicker, DateTimePicker, InlineEdit, ToggleSwitch, Select, SyncBadge, Input, VersionBadge, ResourceBadge, UserAvatar } from '@/components/ui';
import { SyncPreviewDialog } from '@/components/ui/SyncPreviewDialog';
import { AvatarPickerModal } from '@/components/modals/AvatarPickerModal';
import { CreateUserModal } from '@/components/modals/CreateUserModal';
import { providerLabel, providerBadgeVariant, hasAddonList, displayEmail, isJellyfin } from '@/lib/providers';
import { SignInTvButton } from '@/components/jellyfin/SignInTvButton';
import { JellyfinDevicesButton } from '@/components/jellyfin/JellyfinDevicesButton';
import { MarkPlayedRow } from '@/components/jellyfin/MarkPlayedRow';
import { AioRotateKeysRow } from '@/components/jellyfin/AioRotateKeysRow';
import { AioStreamsButton } from '@/components/jellyfin/AioStreamsButton';
import { SyncHistoryButton, syncHistoryAccount } from '@/components/user/SyncHistoryButton';
import { HistoryImportFlow, type HistoryImportFlowHandle } from '@/components/user/HistoryImportFlow';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { setFocus, doesFocusableExist } from '@noriginmedia/norigin-spatial-navigation';
import { TVLink } from '@/components/tv/TVLink';
import { LimitsButton } from '@/components/user/LimitsButton';
import { SignInNuvioTvButton } from '@/components/nuvio/SignInNuvioTvButton';
import { NuvioServersTile } from '@/components/nuvio/NuvioServersTile';
import { HouseholdServersTile } from '@/components/jellyfin/HouseholdServersTile';
import { CopyHistoryTile } from '@/components/user/CopyHistoryTile';
import { SignInOfferBanner } from '@/components/user/SignInOfferBanner';
import { CatchUpButton } from '@/components/user/CatchUpButton';
import { ProfileOwnerPill } from '@/components/user/ProfileOwnerPill';
import { PageSection, StaggerContainer, StaggerItem } from '@/components/layout/PageContainer';
import { toast } from '@/components/ui/Toast';
import { Glide } from '@/components/ui/Glide';
import { fxCollapseRow, fxOn } from '@/lib/effects';
import { mergeWithRemoved } from '@/lib/motionRules';
import { WatchStateRow } from '@/components/user/WatchStateRow';
import { TraxRowsEditor } from '@/components/user/TraxRowsEditor';
import { TraxFollowCatalogsRow } from '@/components/user/TraxFollowCatalogsRow';
import { TraxHideWatchedRow } from '@/components/user/TraxHideWatchedRow';
import {
  ArrowLeftIcon,
  ArrowPathIcon,
  PencilIcon,
  TrashIcon,
  UsersIcon,
  ClockIcon,
  FireIcon,
  ChartBarIcon,
  FilmIcon,
  TvIcon,
  CalendarIcon,
  PlayIcon,
  BoltIcon,
  XMarkIcon,
  PuzzlePieceIcon,
  EyeIcon,
  EyeSlashIcon,
  ShieldCheckIcon,
  Bars3Icon,
  CheckCircleIcon,
  ArrowDownTrayIcon,
  ArrowUpTrayIcon,
  FolderIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  ChevronDownIcon,
  ServerStackIcon,
  Cog6ToothIcon,
  UserCircleIcon,
  ArrowsRightLeftIcon,
} from '@heroicons/react/24/outline';
import { DragEndEvent } from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import { DraggableList } from '@/components/ui/DragSortable';
import { addDays, format } from 'date-fns';
import dynamic from 'next/dynamic';
import { ScrollRow } from '@/components/ui/ScrollRow';
import { MEMBERSHIP_PICKS } from '@/lib/membershipPicks';
import { CHART_TOOLTIP_STYLE, CHART_TOOLTIP_LABEL_STYLE } from '@/lib/chartTooltip';

// recharts is large: it loads after the page, inside the chart's fixed-height box.
const WatchTimeChartBody = dynamic(() => import('@/components/admin/UserWatchCharts').then((m) => m.WatchTimeChartBody), { ssr: false, loading: () => null });
const ContentBreakdownChartBody = dynamic(() => import('@/components/admin/UserWatchCharts').then((m) => m.ContentBreakdownChartBody), { ssr: false, loading: () => null });

// Watch time data type
type OwnRow = MetricsData['nowPlaying'][number];

/** The feed with these Now Playing rows; the same object when they say what it already does. */
function withNowPlaying(feed: MetricsData, rows: OwnRow[]): MetricsData {
  const nowPlaying = sameOr(feed.nowPlaying, rows);
  return nowPlaying === feed.nowPlaying ? feed : { ...feed, nowPlaying };
}

interface WatchTimeDataPoint {
  date: string;
  minutes: number;
  movies: number;
  series: number;
}

// Mirrors server/utils/validation.js's canonicalizeManifestUrl() - Account
// Addons' transportUrl (raw, as installed on the provider account) rarely
// matches a SlickSync Addon's stored manifestUrl by exact string equality
// (http vs https, trailing /manifest.json, most query strings, case), so a naive
// === comparison silently fails to find the match even when it's the same
// addon. Keep this in sync with the server version if that one changes.
function canonicalizeManifestUrl(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    let s = String(raw).trim();
    s = s.replace(/^@+/, '');
    let u = s.replace(/^https?:\/\//i, '').toLowerCase();
    u = u.split('#')[0];
    const at = u.indexOf('?');
    const params = new URLSearchParams(at < 0 ? '' : u.slice(at + 1));
    if (at >= 0) u = u.slice(0, at);
    // These pick a version of the addon, so two links that differ there are two addons.
    const kept = ['tag', 'v', 'viewer'].filter((name) => params.get(name)).map((name) => `${name}=${encodeURIComponent((params.get(name) || '').trim())}`);
    u = u.replace(/\/manifest\.json$/i, '');
    u = u.replace(/\/+$/g, '');
    return kept.length ? `${u}?${kept.join('&')}` : u;
  } catch {
    return String(raw).trim().toLowerCase();
  }
}

function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return `${days}d ${remainingHours}h`;
}

// Memoized tooltip style to avoid recreating on each render (Vercel best practice: rerender-memo-with-default-value)
const TOOLTIP_STYLE = CHART_TOOLTIP_STYLE;
const TOOLTIP_LABEL_STYLE = CHART_TOOLTIP_LABEL_STYLE;

// Memoized chart components to prevent unnecessary re-renders (Vercel best practice: rerender-memo)
const WatchTimeChart = memo(function WatchTimeChart({ data }: { data: WatchTimeDataPoint[] }) {
  // Calculate max minutes to determine ticks dynamically
  const maxMinutes = Math.max(...data.map(d => d.minutes), 60);
  const hourTicks = Math.ceil(maxMinutes / 30);
  const ticks = Array.from({ length: hourTicks + 1 }, (_, i) => i * 30);

  return (
    <Card padding="lg">
      <div className="flex items-center justify-between mb-6">
        <h3 className="text-lg font-semibold text-default font-display">Watch Time</h3>
        <div className="flex items-center gap-2">
          <select 
            className="px-3 py-1.5 rounded-lg bg-surface border border-default text-sm text-default"
            aria-label="Select time period"
          >
            <option>This Week</option>
            <option>This Month</option>
            <option>This Year</option>
          </select>
        </div>
      </div>

      <div className="h-40 md:h-64">
        <WatchTimeChartBody data={data} ticks={ticks} formatMinutes={formatMinutes} />
      </div>

      {/* Legend */}
      <div className="flex items-center justify-center gap-6 mt-4 pt-4 border-t border-default">
        <div className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full" style={{ background: 'var(--color-chart-1)' }} />
          <span className="text-sm text-muted">Total</span>
        </div>
      </div>
    </Card>
  );
});

const ContentBreakdownChart = memo(function ContentBreakdownChart({ data }: { data: WatchTimeDataPoint[] }) {
  return (
    <Card padding="lg">
      <div className="flex items-center justify-between mb-6">
        <h3 className="text-lg font-semibold text-default font-display">Content Breakdown</h3>
      </div>

      <div className="h-40 md:h-64">
        <ContentBreakdownChartBody data={data} />
      </div>

      {/* Legend */}
      <div className="flex items-center justify-center gap-6 mt-4 pt-4 border-t border-default">
        <div className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full" style={{ background: 'var(--color-chart-1)' }} />
          <span className="text-sm text-muted">Movies</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full" style={{ background: 'var(--color-chart-2)' }} />
          <span className="text-sm text-muted">Series</span>
        </div>
      </div>
    </Card>
  );
});

// The names the Arrange tray uses for hidden Classic sections.
const CLASSIC_LABELS: Record<string, string> = {
  hero: 'Profile', syncDebug: 'Sync debug', merge: 'Merge with another user', household: 'Household numbers',
  servers: 'Servers', tracking: 'Watch-Tracking Integrations', merged: 'Merged account',
  history: 'Watch History Import/Export', tabs: 'Overview and Addons',
};

// TV: the remote starts on Sync (when they have one), not on the Active switch.
const PERSON_SYNC_KEY = 'person-sync';
const PERSON_UNDO_MERGE_KEY = 'person-undo-merge';
function PersonTVPage({ children }: { children: React.ReactNode }) {
  return <TVPageProvider initialFocusKey={PERSON_SYNC_KEY}>{children}</TVPageProvider>;
}


// Sync history only for a sign-in with an addon list (theirs, or a merged one's).
function personSyncAccount(user: { providerType?: string | null } | null | undefined, merged: { providerType?: string | null } | null): string | null {
  return syncHistoryAccount(user?.providerType || 'stremio', merged?.providerType);
}

export default function UserDetailPage() {
  const { layoutMode } = useLayoutMode();
  const isTV = useIsTV();
  const Wrapper = isTV ? PersonTVPage : Fragment;
  // The remote reaches a button/tile through TVFocusable; OK runs the same handler as a click.
  const tvFocus = (node: React.ReactNode, onEnter: () => void) => (isTV ? <TVFocusable onEnterPress={onEnter}>{node}</TVFocusable> : node);
  const { hideSensitive } = useTheme();
  const params = useParams();
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<'overview' | 'addons'>('overview');
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isEditDetailsOpen, setIsEditDetailsOpen] = useState(false);
  const [isReconnectModalOpen, setIsReconnectModalOpen] = useState(false);
  const [isSimklModalOpen, setIsSimklModalOpen] = useState(false);
  const [isDisconnectingSimkl, setIsDisconnectingSimkl] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());

  // Account merge (Stremio<->Nuvio, same real person) - manual only, picked
  // from the "Merge with another user" picker below. See server/utils/userMerge.js.
  const [mergeCandidate, setMergeCandidate] = useState<MergeCandidate | null>(null);
  const [mergePreview, setMergePreview] = useState<MergePreview | null>(null);
  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [isSyncPreviewOpen, setIsSyncPreviewOpen] = useState(false);
  const [isMerging, setIsMerging] = useState(false);
  const [mergeInfo, setMergeInfo] = useState<MergeInfo | null>(null);
  const [isUndoModalOpen, setIsUndoModalOpen] = useState(false);
  // TV: when the Undo merge question closes, the remote goes back to its button, or to the
  // top of the page when the merge (and the button) is gone.
  const undoWasOpen = useRef(false);
  useEffect(() => {
    if (isUndoModalOpen) { undoWasOpen.current = true; return; }
    if (undoWasOpen.current && isTV) {
      setTimeout(() => { try { setFocus(doesFocusableExist(PERSON_UNDO_MERGE_KEY) ? PERSON_UNDO_MERGE_KEY : PERSON_SYNC_KEY); } catch {} }, 0);
    }
    undoWasOpen.current = false;
  }, [isUndoModalOpen, isTV]);
  // TV: once the merge is undone its card leaves the page and takes the remote's stop with
  // it. The remote moves to the stop that sat nearest, so the arrows keep working.
  const undoStopY = useRef<number | null>(null);
  const hasMerge = !!mergeInfo;
  useEffect(() => {
    if (!isTV) return;
    const stops = () => Array.from(document.querySelectorAll<HTMLElement>('[data-tv-stop][data-tv-key]')).filter((el) => el.getClientRects().length > 0 && !el.closest('[inert]'));
    if (hasMerge) {
      const id = setInterval(() => {
        const el = stops().find((x) => x.getAttribute('data-tv-key') === PERSON_UNDO_MERGE_KEY);
        if (el) undoStopY.current = el.getBoundingClientRect().top + window.scrollY;
      }, 1000);
      return () => clearInterval(id);
    }
    const y = undoStopY.current;
    undoStopY.current = null;
    if (y == null) return;
    // The page may still be redrawing: tried for a few seconds until a stop is there.
    let tries = 0;
    const t = setInterval(() => {
      const near = stops().map((el) => ({ el, d: Math.abs(el.getBoundingClientRect().top + window.scrollY - y) })).sort((p, q) => p.d - q.d)[0];
      const key = near?.el.getAttribute('data-tv-key');
      if (key) { try { setFocus(key); } catch {} }
      if (key || ++tries >= 20) clearInterval(t);
    }, 200);
    return () => clearInterval(t);
  }, [hasMerge, isTV]);
  const [isUndoing, setIsUndoing] = useState(false);
  const [isMergePickerOpen, setIsMergePickerOpen] = useState(false);
  const [mergePickerUsers, setMergePickerUsers] = useState<User[] | null>(null);
  const [mergePickerSearch, setMergePickerSearch] = useState('');

  // Watch-history CSV import/export - see server/utils/csvHistoryImport.js
  // The import's preview and summary open in a popup beside the Import button (HistoryImportFlow).
  const historyImportFlowRef = useRef<HistoryImportFlowHandle>(null);
  const historyImportBtnRef = useRef<HTMLButtonElement>(null);
  const [historyImportOpen, setHistoryImportOpen] = useState(false);
  const [isExportingHistory, setIsExportingHistory] = useState(false);

  // SlickTrax Addon toggle - see server/routes/traxAddon.js. The manifest
  // URL comes back from the toggle call (the server knows the right base);
  // reconstructed on load from the user's stored token as a best-effort
  // display until the first toggle response replaces it.
  const [isTogglingTrax, setIsTogglingTrax] = useState(false);
  const [traxManifestUrl, setTraxManifestUrl] = useState<string | null>(null);

  const handleExportHistory = async () => {
    if (!params.id) return;
    setIsExportingHistory(true);
    try {
      const csv = await api.exportUserHistory(params.id as string);
      const blob = new Blob([csv], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${user?.username || 'watch-history'}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success('History exported');
    } catch (err: any) {
      toast.error(err.message || 'Failed to export history');
    } finally {
      setIsExportingHistory(false);
    }
  };

  useEffect(() => {
    if (!params.id) return;
    let cancelled = false;
    api.getMergeInfo(params.id as string).then((res) => {
      if (!cancelled) setMergeInfo(res.info);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [params.id]);

  const openMergeModal = async (candidateOverride?: MergeCandidate) => {
    // Explicit param, not just the mergeCandidate state read: setMergeCandidate
    // right before calling this (the manual-picker path) wouldn't be visible
    // here yet - React state updates aren't synchronous within the same
    // handler, so reading the closure's `mergeCandidate` immediately after
    // setting it would still see the previous (likely null) value.
    const candidate = candidateOverride ?? mergeCandidate;
    if (!candidate) return;
    try {
      const preview = await api.getMergePreview(params.id as string, candidate.id);
      setMergePreview(preview);
      setIsMergeModalOpen(true);
    } catch (err: any) {
      toast.error(err.message || 'Failed to load merge preview');
    }
  };

  const handleMerge = async () => {
    if (!mergeCandidate) return;
    setIsMerging(true);
    try {
      await api.mergeUsers(params.id as string, mergeCandidate.id);
      toast.success(`Merged ${mergeCandidate.username} into this account`);
      setIsMergeModalOpen(false);
      setMergeCandidate(null);
      const [userData, infoRes] = await Promise.all([
        api.getUser(params.id as string),
        api.getMergeInfo(params.id as string),
      ]);
      setUser(userData);
      setMergeInfo(infoRes.info);
    } catch (err: any) {
      toast.error(err.message || 'Failed to merge accounts');
    } finally {
      setIsMerging(false);
    }
  };

  const openMergePicker = async () => {
    setIsMergePickerOpen(true);
    setMergePickerSearch('');
    if (mergePickerUsers) return; // already loaded this visit to the page
    try {
      const all = await api.getUsers();
      setMergePickerUsers(all);
    } catch {
      toast.error('Failed to load users');
      setMergePickerUsers([]);
    }
  };

  const handlePickMergeCandidate = (picked: User) => {
    const candidate: MergeCandidate = {
      id: picked.id,
      username: picked.username || picked.name || displayEmail(picked.email) || 'Unnamed user',
      providerType: (picked.providerType || 'stremio') as 'stremio' | 'nuvio' | 'jellyfin',
      avatarUrl: picked.avatarUrl,
      colorIndex: picked.colorIndex,
      email: picked.email,
    };
    setMergeCandidate(candidate);
    setIsMergePickerOpen(false);
    openMergeModal(candidate);
  };

  const handleUndoMerge = async () => {
    setIsUndoing(true);
    try {
      const result = await api.undoMerge(params.id as string);
      toast.success(`Split ${result.donorUsername} back into its own account`);
      setIsUndoModalOpen(false);
      setMergeInfo(null);
      const userData = await api.getUser(params.id as string);
      setUser(userData);
      setMergeCandidate(null);
    } catch (err: any) {
      toast.error(err.message || 'Failed to undo merge');
    } finally {
      setIsUndoing(false);
    }
  };

  // Time boundaries for grouping (Local Time)
  const dateBoundaries = useMemo(() => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const weekStart = todayStart - 7 * 24 * 60 * 60 * 1000;
    return { todayStart, weekStart };
  }, []);

  // Data state
  const [user, setUser] = useState<any>(null);

  // Page design v2 (Themes → Page design): the same page and the same handlers,
  // drawn as a header, a numbers strip and three sections the account can move,
  // fold and hide. TV keeps Classic.
  const { design } = usePageDesign();
  const v2 = design === 'v2' && !isTV;
  const column = useColumnPages(v2);
  const hasAddons = !!user && hasAddonList(user);
  const personKeys = useMemo(() => ['watching', ...(hasAddons ? ['addons'] : []), 'tools'], [hasAddons]);
  const arrange = usePageArrangement('person', personKeys);
  const [isTrackingOpen, setIsTrackingOpen] = useState(false);
  const [isHistoryToolOpen, setIsHistoryToolOpen] = useState(false);
  const importAnchorRef = useRef<HTMLElement | null>(null);
  const headRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (user?.traxAddonEnabled && !traxManifestUrl) {
      // Deliberately NOT built from window.location any more. That produced
      // a url that works in this browser and proves nothing about whether
      // the SERVER can install it - and when the server had no public
      // address configured, sync skipped SlickTrax entirely while this row
      // happily showed a link. The server is the only thing that knows.
      setTraxManifestUrl(user.traxManifestUrl || null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.traxAddonEnabled, user?.traxToken]);

  // Two of the biggest blocks on this page are things you set up once and
  // then rarely touch, so they collapse. Deliberately NOT remembered: the
  // point is that the page always opens on the parts you came back for, so
  // leaving and returning starts closed again rather than restoring whatever
  // was open last time.
  const [openSections, setOpenSections] = useState<{ tracking: boolean; history: boolean }>({ tracking: false, history: false });
  const toggleSection = (key: 'tracking' | 'history') => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Cinemeta patching. The state is read back from the manifest actually on
  // the account rather than from what we last wrote, so an edit made
  // anywhere else still shows up here.
  const [cinemetaState, setCinemetaState] = useState<{ supported?: boolean; installed: boolean; removeSearch: boolean; removeCatalogs: boolean; removeMeta: boolean; canReset: boolean } | null>(null);
  const [cinemetaOpen, setCinemetaOpen] = useState(false);
  const [cinemetaBusy, setCinemetaBusy] = useState(false);
  const [cinemetaDraft, setCinemetaDraft] = useState({ removeSearch: false, removeCatalogs: false, removeMeta: false });
  const loadCinemeta = useCallback(async () => {
    if (!params.id) return;
    try {
      const r = await api.getCinemetaState(params.id as string);
      setCinemetaState(r);
      setCinemetaDraft({ removeSearch: r.removeSearch, removeCatalogs: r.removeCatalogs, removeMeta: r.removeMeta });
    } catch { setCinemetaState(null); }
  }, [params.id]);
  useEffect(() => { loadCinemeta(); }, [loadCinemeta]);

  const cinemetaPatched = !!cinemetaState && (cinemetaState.removeSearch || cinemetaState.removeCatalogs || cinemetaState.removeMeta);

  const handleSaveCinemeta = async () => {
    if (!params.id) return;
    setCinemetaBusy(true);
    try {
      const r = await api.patchCinemeta(params.id as string, cinemetaDraft);
      toast.success('Cinemeta patched', { line: r.summary });
      setCinemetaOpen(false);
      await loadCinemeta();
    } catch (e: any) {
      toast.error(e?.message || 'Could not patch Cinemeta');
    } finally {
      setCinemetaBusy(false);
    }
  };

  const handleResetCinemeta = async () => {
    if (!params.id) return;
    setCinemetaBusy(true);
    try {
      await api.resetCinemeta(params.id as string);
      toast.success('Cinemeta restored to its original state');
      setCinemetaOpen(false);
      await loadCinemeta();
    } catch (e: any) {
      toast.error(e?.message || 'Could not restore Cinemeta');
    } finally {
      setCinemetaBusy(false);
    }
  };

  const handleToggleTraxAddon = async () => {
    if (!params.id || !user) return;
    const next = !user.traxAddonEnabled;
    setIsTogglingTrax(true);
    try {
      const r = await api.setTraxAddon(params.id as string, next);
      setUser((prev: any) => prev ? { ...prev, traxAddonEnabled: r.enabled } : prev);
      setTraxManifestUrl(r.manifestUrl || null);
      if (r.enabled) {
        toast.success(r.autoInstall
          ? 'SlickTrax Addon enabled - it installs on the next sync'
          : 'Enabled, but SlickSync doesn’t know the address devices reach it at yet. Open SlickSync once from that address, then sync.');
      } else {
        toast.success('SlickTrax addon turned off', { line: 'The next sync removes it.' });
      }
    } catch (err: any) {
      toast.error(err.message || 'Failed to toggle SlickTrax Addon');
    } finally {
      setIsTogglingTrax(false);
    }
  };
  const [groups, setGroups] = useState<any[]>([]);
  const [watchTimeData, setWatchTimeData] = useState<WatchTimeDataPoint[]>([]);
  const [totalWatchTimeSeconds, setTotalWatchTimeSeconds] = useState(0);
  const [streaks, setStreaks] = useState<any>(null);
  const [metricsData, setMetricsData] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [providerAddonsLoading, setProviderAddonsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // Addons state
  const [groupAddons, setGroupAddons] = useState<Addon[]>([]);
  const [stremioAddons, setStremioAddons] = useState<StremioAddon[]>([]);
  // Effects → Show what a sync changed: which addons the last sync put in (a green edge and a "New" label) and which it took off ("Removed", until they close up).
  const [syncChanged, setSyncChanged] = useState<{ added: Set<string>; removed: Set<string> }>({ added: new Set(), removed: new Set() });
  const stremioNow = useRef<StremioAddon[]>([]);
  useEffect(() => { stremioNow.current = stremioAddons; }, [stremioAddons]);
  const [excludedAddonIds, setExcludedAddonIds] = useState<Set<string>>(new Set());
  const [protectedAddonNames, setProtectedAddonNames] = useState<Set<string>>(new Set());
  const [isRefreshingAddons, setIsRefreshingAddons] = useState(false);
  const [showSyncDebug, setShowSyncDebug] = useState(false);
  // Classic page design keeps its own arrangement: its sections differ from v2's.
  const classic = !v2 && !isTV;
  const classicKeys = useMemo(() => [
    'hero', ...(showSyncDebug ? ['syncDebug'] : []), ...(!mergeInfo ? ['merge'] : []),
    'household', 'servers', 'tracking', ...(mergeInfo ? ['merged'] : []), 'history', 'tabs',
  ], [showSyncDebug, mergeInfo]);
  const classicArrange = usePageArrangement('person-classic', classicKeys);
  const [syncPlanLoading, setSyncPlanLoading] = useState(false);
  const [syncPlanError, setSyncPlanError] = useState<string | null>(null);
  const [syncPlan, setSyncPlan] = useState<{
    alreadySynced: boolean;
    current: { name: string; transportUrl: string; fingerprint: string }[];
    desired: { name: string; transportUrl: string; fingerprint: string }[];
    currentCount: number;
    desiredCount: number;
  } | null>(null);

  const refreshSyncPlan = useCallback(async () => {
    setSyncPlanLoading(true);
    setSyncPlanError(null);
    try {
      const plan = await api.getUserSyncPlan(params.id as string);
      setSyncPlan(plan);
    } catch (err: any) {
      console.error('Failed to fetch sync plan:', err);
      setSyncPlanError(err?.message || 'Failed to fetch sync plan');
    } finally {
      setSyncPlanLoading(false);
    }
  }, [params.id]);

  const refreshGroupAddons = useCallback(async (showSpinner = true) => {
    if (showSpinner) setIsRefreshingAddons(true);
    try {
      const data = await api.getUserGroupAddons(params.id as string).catch(() => []);
      setGroupAddons(data || []);
    } finally {
      if (showSpinner) setIsRefreshingAddons(false);
    }
  }, [params.id]);

  // Poll group addons so backup/primary state stays fresh - every 30s, or
  // every 3 minutes while live updates are connected, never while hidden.
  useEffect(() => startAdaptivePoll(() => refreshGroupAddons(false), 30000, 180000), [refreshGroupAddons]);

  // Derive user-specific sessions from metricsData
  const userSessions = useMemo(() => {
    if (!metricsData?.watchSessions || !params.id) return [];
    
    const targetId = String(params.id);
    const targetUsername = user?.username?.toLowerCase();

    return metricsData.watchSessions.filter((s: any) => {
      const sessionId = String(s.user.id);
      const sessionUsername = s.user.username?.toLowerCase();
      
      return sessionId === targetId || (targetUsername && sessionUsername === targetUsername);
    });
  }, [metricsData, params.id, user]);

  const userTopItems = useMemo(() => {
    const itemsMap = new Map<string, any>();
    userSessions.forEach((s: any) => {
      if (!itemsMap.has(s.item.id)) {
        itemsMap.set(s.item.id, {
          id: s.item.id,
          name: s.item.name,
          type: s.item.type,
          poster: s.item.poster,
          watchTime: 0,
        });
      }
      const item = itemsMap.get(s.item.id);
      // Use durationSeconds if session is complete, otherwise use elapsed time
      const sessionStart = new Date(s.startTime).getTime();
      const sessionEnd = s.endTime ? new Date(s.endTime).getTime() : nowTick;
      const duration = s.endTime ? (s.durationSeconds || 0) : Math.max(0, (nowTick - sessionStart) / 1000);
      
      item.watchTime += duration / 60;
    });
    const sorted = Array.from(itemsMap.values()).sort((a, b) => b.watchTime - a.watchTime);
    const maxTime = sorted[0]?.watchTime || 1;
    return sorted.slice(0, 5).map(item => ({ ...item, progress: (item.watchTime / maxTime) * 100 }));
  }, [userSessions, nowTick]);

  const userRecentActivity = useMemo(() => {
    return [...userSessions]
      .sort((a: any, b: any) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime())
      .slice(0, 5);
  }, [userSessions]);

  // What this person's Now Playing rows say: playing, paused, or nothing (only last seen).
  const ownRows = useMemo<OwnRow[]>(
    () => (metricsData?.nowPlaying || []).filter((n: OwnRow) => n.user.id === params.id || (user && n.user.username === user.username)),
    [metricsData?.nowPlaying, params.id, user]
  );
  const ownPlaying = usePersonPlaying(ownRows);
  const pausedFor = useSharedNowText((now) => pausedAge(ownPlaying?.row, now) ?? '');

  // Now Playing stays current while the page is open; the feed is read again
  // when it has changed, and by the slow timer.
  const stampRef = useRef<number | null>(null);
  useEffect(() => { stampRef.current = metricsData?.buildStamp ?? null; }, [metricsData?.buildStamp]);
  const refreshMetrics = useCallback(async () => {
    try {
      const metrics = await api.getMetrics('7d');
      // The same build is the same feed: only Now Playing can differ.
      setMetricsData((prev: MetricsData | null) => (prev && metrics.buildStamp != null && prev.buildStamp === metrics.buildStamp ? withNowPlaying(prev, metrics.nowPlaying) : metrics));
    } catch { /* the next refresh tries again */ }
  }, []);
  const refreshNowPlaying = useCallback(async () => {
    try {
      const light = await api.getNowPlaying('7d');
      if (light.buildStamp != null && stampRef.current != null && light.buildStamp !== stampRef.current) {
        await refreshMetrics();
        return;
      }
      setMetricsData((prev: MetricsData | null) => prev && withNowPlaying(prev, light.nowPlaying));
    } catch { /* the next refresh tries again */ }
  }, [refreshMetrics]);
  useNowPlayingRefresh(refreshNowPlaying, ownRows.length > 0, refreshMetrics);

  // The counters below are whole minutes, so the tick that advances them
  // runs every fifteen seconds, only while this user has a session open,
  // and never while the tab is hidden. It used to run once a second for
  // the life of the page, re-rendering everything on it each time.
  const hasLiveSession = (metricsData?.nowPlaying?.length ?? 0) > 0 || userSessions.some((s: any) => !s.endTime);
  useEffect(() => {
    if (!hasLiveSession) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') setNowTick(Date.now());
    }, 15000);
    return () => clearInterval(id);
  }, [hasLiveSession]);

  const liveTodayMinutes = useMemo(() => {
    let totalSeconds = 0;
    userSessions.forEach((s: any) => {
      const sessionStart = new Date(s.startTime).getTime();
      const sessionEnd = s.endTime ? new Date(s.endTime).getTime() : nowTick;
      const start = Math.max(sessionStart, dateBoundaries.todayStart);
      if (sessionEnd > start) totalSeconds += (sessionEnd - start) / 1000;
    });
    return Math.round(totalSeconds / 60);
  }, [userSessions, nowTick, dateBoundaries]);

  const liveWeekMinutes = useMemo(() => {
    let totalSeconds = 0;
    userSessions.forEach((s: any) => {
      const sessionStart = new Date(s.startTime).getTime();
      const sessionEnd = s.endTime ? new Date(s.endTime).getTime() : nowTick;
      const start = Math.max(sessionStart, dateBoundaries.weekStart);
      if (sessionEnd > start) totalSeconds += (sessionEnd - start) / 1000;
    });
    return Math.round(totalSeconds / 60);
  }, [userSessions, nowTick, dateBoundaries]);

  // Calculate absolute total watch time (completed sessions from API + current live session)
  const absoluteTotalMinutes = useMemo(() => {
    if (!user) return 0;
    
    let extraSeconds = 0;
    if (metricsData?.nowPlaying) {
      metricsData.nowPlaying
        .filter((np: any) => np.user.id === params.id || np.user.username === user.username)
        .forEach((np: any) => {
          const startMs = np.watchedAtTimestamp || new Date(np.watchedAt).getTime();
          if (startMs) {
            extraSeconds += Math.max(0, (watchedUntil(np, nowTick) - startMs) / 1000);
          }
        });
    }
    
    return (user.watchTime || 0) + Math.round(extraSeconds / 60);
  }, [user, metricsData, nowTick, params.id]);

  // UI state for user detail page
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [showAvatarPicker, setShowAvatarPicker] = useState(false);
  const [expiresAtValue, setExpiresAtValue] = useState('');
  const avatarRef = useRef<HTMLDivElement>(null);

  // DnD sensors (now handled by DraggableList)

  // Fetch user data
  useEffect(() => {
    let cancelled = false;
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      setProviderAddonsLoading(true);
      setStremioAddons([]);
      // The provider's addon list can be slow; it loads on its own so the
      // profile and household data are not held behind it.
      api.getUserStremioAddons(params.id as string).then((data) => {
        if (cancelled) return;
        setStremioAddons(data || []);
      }).catch((err) => {
        console.error('Failed to fetch Stremio addons:', err);
      }).finally(() => { if (!cancelled) setProviderAddonsLoading(false); });
      try {
        const [userData, groupsData, watchTime, topItemsData, streaksData, metrics, groupAddonsData] = await Promise.all([
          api.getUser(params.id as string),
          api.getGroups(),
          api.getUserWatchTime(params.id as string, 'year').catch(() => null),
          api.getUserTopItems(params.id as string, 5).catch(() => []),
          api.getUserStreaks(params.id as string).catch(() => null),
          api.getMetrics('7d').catch(() => null),
          api.getUserGroupAddons(params.id as string).catch(() => []),
        ]);
        if (cancelled) return;
        setUser(userData);
        setGroups(groupsData);
        setStreaks(streaksData);
        setMetricsData(metrics);
        setGroupAddons(groupAddonsData || []);

        // Set total watch time from absolute user total (minutes -> seconds)
        if ((userData as any)?.watchTime !== undefined) {
          setTotalWatchTimeSeconds((userData as any).watchTime * 60);
        } else if (watchTime) {
          setTotalWatchTimeSeconds(watchTime.totalWatchTimeSeconds || 0);
        }
        
        // Set excluded and protected addons from user data
        if (userData?.excludedAddons) {
          setExcludedAddonIds(new Set(userData.excludedAddons));
        }
        if (userData?.protectedAddons) {
          setProtectedAddonNames(new Set(userData.protectedAddons));
        }

        // Transform watch time data
        if (watchTime) {
          // Use byDate from API response (fixed interface)
          const periods = watchTime.byDate || [];
          // Sort by date just in case
          periods.sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());
          
          const transformed = periods.map((p: any) => ({
            date: p.date,
            minutes: Math.round((p.watchTimeSeconds || 0) / 60),
            movies: p.movies || 0,
            series: p.shows || 0,
          }));
          setWatchTimeData(transformed);
          setTotalWatchTimeSeconds(watchTime.totalWatchTimeSeconds || 0);
        }
      } catch (err) {
        if (!cancelled) setError(err as Error);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    if (params.id) {
      fetchData();
    }
    return () => { cancelled = true; };
  }, [params.id]);

  useEffect(() => {
    if (user) {
      document.title = `SlickSync - ${user.username || user.name || 'User Detail'}`;
    }
  }, [user]);

  // After a sync: their account's addon list is read again and what changed is shown before the list settles.
  const showSyncChanges = useCallback(async () => {
    let next: StremioAddon[];
    try { next = (await api.getUserStremioAddons(params.id as string)) || []; } catch { return; }
    const prev = stremioNow.current;
    const keyOf = (a: StremioAddon) => a.transportUrl;
    const plan = mergeWithRemoved(prev.map(keyOf), next.map(keyOf));
    if (!fxOn('diff') || !prev.length || (!plan.added.length && !plan.removed.length)) { setStremioAddons(next); return; }
    const byKey = new Map([...prev, ...next].map((a) => [keyOf(a), a] as const));
    setStremioAddons(plan.order.map((k) => byKey.get(k)!));
    setSyncChanged({ added: new Set(plan.added), removed: new Set(plan.removed) });
    // The removed ones are said so for a moment, then close up; the green edge fades by itself.
    window.setTimeout(async () => {
      if (plan.removed.length) {
        await Promise.all(Array.from(document.querySelectorAll<HTMLElement>('[data-fx-gone]')).map((el) => fxCollapseRow(el)));
        setStremioAddons((cur) => cur.filter((a) => !plan.removed.includes(keyOf(a))));
        setSyncChanged((c) => ({ ...c, removed: new Set() }));
      }
      window.setTimeout(() => setSyncChanged({ added: new Set(), removed: new Set() }), 1800);
    }, 1700);
  }, [params.id]);

  const handleSync = useCallback(async () => {
    setIsSyncing(true);
    try {
      await api.syncUser(params.id as string);
      void showSyncChanges();
    } catch {
      // Fallback to mock delay if API fails
      await new Promise(resolve => setTimeout(resolve, 2000));
    } finally {
      setIsSyncing(false);
    }
  }, [params.id, showSyncChanges]);

  const handleDelete = useCallback(async () => {
    setIsDeleting(true);
    try {
      await api.deleteUser(params.id as string);
      // v2 says where they went, with Undo (back on the People list).
      if (v2) void showPersonDeletedWithUndo(user?.username || user?.name || 'This person');
      setIsDeleteModalOpen(false);
      router.push('/users');
    } catch {
      // If API fails, just close modal (mock behavior)
      setIsDeleteModalOpen(false);
      router.push('/users');
    } finally {
      setIsDeleting(false);
    }
  }, [params.id, router, v2, user]);

  // Handle avatar change (color, URL, or uploaded image)
  const handleAvatarSave = useCallback(async ({ alsoOnServer, ...data }: { avatarUrl?: string | null; colorIndex?: number; alsoOnServer?: boolean }) => {
    setUser((prev: any) => prev ? { ...prev, ...data } : null);
    await api.updateUser(params.id as string, data);
    // Their server too, when asked (server/utils/serverAvatars.js). The
    // picture is saved here either way; only the server half can fail.
    if (alsoOnServer) {
      try {
        const done = await api.pushServerPicture(params.id as string);
        toast.success(`Set on their ${done.server} too`);
      } catch (e) {
        toast.error((e as Error)?.message || 'Saved here, but their server didn’t take it');
      }
    }
  }, [params.id]);

  // Handle color change
  const handleColorChange = useCallback(async (colorIndex: number) => {
    // Optimistic update
    setUser((prev: any) => prev ? { ...prev, colorIndex } : null);
    
    try {
      await api.updateUser(params.id as string, { colorIndex });
      toast.success('User color updated');
    } catch (err: any) {
      toast.error(err.message || 'Failed to update user color');
      // Refresh to revert; if that fails too, the optimistic colour stays
      try {
        const userData = await api.getUser(params.id as string);
        setUser(userData);
      } catch { /* leave as is */ }
    }
  }, [params.id]);

  // Handle username update
  const handleUsernameUpdate = useCallback(async (newUsername: string) => {
    try {
      await api.updateUser(params.id as string, { username: newUsername });
      toast.success('Username updated');
      // Refresh user data
      const userData = await api.getUser(params.id as string);
      setUser(userData);
    } catch (err: any) {
      toast.error(err.message || 'Failed to update username');
    }
  }, [params.id]);

  // Handle expiresAt change
  const handleExpiresAtChange = useCallback(async (value: string) => {
    setExpiresAtValue(value);
    try {
      await api.updateUser(params.id as string, { expiresAt: value || null });
      toast.success('Expiration date updated');
      // Refresh user data
      const userData = await api.getUser(params.id as string);
      setUser(userData);
    } catch (err: any) {
      toast.error(err.message || 'Failed to update expiration date');
    }
  }, [params.id]);

  // Handle group change
  const handleGroupChange = useCallback(async (groupId: string) => {
    try {
      const currentUser = await api.getUser(params.id as string);
      const currentGroupIds = currentUser.groupIds || (currentUser.groupId ? [currentUser.groupId] : []);
      
      if (groupId) {
        // Add to new group if not already in it
        if (!currentGroupIds.includes(groupId)) {
          await api.addUserToGroup(groupId, params.id as string);
        }
        // Remove from other groups
        for (const gId of currentGroupIds) {
          if (gId !== groupId) {
            try {
              await api.removeUserFromGroup(gId, params.id as string);
            } catch {
              // Ignore errors for individual removals
            }
          }
        }
      } else {
        // Remove from all groups
        for (const gId of currentGroupIds) {
          try {
            await api.removeUserFromGroup(gId, params.id as string);
          } catch {
            // Ignore errors for individual removals
          }
        }
      }
      toast.success('Group updated');
      // Refresh user data
      const userData = await api.getUser(params.id as string);
      setUser(userData);
    } catch (err: any) {
      toast.error(err.message || 'Failed to update group');
    }
  }, [params.id]);

  // Handle toggle active status
  const handleToggleActive = useCallback(async () => {
    try {
      const newStatus = !user?.isActive;
      await api.toggleUserStatus(params.id as string, newStatus);
      toast.success(`User ${newStatus ? 'activated' : 'deactivated'}`);
      // Refresh user data
      const userData = await api.getUser(params.id as string);
      setUser(userData);
    } catch (err: any) {
      toast.error(err.message || 'Failed to toggle user status');
    }
  }, [params.id, user?.isActive]);

  // Handle reset Stremio addons
  const handleResetStremioAddons = useCallback(async () => {
    try {
      // Clear all Stremio addons by removing them one by one
      for (const addon of stremioAddons) {
        const addonName = addon.manifest?.name || '';
        if (addonName) {
          try {
            await api.removeUserStremioAddon(params.id as string, addonName);
          } catch {
            // Ignore individual errors
          }
        }
      }
      toast.success('Addons cleared from their account');
      // Refresh user data
      const stremioAddonsData = await api.getUserStremioAddons(params.id as string);
      setStremioAddons(stremioAddonsData || []);
    } catch (err: any) {
      toast.error(err.message || 'Could not clear their addons');
    }
  }, [params.id, stremioAddons]);

  // Handle toggling addon exclusion
  const handleToggleExclude = useCallback(async (addonId: string) => {
    const newExcluded = new Set(excludedAddonIds);
    const wasExcluded = newExcluded.has(addonId);
    if (wasExcluded) {
      newExcluded.delete(addonId);
    } else {
      newExcluded.add(addonId);
    }

    // Optimistic update
    setExcludedAddonIds(newExcluded);

    try {
      await api.updateUserExcludedAddons(params.id as string, Array.from(newExcluded));
      toast.success(wasExcluded ? 'Addon included' : 'Addon excluded');
    } catch (err: any) {
      // Revert on error - a new Set, so React sees the change
      const reverted = new Set(newExcluded);
      if (wasExcluded) {
        reverted.add(addonId);
      } else {
        reverted.delete(addonId);
      }
      setExcludedAddonIds(reverted);
      toast.error(err.message || 'Failed to update addon');
    }
  }, [params.id, excludedAddonIds]);

  // Handle toggling addon protection
  const handleToggleProtect = useCallback(async (addonName: string) => {
    try {
      const result = await api.toggleUserProtectedAddon(params.id as string, addonName);
      const newProtected = new Set(protectedAddonNames);
      if (result.isProtected) {
        newProtected.add(addonName);
      } else {
        newProtected.delete(addonName);
      }
      setProtectedAddonNames(newProtected);
      toast.success(result.message);
    } catch (err: any) {
      toast.error(err.message || 'Failed to update addon protection');
    }
  }, [params.id, protectedAddonNames]);

  // Handle removing Stremio addon
  // Called with the addon's address (exact) from the Account Addons list.
  const handleRemoveStremioAddon = useCallback(async (addonRef: string) => {
    try {
      await api.removeUserStremioAddon(params.id as string, addonRef);
      setStremioAddons(prev => prev.filter(a => a.transportUrl !== addonRef && a.manifest?.name !== addonRef));
      toast.success('Addon removed from account');
    } catch (err: any) {
      toast.error(err.message || 'Failed to remove addon');
    }
  }, [params.id]);

  // Handle importing addons from user
  const handleImport = useCallback(async () => {
    if (!user) return;
    try {
      toast.success(`Importing addons from ${user.username || user.name}...`);
      const result = await api.importUserAddons(user.id);
      toast.success(result.message || `Successfully imported ${result.importedCount} addon${result.importedCount !== 1 ? 's' : ''}`);
      
      // Refresh addons data
      try {
        const [groupAddonsData, stremioAddonsData] = await Promise.all([
          api.getUserGroupAddons(params.id as string).catch(() => []),
          api.getUserStremioAddons(params.id as string).catch((err) => {
            console.error('Failed to fetch Stremio addons:', err);
            return [];
          }),
        ]);
        setGroupAddons(groupAddonsData || []);
        setStremioAddons(stremioAddonsData || []);
      } catch (e) {
        console.error('Failed to refresh addons after import', e);
      }
    } catch (err: any) {
      toast.error(err.message || `Failed to import addons`);
    }
  }, [user, params.id]);

  // Handle group addon drag end for reordering
  const handleGroupAddonDragEnd = useCallback(async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = groupAddons.findIndex(a => a.id === active.id);
    const newIndex = groupAddons.findIndex(a => a.id === over.id);

    if (oldIndex === -1 || newIndex === -1) return;

    // Optimistic update
    const newAddons = arrayMove(groupAddons, oldIndex, newIndex);
    setGroupAddons(newAddons);

    try {
      const groupId = (user.groupIds && user.groupIds.length > 0 ? user.groupIds[0] : user.groupId);
      if (groupId) {
        const stringIds = newAddons.map(a => String(a.id));
        await api.reorderGroupAddons(groupId, stringIds);
        toast.success('Group addon order updated');
      }
    } catch (err: any) {
      setGroupAddons(groupAddons);
      toast.error(err.message || 'Failed to update addon order');
    }
  }, [groupAddons, user]);

  // Handle account addon drag end for reordering. Item ids are the addon's
  // own transportUrl (stable, already unique) - looked up via findIndex
  // rather than baking the current index into the id itself, which is what
  // this used to do (`${index}-${transportUrl}`). That broke dnd-kit: every
  // reorder changes every item's index, so the id of every OTHER item in
  // the list also changed on each render, invalidating dnd-kit's item-
  // identity tracking mid-drag - confirmed real, reported as the drag
  // "acting weird" (items jumping to wrong spots, drops landing in the
  // wrong place). The Group Addons list above never had this bug since it
  // already used addon.id (genuinely stable) as its item id.
  const handleStremioAddonDragEnd = useCallback(async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = stremioAddons.findIndex(a => a.transportUrl === active.id);
    const newIndex = stremioAddons.findIndex(a => a.transportUrl === over.id);

    if (oldIndex === -1 || newIndex === -1) return;

    // Optimistic update
    const newAddons = arrayMove(stremioAddons, oldIndex, newIndex);
    setStremioAddons(newAddons);

    try {
      const orderedNames = newAddons.map(a => a.manifest?.name || 'Unknown');
      await api.reorderUserStremioAddons(params.id as string, orderedNames);
      toast.success('Addon order updated');
    } catch (err: any) {
      // Revert on error
      setStremioAddons(stremioAddons);
      toast.error(err.message || 'Failed to update addon order');
    }
  }, [params.id, stremioAddons]);

  // On a TV the remote lands on the first reachable piece, so Sync comes first
  // in the page's order and the Active switch is placed first on screen only.
  // The remote picks its first stop by where things sit, though, so Sync is
  // also named as the starting stop (PersonTVPage).
  const activeSwitch = (
    <div className="flex items-center gap-2">
      <span className="text-sm text-muted">Active</span>
      <ToggleSwitch
        checked={user?.isActive !== false}
        onChange={handleToggleActive}
        size="sm"
      />
    </div>
  );
  const detailActions = (
    <div className="flex items-center gap-3 flex-wrap justify-end">
      {!isTV && activeSwitch}
      {/* Sync puts the group's addons into a Stremio or Nuvio account; a
          Jellyfin, AIOStreams or AIOMetadata sign-in has no addon list. */}
      {user && hasAddonList(user) && (() => {
        const btn = (
          <Button
            variant="glass"
            leftIcon={<ArrowPathIcon className={`w-5 h-5 ${isSyncing ? 'animate-spin' : ''}`} />}
            onClick={() => setIsSyncPreviewOpen(true)}
            isLoading={isSyncing}
          >
            Sync
          </Button>
        );
        return isTV ? <TVFocusable focusKey={PERSON_SYNC_KEY} onEnterPress={() => setIsSyncPreviewOpen(true)}>{btn}</TVFocusable> : btn;
      })()}
      {(() => {
        const btn = (
          <Button
            variant="glass"
            leftIcon={<ArrowDownTrayIcon className="w-5 h-5" />}
            onClick={handleImport}
          >
            Import
          </Button>
        );
        return isTV ? <TVFocusable onEnterPress={handleImport}>{btn}</TVFocusable> : btn;
      })()}
      {(() => {
        const btn = (
          <Button
            variant="danger"
            leftIcon={<TrashIcon className="w-5 h-5" />}
            onClick={() => setIsDeleteModalOpen(true)}
          >
            Delete
          </Button>
        );
        return isTV ? <TVFocusable onEnterPress={() => setIsDeleteModalOpen(true)}>{btn}</TVFocusable> : btn;
      })()}
      {isTV && <TVFocusable className="order-first" onEnterPress={handleToggleActive}>{activeSwitch}</TVFocusable>}
    </div>
  );

  const renderSyncDebug = () => (
                <div className="p-4 rounded-xl bg-surface border border-yellow-500/30">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="font-semibold text-yellow-400">Sync Debug Info</h3>
                    {syncPlan && (
                      <Badge variant={syncPlan.alreadySynced ? 'success' : 'error'} size="sm">
                        {syncPlan.alreadySynced ? 'Synced' : 'Unsynced'}
                      </Badge>
                    )}
                  </div>
                  {syncPlanLoading && <div className="text-sm text-muted">Loading...</div>}
                  {syncPlanError && <div className="text-sm text-red-400">Error: {syncPlanError}</div>}
                  {syncPlan && (
                    <>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                          <h4 className="text-sm font-medium text-muted mb-2">Current Addons ({syncPlan.currentCount})</h4>
                          <div className="max-h-48 overflow-y-auto space-y-1">
                            {syncPlan.current.map((addon, idx) => (
                              <div key={idx} className="text-xs font-mono bg-surface-hover p-2 rounded break-all">
                                <span className="text-primary">{addon.name}</span>
                                <div className="text-muted truncate">{addon.transportUrl}</div>
                                <div className="text-xs text-gray-500 truncate" title={addon.fingerprint}>
                                  FP: {addon.fingerprint.substring(0, 50)}...
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div>
                          <h4 className="text-sm font-medium text-muted mb-2">Desired Addons ({syncPlan.desiredCount})</h4>
                          <div className="max-h-48 overflow-y-auto space-y-1">
                            {syncPlan.desired.map((addon, idx) => (
                              <div key={idx} className="text-xs font-mono bg-surface-hover p-2 rounded break-all">
                                <span className="text-green-400">{addon.name}</span>
                                <div className="text-muted truncate">{addon.transportUrl}</div>
                                <div className="text-xs text-gray-500 truncate" title={addon.fingerprint}>
                                  FP: {addon.fingerprint.substring(0, 50)}...
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                      <button
                        onClick={refreshSyncPlan}
                        className="mt-3 mr-2 px-3 py-1 text-xs bg-surface-hover hover:bg-primary-solid hover:text-white rounded transition-colors"
                      >
                        Refresh
                      </button>
                      <button
                        onClick={() => {
                          const text = JSON.stringify({ current: syncPlan.current, desired: syncPlan.desired }, null, 2);
                          copyToClipboard(text);
                          toast.success('Copied to clipboard');
                        }}
                        className="mt-3 px-3 py-1 text-xs bg-surface-hover hover:bg-primary-solid hover:text-white rounded transition-colors"
                      >
                        Copy
                      </button>
                    </>
                  )}
                </div>
  );

  const renderTrackingBody = () => (
    <>
                <div className="flex items-center justify-between gap-4 flex-wrap py-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${user.simklConnected ? 'bg-success-muted' : 'bg-primary-muted'}`}>
                      <ArrowPathIcon className={`w-5 h-5 ${user.simklConnected ? 'text-success' : 'text-primary'}`} />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="font-semibold text-default">SIMKL</h4>
                        {user.simklConnected && <Badge variant="success" size="sm">Linked</Badge>}
                      </div>
                      <p className="text-sm text-muted">
                        {user.simklConnected
                          ? `Watch history syncs both ways with SIMKL${user.simklConnectedAt ? ` since ${new Date(user.simklConnectedAt).toLocaleDateString()}` : ''}.`
                          : 'Pull watch history from SIMKL and push everything this user watches back to it - a two-way sync, checked every 30 minutes.'}
                      </p>
                    </div>
                  </div>
                  {user.simklConnected ? (() => {
                    const disconnectSimkl = async () => {
                      if (!confirm('Disconnect SIMKL? Watch history already pulled stays in place, only the link stops.')) return;
                      setIsDisconnectingSimkl(true);
                      try {
                        await api.disconnectSimkl(user.id);
                        toast.success('SIMKL disconnected');
                        setUser((prev: any) => prev ? { ...prev, simklConnected: false, simklConnectedAt: null } : prev);
                      } catch (err: any) {
                        toast.error(err.message || 'Failed to disconnect SIMKL');
                      } finally {
                        setIsDisconnectingSimkl(false);
                      }
                    };
                    const btn = (
                      <Button
                        variant="ghost"
                        size="sm"
                        isLoading={isDisconnectingSimkl}
                        onClick={disconnectSimkl}
                      >
                        Disconnect
                      </Button>
                    );
                    return isTV ? <TVFocusable onEnterPress={disconnectSimkl}>{btn}</TVFocusable> : btn;
                  })() : (() => {
                    const btn = (
                      <Button variant="primary" size="sm" leftIcon={<LinkIcon className="w-4 h-4" />} onClick={() => setIsSimklModalOpen(true)}>
                        Link SIMKL
                      </Button>
                    );
                    return isTV ? <TVFocusable onEnterPress={() => setIsSimklModalOpen(true)}>{btn}</TVFocusable> : btn;
                  })()}
                </div>

                <div className="border-t" style={{ borderColor: 'var(--color-surface-border)' }} />

                {/* SlickTrax Addon - SlickSync AS a Stremio addon: one
                    per-user manifest URL serving Continue Watching /
                    Watchlist / Catalogs as live rows inside Stremio and
                    Nuvio. Enabled here, installed by the next sync. */}
                <div className="py-3">
                  <div className="flex items-center justify-between gap-4 flex-wrap">
                    <div className="flex items-center gap-3">
                      <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${user.traxAddonEnabled ? 'bg-success-muted' : 'bg-primary-muted'}`}>
                        <PuzzlePieceIcon className={`w-5 h-5 ${user.traxAddonEnabled ? 'text-success' : 'text-primary'}`} />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <h4 className="font-semibold text-default">SlickTrax Addon</h4>
                          {user.traxAddonEnabled && <Badge variant="success" size="sm">Enabled</Badge>}
                        </div>
                        <p className="text-sm text-muted">
                          {user.traxAddonEnabled
                            ? 'Continue Watching, Watchlist and Catalogs appear as rows inside Stremio/Nuvio. Kept installed by sync.'
                            : 'Put SlickTrax inside the apps: Continue Watching, Watchlist and every Catalog as real rows on this user\'s devices.'}
                        </p>
                        {user.traxAddonEnabled && traxManifestUrl && (
                          <button
                            type="button"
                            className="mt-1 text-xs text-muted hover:text-default underline underline-offset-2 break-all text-left"
                            title="Copy manifest URL"
                            onClick={async () => { (await copyToClipboard(traxManifestUrl)) ? toast.success('Manifest URL copied') : toast.error('Couldn’t copy the link', { line: 'Select the text and copy it by hand.' }); }}
                          >
                            {traxManifestUrl}
                          </button>
                        )}
                      </div>
                    </div>
                    {(() => {
                      const btn = (
                        <Button
                          variant={user.traxAddonEnabled ? 'ghost' : 'primary'}
                          size="sm"
                          isLoading={isTogglingTrax}
                          onClick={handleToggleTraxAddon}
                        >
                          {user.traxAddonEnabled ? 'Disable' : 'Enable'}
                        </Button>
                      );
                      return isTV ? <TVFocusable onEnterPress={handleToggleTraxAddon}>{btn}</TVFocusable> : btn;
                    })()}
                  </div>

                  {user.traxAddonEnabled && (
                    <TraxFollowCatalogsRow userId={user.id} name={user.username || user.name || 'them'} isTV={isTV} />
                  )}

                  {user.traxAddonEnabled && (
                    <TraxHideWatchedRow userId={user.id} name={user.username || user.name || 'them'} isTV={isTV} />
                  )}

                  {user.traxAddonEnabled && (
                    <div className="pl-13">
                      <TraxRowsEditor userId={user.id} />
                    </div>
                  )}
                </div>

                <div className="border-t" style={{ borderColor: 'var(--color-surface-border)' }} />

                {/* AIOStreams watch history - the Watch State exchange.
                    See server/utils/watchState.js. */}
                <WatchStateRow userId={user.id} />

                {/* Played marks pushed to their real Jellyfin server; only
                    shows for someone who has one. */}
                <MarkPlayedRow userId={user.id} />

                {/* Opt-in: Vault key changes reach their AIOStreams setup. */}
                <AioRotateKeysRow userId={user.id} name={user.username || user.name || 'them'} />
    </>
  );

  const renderHistoryBody = () => (
    <>
                <div className="flex items-center justify-between mb-4">
                  <div>
                    {/* Each service is linked straight to its own export
                        page. Telling someone to "go to Settings -> Data"
                        still leaves them hunting through a site they may
                        not use often; the link just takes them there. */}
                    <p className="text-sm text-muted mt-0.5">
                      Bring in an export from another service &mdash; get yours from{' '}
                      <a href="https://www.imdb.com/exports/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">IMDb</a>,{' '}
                      <a href="https://letterboxd.com/settings/data/" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Letterboxd</a>, or{' '}
                      <a href="https://trakt.tv/settings/data" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Trakt</a>.
                    </p>
                    <p className="text-sm text-muted mt-1">
                      IMDb and Letterboxd give you a CSV you can import directly. Trakt gives you a ZIP &mdash; unzip it and select every file inside at once; only the history and ratings JSON actually carry anything importable, everything else is skipped automatically. Netflix (Account &rarr; Viewing activity &rarr; Download all), TV Time, Plex/Tautulli and Movary CSV exports work through the same button too. Movies and their ratings are imported; episode history is skipped. You can also export this user&apos;s history as a Letterboxd-compatible CSV.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {/* A file chooser cannot be driven from a TV remote, so the import is left out there; Export CSV stays. */}
                  {!isTV && (
                    <>
                      {!v2 && (
                        <HistoryImportFlow
                          ref={historyImportFlowRef}
                          anchorRef={historyImportBtnRef}
                          open={historyImportOpen}
                          onOpen={() => setHistoryImportOpen(true)}
                          onClose={() => setHistoryImportOpen(false)}
                          send={(kind, file) => api.importUserHistory(params.id as string, file, kind === 'preview')}
                          title="Import watch history"
                          owner="their"
                        />
                      )}
                      <Button
                        ref={historyImportBtnRef}
                        variant="secondary"
                        size="sm"
                        leftIcon={<ArrowUpTrayIcon className="w-4 h-4" />}
                        onClick={() => { importAnchorRef.current = historyImportBtnRef.current; historyImportFlowRef.current?.pick(); }}
                      >
                        Import history
                      </Button>
                    </>
                  )}
                  {(() => {
                    const btn = (
                      <Button
                        variant="secondary"
                        size="sm"
                        leftIcon={<ArrowDownTrayIcon className="w-4 h-4" />}
                        onClick={handleExportHistory}
                        isLoading={isExportingHistory}
                      >
                        Export CSV
                      </Button>
                    );
                    return isTV ? <TVFocusable onEnterPress={handleExportHistory}>{btn}</TVFocusable> : btn;
                  })()}
                </div>
    </>
  );

  const renderGroupAddonsCard = () => (
                  <Card padding="lg">
                    <div className="flex items-center justify-between mb-6">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-primary/20">
                          <PuzzlePieceIcon className="w-5 h-5 text-primary" />
                        </div>
                        <div>
                          <h3 className="text-lg font-semibold text-default">Group Addons</h3>
                          <p className="text-sm text-muted">
                            {groupAddons.length} addon{groupAddons.length !== 1 ? 's' : ''} from your group
                            {excludedAddonIds.size > 0 && ` • ${excludedAddonIds.size} excluded`}
                          </p>
                        </div>
                      </div>
                      {(() => {
                        const btn = (
                          <Button variant="ghost" size="sm" onClick={() => refreshGroupAddons(true)} disabled={isRefreshingAddons} title="Refresh addons">
                            <ArrowPathIcon className={`w-4 h-4 ${isRefreshingAddons ? 'animate-spin' : ''}`} />
                          </Button>
                        );
                        return isTV ? <TVFocusable onEnterPress={() => refreshGroupAddons(true)}>{btn}</TVFocusable> : btn;
                      })()}
                    </div>

                    {groupAddons.length > 0 ? (
                      <DraggableList
                        items={groupAddons.map(addon => addon.id)}
                        onDragEnd={handleGroupAddonDragEnd}
                        renderItem={({ id, dragHandleProps, itemProps, isDragging }) => {
                          const addon = groupAddons.find(a => a.id === id);
                          if (!addon) return null;
                          const isExcluded = excludedAddonIds.has(addon.id);
                          return (
                            <motion.div
                              ref={itemProps.ref}
                              style={itemProps.style}
                              className={`flex items-center gap-3 p-4 rounded-xl border transition-all group bg-surface-hover hover:bg-surface ${
                                isExcluded ? 'opacity-50 border-default' : 'border-default hover:border-primary'
                              } ${isDragging ? 'shadow-lg ring-2 ring-primary' : ''}`}
                            >
                              <div {...dragHandleProps} className="cursor-grab active:cursor-grabbing p-1 rounded hover:bg-surface-hover">
                                <Bars3Icon className="w-5 h-5 text-subtle" />
                              </div>
                              <TVLink
                                href={`/addons/${addon.id}`}
                                className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer"
                                focusWrapperClassName="flex-1 min-w-0"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="w-10 h-10 rounded-lg bg-primary-muted flex items-center justify-center shrink-0">
                                  {(addon as any).customLogo ? (
                                    <img src={(addon as any).customLogo} alt={addon.name} className="w-6 h-6 object-contain" />
                                  ) : addon.logo ? (
                                    <img src={addon.logo} alt={addon.name} className="w-6 h-6 object-contain" />
                                  ) : (
                                    <PuzzlePieceIcon className="w-5 h-5 text-primary" />
                                  )}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1">
                                    <h4 className={`font-medium break-words flex-1 min-w-[10rem] ${isExcluded ? 'text-muted line-through' : 'text-default'}`}>
                                      {addon.name}
                                    </h4>
                                    {addon.version && <VersionBadge version={addon.version} size="sm" />}
                                    {(addon as any).isBackup && <Badge variant="warning" size="sm" title={`Primary (${(addon as any).primaryAddonName}) is offline`}>Backup</Badge>}
                                    {isExcluded && <Badge variant="error" size="sm">Excluded</Badge>}
                                  </div>
                                  {(addon as any).isBackup && (addon as any).primaryAddonName && (
                                    <p className="text-xs text-warning truncate mb-1">Primary offline: {(addon as any).primaryAddonName}</p>
                                  )}
                                  {addon.description && (
                                    <p className="text-xs text-muted truncate mb-1">{addon.description}</p>
                                  )}
                                  {addon.resources && addon.resources.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 mt-1">
                                      {addon.resources.slice(0, 4).map((res: string) => (
                                        <ResourceBadge key={res} resource={res} />
                                      ))}
                                      {addon.resources.length > 4 && (
                                        <Badge variant="muted" size="sm" className="bg-surface">+{addon.resources.length - 4}</Badge>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </TVLink>
                              {(() => {
                                const btn = (
                                  <button
                                    onClick={() => handleToggleExclude(addon.id)}
                                    className={`p-2 rounded-lg transition-colors ${
                                      isExcluded ? 'text-error bg-error-muted' : 'text-muted hover:text-error hover:bg-error-muted'
                                    }`}
                                  >
                                    {isExcluded ? <ArrowPathIcon className="w-4 h-4" /> : <XMarkIcon className="w-4 h-4" />}
                                  </button>
                                );
                                return isTV ? <TVFocusable onEnterPress={() => handleToggleExclude(addon.id)}>{btn}</TVFocusable> : btn;
                              })()}
                            </motion.div>
                          );
                        }}
                      />
                    ) : (
                      <div className="text-center py-8">
                        <PuzzlePieceIcon className="w-12 h-12 mx-auto mb-4 text-muted opacity-50" />
                        <p className="text-muted">No group addons assigned</p>
                        <p className="text-sm text-subtle mt-1">Join a group to get addons synced</p>
                      </div>
                    )}
                  </Card>
  );

  const renderAccountAddonsCard = () => (
                  <Card padding="lg">
                    <div className="flex items-center justify-between mb-6">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-secondary/20">
                          <FolderIcon className="w-5 h-5 text-secondary" />
                        </div>
                        <div>
                          <h3 className="text-lg font-semibold text-default">Account Addons</h3>
                          <p className="text-sm text-muted">
                            {providerAddonsLoading ? 'Loading addons...' : (<>
                              {stremioAddons.length} addon{stremioAddons.length !== 1 ? 's' : ''} in your account
                              {stremioAddons.length > 0 && ' • Drag to reorder'}
                            </>)}
                          </p>
                        </div>
                      </div>
                      {stremioAddons.length > 0 && (
                        (() => {
                          const btn = (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={handleResetStremioAddons}
                            >
                              Clear All
                            </Button>
                          );
                          return isTV ? <TVFocusable onEnterPress={handleResetStremioAddons}>{btn}</TVFocusable> : btn;
                        })()
                      )}
                    </div>

                    {stremioAddons.length > 0 ? (
                      <DraggableList
                        items={stremioAddons.map((addon) => addon.transportUrl)}
                        onDragEnd={handleStremioAddonDragEnd}
                        renderItem={({ id, dragHandleProps, itemProps, isDragging }) => {
                          const index = stremioAddons.findIndex((a) => a.transportUrl === id);
                          if (index === -1) return null;
                          const addon = stremioAddons[index];
                          const name = addon.manifest?.name || 'Unknown Addon';
                          const version = addon.manifest?.version;
                          const description = addon.manifest?.description;
                          const logo = addon.manifest?.logo;
                          const isProtected = protectedAddonNames.has(addon.manifest?.name || '');
                          // Account Addons are raw entries from the provider's own addon
                          // collection - no SlickSync id of their own, only a transportUrl.
                          // GET /:id/group-addons also returns transportUrl per addon
                          // (despite the Addon TS type's manifestUrl field, which this
                          // endpoint doesn't actually populate) - match on that, through
                          // the same canonicalizer the backend uses everywhere else that
                          // compares two addon URLs, since they rarely match by exact
                          // string equality (http vs https, trailing /manifest.json,
                          // query strings, case). No match ⇒ not a SlickSync-managed
                          // addon, stays unlinked rather than guessing.
                          // A stream addon installed through their pause gate
                          // (/trax/gate/<token>/<addon id>/...) names its addon.
                          const canonicalTransportUrl = canonicalizeManifestUrl(addon.transportUrl);
                          const gatedId = /\/trax\/gate\/[a-f0-9]+\/([^/?#]+)\//i.exec(addon.transportUrl || '')?.[1];
                          const matchedAddon = groupAddons.find((ga) => (gatedId ? (ga as any).id === gatedId : canonicalizeManifestUrl((ga as any).transportUrl) === canonicalTransportUrl));
                          const content = (
                            <>
                              <div className="w-10 h-10 rounded-lg bg-primary-muted flex items-center justify-center shrink-0">
                                {logo ? (
                                  <img src={logo} alt={name} className="w-6 h-6 object-contain" />
                                ) : (
                                  <PuzzlePieceIcon className="w-5 h-5 text-primary" />
                                )}
                              </div>
                              <div className="flex-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1">
                                  <h4 data-fx-name="" className="font-medium text-default break-words flex-1 min-w-[10rem]">
                                    {name}
                                    {syncChanged.added.has(addon.transportUrl) && <span className="fx-pill fx-pill-add">New</span>}
                                    {syncChanged.removed.has(addon.transportUrl) && <span className="fx-pill fx-pill-gone">Removed</span>}
                                  </h4>
                                  {version && <VersionBadge version={version} size="sm" />}
                                  {isProtected && (
                                    <Badge variant="success" size="sm">
                                      <ShieldCheckIcon className="w-3 h-3 mr-1" />
                                      Protected
                                    </Badge>
                                  )}
                                  {/* Cinemeta is the one addon on every
                                      account whose parts are worth removing
                                      individually - its catalogs sit at the
                                      top of the home screen and its metadata
                                      overrides addons installed to replace
                                      it. The row says when it has been
                                      patched, and the button leads to
                                      putting it back. */}
                                  {/cinemeta/i.test(addon.transportUrl || '') && cinemetaPatched && (
                                    <Badge variant="warning" size="sm">Patched</Badge>
                                  )}
                                  {/cinemeta/i.test(addon.transportUrl || '') && cinemetaState?.installed && cinemetaState?.supported !== false && (
                                    <button
                                      type="button"
                                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setCinemetaOpen(true); }}
                                      className="text-xs px-2 py-0.5 rounded-md transition-colors shrink-0"
                                      style={{ color: 'var(--color-text-muted)', background: 'var(--color-surface-hover)' }}
                                    >
                                      {cinemetaPatched ? 'Edit patch' : 'Patch'}
                                    </button>
                                  )}
                                </div>
                                {description && <p className="text-xs text-muted truncate mb-1">{description}</p>}
                                {addon.manifest?.resources && addon.manifest.resources.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5 mt-1">
                                    {addon.manifest.resources.slice(0, 4).map((res: any) => {
                                      const resName = typeof res === 'string' ? res : res.name;
                                      return <ResourceBadge key={resName} resource={resName} />;
                                    })}
                                    {addon.manifest.resources.length > 4 && (
                                      <Badge variant="muted" size="sm" className="bg-surface">+{addon.manifest.resources.length - 4}</Badge>
                                    )}
                                  </div>
                                )}
                              </div>
                            </>
                          );
                          return (
                            <motion.div
                              ref={itemProps.ref}
                              style={itemProps.style}
                              className={`flex items-center gap-3 p-4 rounded-xl bg-surface-hover hover:bg-surface transition-all border border-default group ${
                                isDragging ? 'shadow-lg ring-2 ring-primary' : ''
                              }${syncChanged.added.has(addon.transportUrl) ? ' fx-new' : ''}${syncChanged.removed.has(addon.transportUrl) ? ' fx-gone' : ''}`}
                              {...(syncChanged.removed.has(addon.transportUrl) ? { 'data-fx-gone': '' } : {})}
                            >
                              <div {...dragHandleProps} className="cursor-grab active:cursor-grabbing p-1 rounded hover:bg-surface-hover">
                                <Bars3Icon className="w-5 h-5 text-subtle" />
                              </div>
                              {matchedAddon ? (
                                <TVLink
                                  href={`/addons/${matchedAddon.id}`}
                                  className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer"
                                  focusWrapperClassName="flex-1 min-w-0"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {content}
                                </TVLink>
                              ) : (
                                <div className="flex items-center gap-3 flex-1 min-w-0">
                                  {content}
                                </div>
                              )}
                              <div className="flex items-center gap-1 hover-reveal transition-opacity">
                                {(() => {
                                  const btn = (
                                    <button
                                      onClick={() => handleToggleProtect(name)}
                                      className={`p-2 rounded-lg transition-colors ${
                                        isProtected ? 'text-success hover:bg-success-muted' : 'text-muted hover:text-success hover:bg-success-muted'
                                      }`}
                                    >
                                      <ShieldCheckIcon className="w-4 h-4" />
                                    </button>
                                  );
                                  return isTV ? <TVFocusable onEnterPress={() => handleToggleProtect(name)}>{btn}</TVFocusable> : btn;
                                })()}
                                {(() => {
                                  const btn = (
                                    <button
                                      onClick={() => handleRemoveStremioAddon(addon.transportUrl)}
                                      className="p-2 rounded-lg text-muted hover:text-error hover:bg-error-muted transition-colors"
                                    >
                                      <XMarkIcon className="w-4 h-4" />
                                    </button>
                                  );
                                  return isTV ? <TVFocusable onEnterPress={() => handleRemoveStremioAddon(addon.transportUrl)}>{btn}</TVFocusable> : btn;
                                })()}
                              </div>
                            </motion.div>
                          );
                        }}
                      />
                    ) : (
                      <div className="text-center py-8">
                        <PuzzlePieceIcon className="w-12 h-12 mx-auto mb-4 text-muted opacity-50" />
                        <p className="text-muted">No addons on their {user ? providerLabel(user) : ''} account</p>
                        <p className="text-sm text-subtle mt-1">Sync the user to populate their addons</p>
                      </div>
                    )}
                  </Card>
  );

  // ---- Page design v2 ----
  const renderV2 = () => {
    const name = user.username || user.name || 'User';
    const groupName = groups.find((g) => g.id === (user.groupIds?.[0] || user.groupId))?.name;
    // An open session counts as watching unless a Now Playing row for the same
    // title says it is paused or only last seen.
    const isPaused = ownPlaying?.state === 'paused';
    const liveSession = userSessions.find((s: { endTime?: string | null; isActive?: boolean; item?: OwnRow['item'] }) => (!s.endTime || s.isActive)
      && (ownPlaying || !ownRows.some((n) => n.item?.id === s.item?.id || n.item?.name === s.item?.name)));
    const rowTitle = (!ownPlaying?.row.item?.titlePending && ownPlaying?.row.item?.name) || '';
    const watchingTitle: string | undefined = rowTitle || liveSession?.item?.name || ownPlaying?.row.item?.name;
    const watchingNow = !!ownPlaying || !!liveSession;
    const needsFix = !!user.providerConnectionError;
    let tone: V2Tone = 'ok';
    let words = 'All synced';
    if (needsFix) { tone = 'warn'; words = 'Needs a fix'; }
    else if (user.isActive === false) { tone = 'off'; words = 'Switched off'; }
    else if (isPaused) { tone = 'paused'; words = 'Paused'; }
    else if (watchingNow) { tone = 'live'; words = 'Watching now'; }

    const email = hideSensitive && !showEmail ? '••••••••' : displayEmail(user.email);
    const factBits = [
      groupName ? `${groupName} group` : 'No group',
      user.expiresAt ? `ends ${new Date(user.expiresAt).toLocaleDateString()}` : 'never ends',
      user.createdAt ? `added ${new Date(user.createdAt).toLocaleDateString()}` : null,
      `${formatMinutes(absoluteTotalMinutes)} watched in total`,
      user.providerType === 'jellyfin' && (user.jellyfinServer || user.jellyfinUserName)
        ? `${user.jellyfinUserName ? `${user.jellyfinUserName} on ` : ''}${user.jellyfinServer || ''}${user.aioConfigWatched ? ' · watched for changes' : ''}`
        : null,
    ].filter(Boolean) as string[];
    const facts = (
      <>
        {factBits.join(' · ')}
        {email && <span> · {email}</span>}
        {hideSensitive && email && (
          <button
            type="button"
            onClick={() => setShowEmail(!showEmail)}
            className="ml-1.5 align-middle p-0.5 rounded text-muted hover:text-primary"
            title={showEmail ? 'Hide email' : 'Show email'}
            aria-label={showEmail ? 'Hide email' : 'Show email'}
          >
            {showEmail ? <EyeSlashIcon className="w-4 h-4" /> : <EyeIcon className="w-4 h-4" />}
          </button>
        )}
      </>
    );

    const more: V2MenuItem[] = [
      { label: 'Import watch history', icon: <ArrowUpTrayIcon className="w-4 h-4" />, onClick: () => { importAnchorRef.current = headRef.current; historyImportFlowRef.current?.pick(); } },
      { label: 'Import addons from their account', icon: <ArrowDownTrayIcon className="w-4 h-4" />, onClick: handleImport },
      { label: user.isActive === false ? 'Switch on' : 'Switch off', icon: <BoltIcon className="w-4 h-4" />, onClick: handleToggleActive },
      ...(!mergeInfo ? [{ label: 'Merge with another sign-in', icon: <LinkIcon className="w-4 h-4" />, onClick: openMergePicker }] : []),
      { label: 'Edit details', icon: <PencilIcon className="w-4 h-4" />, onClick: () => setIsEditDetailsOpen(true) },
      { label: 'Delete', icon: <TrashIcon className="w-4 h-4" />, danger: true, onClick: () => setIsDeleteModalOpen(true) },
    ];

    const syncing = isSyncing;
    // On a phone: Sync and the ⋯ menu share the first row; Limits and Caught up
    // sit side by side under them, half the width each. From sm up the wrappers
    // vanish (contents) and the buttons run in one row, ⋯ last, as before.
    const actions = (
      <>
        <div className="flex items-center gap-2 max-sm:w-full sm:contents">
          {needsFix && <V2Button primary onClick={() => setIsReconnectModalOpen(true)}>Fix sign-in</V2Button>}
          {hasAddons && (
            <V2Button primary={!needsFix} onClick={() => setIsSyncPreviewOpen(true)} disabled={syncing} icon={<ArrowPathIcon className={`w-4 h-4${syncing ? ' animate-spin' : ''}`} />}>
              {syncing ? 'Syncing' : 'Sync'}
            </V2Button>
          )}
          <span className="max-sm:ml-auto sm:order-last"><V2MoreMenu items={more} /></span>
        </div>
        <div className="grid grid-cols-2 gap-2 max-sm:w-full sm:contents">
          <div className="min-w-0 sm:contents max-sm:[&>span]:flex max-sm:[&>span]:w-full max-sm:[&_button]:w-full max-sm:[&_button]:justify-between">
            <LimitsButton id={user.id} name={name} size="md" onPickGroup={() => setIsEditDetailsOpen(true)} onReconnect={() => setIsReconnectModalOpen(true)} />
          </div>
          <div className="min-w-0 sm:contents max-sm:[&>span]:flex max-sm:[&>span]:w-full max-sm:[&_button]:w-full max-sm:[&_button]:justify-between">
            <CatchUpButton userId={user.id} name={name} hasServer={user.providerType === 'jellyfin'} />
          </div>
        </div>
      </>
    );

    const lead = (
      <button type="button" onClick={() => setShowAvatarPicker(true)} className="rounded-2xl transition-transform hover:scale-105" aria-label="Change picture" title="Change picture">
        <UserAvatar
          userId={user.id}
          name={name}
          email={user.email}
          src={user.avatarUrl}
          useGravatar={user.useGravatar}
          size="2xl"
          colorIndex={user.colorIndex || 0}
          className="w-16 h-16 rounded-2xl"
          avatarClassName="rounded-2xl"
        />
      </button>
    );
    const pill = (
      <span className="inline-flex items-center gap-1.5">
        <Badge variant={providerBadgeVariant(user)} size="sm">{providerLabel(user)}</Badge>
        {user.profileOwner ? (
          <ProfileOwnerPill owner={user.profileOwner} name={user.username || user.name} />
        ) : (
          <>
            {user.providerType === 'nuvio' && (user.nuvioProfileId ?? 1) !== 1 && <Badge variant="secondary" size="sm">Profile {user.nuvioProfileId}</Badge>}
            {user.stremioProfileId && <Badge variant="secondary" size="sm">Profile</Badge>}
          </>
        )}
      </span>
    );

    const watchedLine = (m: number) => `${formatMinutes(Math.round(m))} watched`;
    const topRows = userTopItems.map((it) => ({ key: it.id, name: it.name, poster: it.poster, type: it.type, line: watchedLine(it.watchTime) }));
    const recentRows = userRecentActivity.map((s, i) => ({
      key: `${s.id}-${i}`,
      name: s.item.name,
      poster: s.item.poster,
      type: s.item.type,
      live: !!s.isActive,
      line: [
        s.item.type === 'series' && s.item.season ? `S${s.item.season} E${s.item.episode}` : null,
        new Date(s.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        s.durationSeconds > 0 ? formatMinutes(Math.round(s.durationSeconds / 60)) : null,
      ].filter(Boolean).join(' · '),
    }));

    const toolIcon = (I: React.ComponentType<React.SVGProps<SVGSVGElement>>) => <I className="w-[18px] h-[18px]" />;
    const aio = user.providerType === 'jellyfin' && user.jellyfinServerKind === 'aiostreams';
    const realJellyfin = user.providerType === 'jellyfin' && (user.jellyfinServerKind || 'jellyfin') === 'jellyfin';
    const tiles: React.ReactNode[] = [];
    if (user.providerType === 'jellyfin') tiles.push(<PillTool key="tv" icon={toolIcon(TvIcon)} title="Sign in a TV" line="Show a code on their TV"><SignInTvButton userId={user.id} name={name} /></PillTool>);
    if (user.providerType === 'nuvio') tiles.push(<PillTool key="tv" icon={toolIcon(TvIcon)} title="Sign in a TV" line="Show a code on their Nuvio TV"><SignInNuvioTvButton userId={user.id} name={name} /></PillTool>);
    if (!mergeInfo) tiles.push(<V2ToolTile key="merge" icon={toolIcon(ArrowsRightLeftIcon)} title="Same person elsewhere?" line="Merge with their Stremio, Nuvio, Jellyfin or AIOStreams sign-in" onClick={openMergePicker} />);
    tiles.push(<V2ToolTile key="history" icon={toolIcon(ArrowUpTrayIcon)} title="History in and out" line="IMDb, Letterboxd, Trakt, Netflix… or take a copy" onClick={() => setIsHistoryToolOpen(true)} />);
    tiles.push(<CopyHistoryTool key="copy" userId={user.id} icon={toolIcon(ArrowsRightLeftIcon)} />);
    tiles.push(
      <V2ToolTile
        key="tracking"
        icon={toolIcon(FilmIcon)}
        title="Tracking"
        line={`${user.simklConnected ? 'SIMKL linked' : 'SIMKL not linked'} · SlickTrax ${user.traxAddonEnabled ? 'on' : 'off'}`}
        onClick={() => setIsTrackingOpen(true)}
      />,
    );
    tiles.push(
      <V2ToolTile
        key="household"
        icon={toolIcon(UserCircleIcon)}
        title="Leave out of household numbers"
        line="For a test or guest person: stops counting in household totals, Top Viewers and Wrapped"
        state={(
          <ToggleSwitch
            checked={!!user.excludeFromHouseholdStats}
            title="Leave out of household numbers"
            onChange={async () => {
              const v = !user.excludeFromHouseholdStats;
              try {
                await api.setHouseholdStats(user.id, v);
                setUser((prev: typeof user) => (prev ? { ...prev, excludeFromHouseholdStats: v } : prev));
                toast.success(v ? `${user.username} is left out of household numbers` : `${user.username} counts in household numbers again`);
              } catch (err) {
                toast.error((err as Error)?.message || 'Could not change that');
              }
            }}
          />
        )}
      />,
    );
    if (aio) {
      // One tile, the same box as the classic page's pill: Health | History.
      tiles.push(<PillTool key="aiostreams" icon={toolIcon(ShieldCheckIcon)} title="AIOStreams" line="Health, and every version of their setup"><AioStreamsButton userId={user.id} name={name} /></PillTool>);
    }
    if (user.providerType === 'jellyfin' && user.jellyfinServerKind === 'aiometadata') {
      tiles.push(<PillTool key="aiometadata" icon={toolIcon(ShieldCheckIcon)} title="AIOMetadata" line="Every version of their setup"><AioStreamsButton userId={user.id} name={name} kind="aiometadata" /></PillTool>);
    }
    const syncAccount = personSyncAccount(user, mergeInfo);
    if (syncAccount) tiles.push(<PillTool key="synchistory" icon={toolIcon(ClockIcon)} title="Sync history" line="What each sync changed, and when"><SyncHistoryButton userId={user.id} name={name} account={syncAccount} /></PillTool>);
    if (realJellyfin) tiles.push(<PillTool key="devices" icon={toolIcon(TvIcon)} title="Devices" line="Where they are signed in on their server"><JellyfinDevicesButton userId={user.id} name={name} /></PillTool>);
    tiles.push(
      <V2ToolTile
        key="debug"
        icon={toolIcon(Cog6ToothIcon)}
        title="Sync debug info"
        line="What a sync would change, addon by addon"
        state={showSyncDebug ? 'Hide' : 'Show'}
        onClick={() => {
          if (!showSyncDebug) refreshSyncPlan();
          setShowSyncDebug(!showSyncDebug);
        }}
      />,
    );

    const sectionBody = (key: string) => {
      if (key === 'watching') {
        return (
          <ArrangeSection
            key={key}
            arrange={arrange}
            id="watching"
            title="Watching"
            meta={isPaused ? pausedLine(rowTitle, pausedFor) : watchingTitle ? `Watching ${watchingTitle} now` : undefined}
            actions={<Link href={`/activity?user=${encodeURIComponent(user.username || '')}&period=week`} className="text-[13px] text-muted hover:text-default">All activity</Link>}
          >
            {watchTimeData.length > 0 ? (
              <>
                <WatchTimeChart data={watchTimeData} />
                <details className="v2-box v2-box-pad mt-3">
                  <summary className="cursor-pointer text-sm text-muted">Movies and shows by day</summary>
                  <div className="mt-3"><ContentBreakdownChart data={watchTimeData} /></div>
                </details>
              </>
            ) : (
              <V2Box><p className="text-muted text-sm text-center py-6">No watch time data available</p></V2Box>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
              <V2Box><b className="text-default">Most watched</b><TitleRows rows={topRows} empty="Nothing watched yet" /></V2Box>
              <V2Box><b className="text-default">Recently watched</b><TitleRows rows={recentRows} empty="No recent activity" /></V2Box>
            </div>
          </ArrangeSection>
        );
      }
      if (key === 'addons' && hasAddons) {
        return (
          <ArrangeSection
            key={key}
            arrange={arrange}
            id="addons"
            title="Addons"
            meta={`${groupAddons.length} from ${groupName || 'their group'}${excludedAddonIds.size > 0 ? ` · ${excludedAddonIds.size} excluded` : ''} · ${providerAddonsLoading ? 'loading their own' : `${stremioAddons.length} of their own`}`}
          >
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
              {renderGroupAddonsCard()}
              {renderAccountAddonsCard()}
            </div>
          </ArrangeSection>
        );
      }
      if (key === 'tools') {
        return (
          <ArrangeSection key={key} arrange={arrange} id="tools" title="Tools" meta="used now and then">
            <V2Tiles wide={2}>{tiles}</V2Tiles>
            {showSyncDebug && <div className="mt-4">{renderSyncDebug()}</div>}
            <div className="mt-4 empty:hidden"><HouseholdServersTile userId={user.id} username={user.username} /></div>
            <div className="mt-4 empty:hidden"><NuvioServersTile userId={user.id} /></div>
          </ArrangeSection>
        );
      }
      return null;
    };

    return (
      <>
        <ArrangeBar arrange={arrange} />
        <div ref={headRef} data-fx-person-head="">
          <V2DetailHead
            lead={lead}
            title={(
              <InlineEdit
                value={name}
                onSave={handleUsernameUpdate}
                placeholder="Enter username..."
                maxLength={50}
                className="text-2xl md:text-3xl font-bold font-display"
              />
            )}
            pill={pill}
            status={<V2Status tone={tone}>{words}</V2Status>}
            facts={facts}
            actions={actions}
          />
        </div>
        <div className="empty:hidden mb-4"><SignInOfferBanner userId={user.id} /></div>
        {mergeInfo && (
          <V2Box className="mb-4">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="flex items-center gap-3 min-w-0">
                <UserAvatar
                  userId={`${params.id}-merged-donor`}
                  name={mergeInfo.donorUsername || undefined}
                  email={mergeInfo.donorEmail || undefined}
                  src={mergeInfo.donorAvatarUrl ?? undefined}
                  useGravatar={mergeInfo.donorUseGravatar}
                  colorIndex={mergeInfo.donorColorIndex ?? undefined}
                  size="md"
                />
                <div className="min-w-0">
                  <div className="font-semibold text-default">Merged with {mergeInfo.donorUsername || 'a second account'}</div>
                  <div className="flex items-center gap-2 mt-1 flex-wrap">
                    <Badge variant={providerBadgeVariant({ providerType: mergeInfo.providerType })} size="sm">{providerLabel({ providerType: mergeInfo.providerType })}</Badge>
                    <span className="text-sm text-muted">{mergeInfo.donorEmail || 'Its watch history now lives on this account'}</span>
                  </div>
                </div>
              </div>
              {mergeInfo.undoable ? (
                <Button variant="secondary" size="sm" onClick={() => setIsUndoModalOpen(true)}>Undo merge</Button>
              ) : (
                <p className="text-xs text-muted max-w-xs text-right">Can’t be undone automatically (no archive on file)</p>
              )}
            </div>
          </V2Box>
        )}
        <V2Numbers
          items={[
            { label: 'Today', value: isLoading ? '...' : formatMinutes(liveTodayMinutes) },
            { label: 'This week', value: isLoading ? '...' : formatMinutes(liveWeekMinutes) },
            { label: 'Streak', value: `${streaks?.currentStreak || 0} days`, sub: streaks?.longestStreak ? `best ${streaks.longestStreak}` : undefined },
            { label: 'Per day', value: formatMinutes(Math.round(liveWeekMinutes / 7)), sub: 'this week' },
          ]}
        />
        {arrange.shown.map((key) => sectionBody(key))}
        <HiddenTray arrange={arrange} labelOf={(key) => (key === 'watching' ? 'Watching' : key === 'addons' ? 'Addons' : 'Tools')} />
        <HistoryImportFlow
          ref={historyImportFlowRef}
          anchorRef={importAnchorRef}
          open={historyImportOpen}
          onOpen={() => setHistoryImportOpen(true)}
          onClose={() => setHistoryImportOpen(false)}
          send={(kind, file) => api.importUserHistory(params.id as string, file, kind === 'preview')}
          title="Import watch history"
          owner="their"
        />
        <AvatarPickerModal
          isOpen={showAvatarPicker}
          onClose={() => setShowAvatarPicker(false)}
          name={name}
          currentAvatarUrl={user.avatarUrl}
          currentColorIndex={user.colorIndex || 0}
          onSave={handleAvatarSave}
          serverLabel={isJellyfin(user) ? providerLabel(user) : undefined}
        />
        <Modal isOpen={isTrackingOpen} onClose={() => setIsTrackingOpen(false)} title="Tracking" description="Link this person’s history to an external tracker" size="lg">
          {renderTrackingBody()}
        </Modal>
        <Modal isOpen={isHistoryToolOpen} onClose={() => setIsHistoryToolOpen(false)} title="History in and out" size="lg">
          {renderHistoryBody()}
        </Modal>
      </>
    );
  };

  // Classic page design: the same sections, in this account's arrangement
  // (Arrange button in the header; lib/arrange.tsx). The tabs and the panel
  // under them are one section. Nothing about this shows until arranging.
  const renderClassic = () => {
    const panel = (key: string, label: string, node: React.ReactNode) => (
      <ArrangePanel key={key} arrange={classicArrange} id={key} label={label} ownHeading={false}>{node}</ArrangePanel>
    );
    const sectionOf = (key: string): React.ReactNode => {
      switch (key) {
        case 'hero':
          return panel('hero', 'Profile', (
            <>
            {/* User Hero Section. data-fx-person-head: their card on Users grows into this (lib/cardGrow). */}
            <PageSection className="mb-6 md:mb-8">
              <div data-fx-person-head="">
              <Card padding="md" className="md:lg:p-6">
                <div className="relative">
                  <div className="flex flex-col md:flex-row items-start md:items-center gap-4 md:gap-6">
                    {/* Avatar with Color Picker */}
                    <motion.div
                      ref={avatarRef}
                      initial={{ scale: 0.8, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: 'spring', stiffness: 200 }}
                      className="relative shrink-0"
                    >
                      <div
                        onClick={() => setShowAvatarPicker(true)}
                        className="relative transition-transform cursor-pointer hover:scale-105 group"
                      >
                        <UserAvatar 
                          userId={user.id}
                          name={user.username || user.name || 'User'} 
                          email={user.email}
                          src={user.avatarUrl}
                          useGravatar={user.useGravatar}
                          size="2xl"
                          showRing 
                          colorIndex={user.colorIndex || 0}
                          className="w-16 h-16 md:w-24 md:h-24 rounded-xl md:rounded-2xl shadow-lg ring-2 md:ring-4 ring-[var(--color-bg)]"
                          avatarClassName="rounded-xl md:rounded-2xl"
                        />
                        {/* Edit indicator overlay */}
                        <div className="absolute inset-0 rounded-xl md:rounded-2xl bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
                          <PencilIcon className="w-4 h-4 md:w-6 md:h-6 text-white opacity-0 group-hover:opacity-100 transition-opacity" />
                        </div>
                      </div>
                      <AvatarPickerModal
                        isOpen={showAvatarPicker}
                        onClose={() => setShowAvatarPicker(false)}
                        name={user.username || user.name || 'User'}
                        currentAvatarUrl={user.avatarUrl}
                        currentColorIndex={user.colorIndex || 0}
                        onSave={handleAvatarSave}
                        serverLabel={isJellyfin(user) ? providerLabel(user) : undefined}
                      />
                    </motion.div>

                    {/* Info */}
                    <div className="flex-1 min-w-0 w-full">
                      {/* Name line: the name, then the provider with its sync status
                          right beside it (they wrap together, never apart). */}
                      <div className="flex items-center gap-x-2 gap-y-1.5 mb-2 flex-wrap">
                        <InlineEdit
                          value={user.username || user.name || 'User'}
                          onSave={handleUsernameUpdate}
                          placeholder="Enter username..."
                          maxLength={50}
                          className="text-xl md:text-2xl font-bold font-display"
                        />
                        <span className="inline-flex items-center gap-1.5 flex-wrap">
                          <Badge
                            variant={providerBadgeVariant(user)}
                            size="sm"
                          >
                            {providerLabel(user)}
                          </Badge>
                          {/* Only worth saying when it is not the primary - a
                              Nuvio user that manages profile 1 is the ordinary
                              case and does not need labelling. */}
                          {user.profileOwner ? (
                            <ProfileOwnerPill owner={user.profileOwner} name={user.username || user.name} />
                          ) : (
                            <>
                              {user.providerType === 'nuvio' && (user.nuvioProfileId ?? 1) !== 1 && (
                                <Badge variant="secondary" size="sm">
                                  Profile {user.nuvioProfileId}
                                </Badge>
                              )}
                              {user.stremioProfileId && (
                                <Badge variant="secondary" size="sm">Profile</Badge>
                              )}
                            </>
                          )}
                          <SyncBadge
                            userId={user.id}
                            onSync={async (id) => {
                              setIsSyncing(true);
                              try {
                                await api.syncUser(id);
                                void showSyncChanges();
                                toast.success(`Synced ${user.username || user.name} successfully`);
                              } catch (err: any) {
                                toast.error(err.message || `Failed to sync ${user.username || user.name}`);
                              } finally {
                                setIsSyncing(false);
                              }
                            }}
                            onReconnect={(id) => {
                              setIsReconnectModalOpen(true);
                            }}
                            isSyncing={isSyncing}
                            size="sm"
                          />
                          {streaks?.currentStreak > 0 ? (
                            <Badge variant="warning" size="sm">
                              <FireIcon className="w-3 h-3 mr-1" />
                              {streaks.currentStreak}-day streak
                            </Badge>
                          ) : null}
                        </span>
                      </div>
                      {ownPlaying && (
                        <PlayingLine
                          playing={{ state: ownPlaying.state, row: ownPlaying.row, title: ownPlaying.row.item?.titlePending ? '' : (ownPlaying.row.item?.name || '') }}
                          className="text-sm mb-2"
                        />
                      )}
                      {/* Buttons on a line of their own, Debug at the end. */}
                      <div className="flex items-center gap-2 mb-2 flex-wrap">
                        {/* Which server, and who they sign in as there. */}
                        {user.providerType === 'jellyfin' && (user.jellyfinServer || user.jellyfinUserName) && (
                          <span className="text-xs text-muted truncate max-w-[16rem]" title={user.jellyfinServer || undefined}>
                            {user.jellyfinUserName ? `${user.jellyfinUserName} on ` : ''}{user.jellyfinServer}
                            {user.aioConfigWatched ? ' · watched for changes' : ''}
                          </span>
                        )}
                        {user.providerType === 'jellyfin' && (
                          <SignInTvButton userId={user.id} name={user.username || user.name || 'them'} />
                        )}
                        {/* Daily limit, bedtime and age limit, in one popup. */}
                        <LimitsButton id={user.id} name={user.username || user.name || 'them'} size="md" onPickGroup={() => setIsEditDetailsOpen(true)} onReconnect={() => setIsReconnectModalOpen(true)} />
                        {/* Mark a show watched up to an episode - here and on their server. */}
                        <CatchUpButton userId={user.id} name={user.username || user.name || 'them'} hasServer={user.providerType === 'jellyfin'} />
                        {user.providerType === 'nuvio' && (
                          <SignInNuvioTvButton userId={user.id} name={user.username || user.name || 'them'} />
                        )}
                        {/* Their AIOStreams configuration: what AIOStreams says about
                            it (Health) and every version of it (History), one pill. */}
                        {user.providerType === 'jellyfin' && user.jellyfinServerKind === 'aiostreams' && (
                          <AioStreamsButton userId={user.id} name={user.username || user.name || 'them'} />
                        )}
                        {/* AIOMetadata: the same pill, with the history alone. */}
                        {user.providerType === 'jellyfin' && user.jellyfinServerKind === 'aiometadata' && (
                          <AioStreamsButton userId={user.id} name={user.username || user.name || 'them'} kind="aiometadata" />
                        )}
                        {/* Only a real Jellyfin server keeps a device list. */}
                        {user.providerType === 'jellyfin' && (user.jellyfinServerKind || 'jellyfin') === 'jellyfin' && (
                          <>
                            <JellyfinDevicesButton userId={user.id} name={user.username || user.name || 'them'} />
                          </>
                        )}
                        {/* What each sync changed - only for a sign-in with an addon list. */}
                        {personSyncAccount(user, mergeInfo) && (
                          <SyncHistoryButton userId={user.id} name={user.username || user.name || 'them'} account={personSyncAccount(user, mergeInfo)!} />
                        )}
                        {(() => {
                          const toggleDebug = () => {
                            if (!showSyncDebug) {
                              refreshSyncPlan();
                            }
                            setShowSyncDebug(!showSyncDebug);
                          };
                          return tvFocus(
                            <button
                              onClick={toggleDebug}
                              className="text-xs text-muted hover:text-primary underline"
                            >
                              {showSyncDebug ? 'Hide' : 'Debug'}
                            </button>,
                            toggleDebug,
                          );
                        })()}
                      </div>
                      <div className="flex items-center gap-2 mb-3 md:mb-4">
                        <p className="text-sm md:text-base text-muted truncate">
                          {hideSensitive && !showEmail ? '••••••••' : displayEmail(user.email)}
                        </p>
                        {hideSensitive && tvFocus(
                          <button
                            onClick={() => setShowEmail(!showEmail)}
                            className="p-1 rounded-lg text-muted hover:text-primary hover:bg-surface-hover transition-colors shrink-0"
                            title={showEmail ? 'Hide email' : 'Show email'}
                          >
                            {showEmail ? (
                              <EyeSlashIcon className="w-4 h-4" />
                            ) : (
                              <EyeIcon className="w-4 h-4" />
                            )}
                          </button>,
                          () => setShowEmail(!showEmail),
                        )}
                      </div>

                      {/* Meta Row (Matched with Group Style) */}
                      <div className="flex flex-col items-start gap-1.5">
                        {tvFocus(
                          <button
                            onClick={() => setIsEditDetailsOpen(true)}
                            className="flex items-center gap-2 group transition-colors"
                          >
                            <UsersIcon className="w-4 h-4 md:w-5 md:h-5 text-secondary group-hover:text-primary" />
                            <span className="text-sm md:text-base text-default font-medium">
                              {groups.find(g => g.id === (user.groupIds?.[0] || user.groupId))?.name || 'No Group'}
                            </span>
                          </button>,
                          () => setIsEditDetailsOpen(true),
                        )}

                        {tvFocus(
                          <button
                            onClick={() => setIsEditDetailsOpen(true)}
                            className="flex items-center gap-2 group transition-colors"
                          >
                            <ClockIcon className="w-4 h-4 md:w-5 md:h-5 text-secondary group-hover:text-primary" />
                            <span className="text-sm md:text-base text-muted">
                              {user.expiresAt
                                ? `Expires ${new Date(user.expiresAt).toLocaleDateString()}`
                                : 'Lifetime'}
                            </span>
                          </button>,
                          () => setIsEditDetailsOpen(true),
                        )}

                        <div className="flex items-center gap-2">
                          <CalendarIcon className="w-4 h-4 md:w-5 md:h-5 text-secondary" />
                          <span className="text-sm md:text-base text-muted">
                            {user.createdAt ? new Date(user.createdAt).toLocaleDateString() : 'Unknown'}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Right column: quick stats - show on mobile too */}
                    <div className="flex md:gap-8 gap-4 items-start shrink-0 mt-4 md:mt-0">
                      <div className="text-center">
                        <p className="text-xl md:text-3xl font-bold text-default font-display">
                          {formatMinutes(absoluteTotalMinutes)}
                        </p>
                        <p className="text-[10px] md:text-xs uppercase tracking-wider font-semibold text-muted mt-0.5 md:mt-1">Total time</p>
                      </div>
                    </div>
                  </div>
                </div>
              </Card>
              </div>
            </PageSection>
            </>
          ));
        case 'syncDebug':
          return panel('syncDebug', 'Sync debug', (
            <>
            {/* Sync Debug Section */}
            {showSyncDebug && (
              <PageSection className="mb-6">
                {renderSyncDebug()}
              </PageSection>
            )}
            </>
          ));
        case 'merge':
          return panel('merge', 'Merge with another user', (
            <>
            {/* Manual merge - shown when this account hasn't already
                absorbed a second provider's account. */}
            {!mergeInfo && (
              <PageSection className="mb-6">
                <Card padding="lg">
                  <div className="flex items-center justify-between gap-4 flex-wrap">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-surface-hover">
                        <LinkIcon className="w-5 h-5 text-muted" />
                      </div>
                      <div>
                        <h3 className="text-base font-semibold text-default">Same person on another provider?</h3>
                        <p className="text-sm text-muted">Merge this person with their login on another app - Stremio, Nuvio, Jellyfin or AIOStreams.</p>
                      </div>
                    </div>
                    {tvFocus(
                      <Button variant="secondary" size="sm" leftIcon={<LinkIcon className="w-4 h-4" />} onClick={openMergePicker}>
                        Merge with another user
                      </Button>,
                      openMergePicker,
                    )}
                  </div>
                </Card>
              </PageSection>
            )}
            </>
          ));
        case 'household':
          return panel('household', 'Household numbers', (
            <>
            {/* Household numbers: a test or guest person can be left out of
                totals, Top Viewers and Wrapped without losing their own page. */}
            <PageSection className="mb-6">
              <Card padding="lg">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <h3 className="text-base font-semibold text-default">Leave out of household numbers</h3>
                    <p className="text-sm text-muted">
                      For a test or guest person: their viewing stays on this page, but stops counting in household totals, Top Viewers and Wrapped.
                    </p>
                  </div>
                  {(() => {
                    const toggleHouseholdStats = async () => {
                      const v = !user.excludeFromHouseholdStats;
                      try {
                        await api.setHouseholdStats(user.id, v);
                        setUser((prev: typeof user) => (prev ? { ...prev, excludeFromHouseholdStats: v } : prev));
                        toast.success(v ? `${user.username} is left out of household numbers` : `${user.username} counts in household numbers again`);
                      } catch (err: any) {
                        toast.error(err?.message || 'Could not change that');
                      }
                    };
                    return tvFocus(
                      <ToggleSwitch
                        checked={!!user.excludeFromHouseholdStats}
                        title="Leave out of household numbers"
                        onChange={toggleHouseholdStats}
                      />,
                      toggleHouseholdStats,
                    );
                  })()}
                </div>
              </Card>
            </PageSection>
            </>
          ));
        case 'servers':
          return panel('servers', 'Servers', (
            <>
            {/* Their Jellyfin / AIOStreams / AIOMetadata in their Nuvio profile -
                only for someone with both sign-ins (renders nothing otherwise). */}
            {/* Their accounts on the Jellyfin servers given to their groups on
                the Addons page (renders nothing when there are none). */}
            <PageSection className="mb-6 empty:hidden">
              <HouseholdServersTile userId={user.id} username={user.username} />
            </PageSection>

            <PageSection className="mb-6 empty:hidden">
              <NuvioServersTile userId={user.id} />
            </PageSection>
            </>
          ));
        case 'tracking':
          return panel('tracking', 'Watch-Tracking Integrations', (
            <>
            {/* Watch-tracking integrations. Trakt used to sit here as a
                second row doing a one-time OAuth pull; Trakt now gates
                creating an API application behind VIP, so that route needed
                a paid Trakt account to work at all. Bringing a Trakt history
                across is handled by the import below instead, which reads
                Trakt's own free export and needs no app and no VIP. */}
            <PageSection className="mb-6">
              <Card padding="lg">
                {/* TV: Up and Down go a row at a time inside the card (TVFocusable). */}
                <div data-tv-rows={isTV ? '' : undefined}>
                {tvFocus(
                  <button
                    type="button"
                    onClick={() => toggleSection('tracking')}
                    className="w-full flex items-center justify-between gap-3 text-left"
                    aria-expanded={openSections.tracking}
                  >
                    <div className="min-w-0">
                      <h3 className="text-lg font-semibold text-default mb-1">Watch-Tracking Integrations</h3>
                      <p className="text-sm text-muted">
                        {openSections.tracking
                          ? "Link this user's history to an external tracker"
                          : `${user.simklConnected ? 'SIMKL linked' : 'SIMKL not linked'} · SlickTrax ${user.traxAddonEnabled ? 'on' : 'off'}`}
                      </p>
                    </div>
                    <ChevronDownIcon
                      className="w-5 h-5 text-muted shrink-0 transition-transform"
                      style={{ transform: openSections.tracking ? 'rotate(180deg)' : 'none' }}
                    />
                  </button>,
                  () => toggleSection('tracking'),
                )}

                <Glide open={openSections.tracking}><div className="mt-4">

                {renderTrackingBody()}
                </div></Glide>
                </div>

              </Card>
            </PageSection>
            </>
          ));
        case 'merged':
          return panel('merged', 'Merged account', (
            <>
            {/* Merged-account state - this user has already absorbed a
                second provider's account. See server/utils/userMerge.js;
                undo is best-effort (see its module comment for exactly
                what it can and can't reverse). */}
            {mergeInfo && (
              <PageSection className="mb-6">
                <Card padding="lg">
                  {/* TV: a card of rows, so Down from the wide card above lands on the
                      button at its far side and does not skip it. */}
                  <div data-tv-rows={isTV ? '' : undefined} className="flex items-center justify-between gap-4 flex-wrap">
                    <div className="flex items-center gap-3">
                      <UserAvatar
                        userId={`${params.id}-merged-donor`}
                        name={mergeInfo.donorUsername || undefined}
                        email={mergeInfo.donorEmail || undefined}
                        src={mergeInfo.donorAvatarUrl ?? undefined}
                        useGravatar={mergeInfo.donorUseGravatar}
                        colorIndex={mergeInfo.donorColorIndex ?? undefined}
                        size="md"
                      />
                      <div>
                        <h3 className="text-lg font-semibold text-default">
                          Merged with {mergeInfo.donorUsername || 'a second account'}
                        </h3>
                        <div className="flex items-center gap-2 mt-1">
                          <Badge variant={providerBadgeVariant({ providerType: mergeInfo.providerType })} size="sm">
                            {providerLabel({ providerType: mergeInfo.providerType })}
                          </Badge>
                          <p className="text-sm text-muted">{mergeInfo.donorEmail || 'Its watch history now lives on this account'}</p>
                        </div>
                      </div>
                    </div>
                    {mergeInfo.undoable ? (
                      isTV ? (
                        <TVFocusable focusKey={PERSON_UNDO_MERGE_KEY} onEnterPress={() => setIsUndoModalOpen(true)}>
                          <Button variant="secondary" size="sm" onClick={() => setIsUndoModalOpen(true)}>Undo merge</Button>
                        </TVFocusable>
                      ) : (
                        <Button variant="secondary" size="sm" onClick={() => setIsUndoModalOpen(true)}>
                          Undo merge
                        </Button>
                      )
                    ) : (
                      <p className="text-xs text-muted max-w-xs text-right">Can't be undone automatically (no archive on file)</p>
                    )}
                  </div>
                </Card>
              </PageSection>
            )}
            </>
          ));
        case 'history':
          return panel('history', 'Watch History Import/Export', (
            <>
            {/* Watch History Import/Export - the biggest adoption blocker
                for a Trakt alternative is leaving your history behind, so
                this lets an admin bring an existing IMDb/Letterboxd CSV or
                a Trakt JSON export straight into this user's SlickTrax
                history, and export a Letterboxd-compatible CSV to leave with
                too. Trakt's own export (Settings -> Data on trakt.tv) is free
                and needs no API app, which the removed OAuth route did. */}
            <PageSection className="mb-6">
              <Card padding="lg">
                <div data-tv-rows={isTV ? '' : undefined}>
                {tvFocus(
                  <button
                    type="button"
                    onClick={() => toggleSection('history')}
                    className="w-full flex items-center justify-between gap-3 text-left"
                    aria-expanded={openSections.history}
                  >
                    <div className="min-w-0">
                      <h3 className="text-lg font-semibold text-default">Watch History Import/Export</h3>
                      {!openSections.history && (
                        <p className="text-sm text-muted mt-0.5">Bring in an IMDb, Letterboxd, Trakt, Netflix, TV Time, Plex or Movary export, or take a copy out</p>
                      )}
                    </div>
                    <ChevronDownIcon
                      className="w-5 h-5 text-muted shrink-0 transition-transform"
                      style={{ transform: openSections.history ? 'rotate(180deg)' : 'none' }}
                    />
                  </button>,
                  () => toggleSection('history'),
                )}
                {/* A new, nearly empty sign-in: offer to bring their history over. */}
                <SignInOfferBanner userId={user.id} />
                {/* AIOSync between their sign-ins (its own page; also on Tasks). */}
                <CopyHistoryTile userId={user.id} name={user.username} />

                <Glide open={openSections.history}><div className="mt-4">
                {renderHistoryBody()}
                </div></Glide>
                </div>
              </Card>
            </PageSection>
            </>
          ));
        case 'tabs':
          return panel('tabs', 'Overview and Addons', (
            <>
            {/* Tab Navigation */}
            <PageSection className="mb-6 md:mb-8">
              <ScrollRow className="flex items-center gap-2 p-1 rounded-xl bg-surface w-fit max-w-full">
                {tvFocus(
                  <button
                    onClick={() => setActiveTab('overview')}
                    className={activeTab === 'overview'
                      ? 'relative px-4 py-2 rounded-lg text-sm font-medium transition-colors text-white'
                      : 'relative px-4 py-2 rounded-lg text-sm font-medium transition-colors text-muted hover:text-default hover:bg-surface-hover'}
                  >
                    {activeTab === 'overview' && <motion.span layoutId="person-tabs-pill" className="absolute inset-0 rounded-lg bg-primary-solid" transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
                    <span className="relative">Overview</span>
                  </button>,
                  () => setActiveTab('overview'),
                )}
                {hasAddonList(user) && tvFocus(
                  <button
                    onClick={() => setActiveTab('addons')}
                    className={activeTab === 'addons'
                      ? 'relative px-4 py-2 rounded-lg text-sm font-medium transition-colors text-white'
                      : 'relative px-4 py-2 rounded-lg text-sm font-medium transition-colors text-muted hover:text-default hover:bg-surface-hover'}
                  >
                    {activeTab === 'addons' && <motion.span layoutId="person-tabs-pill" className="absolute inset-0 rounded-lg bg-primary-solid" transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
                    <span className="relative flex items-center gap-2">
                      <PuzzlePieceIcon className="w-4 h-4" />
                      Addons
                      {stremioAddons.length > 0 && (
                        <span className="px-1.5 py-0.5 text-xs rounded-full bg-surface">
                          {stremioAddons.length}
                        </span>
                      )}
                    </span>
                  </button>,
                  () => setActiveTab('addons'),
                )}
              </ScrollRow>
            </PageSection>

            {activeTab === 'overview' && (
              <>
                {/* Stats Cards */}
                <PageSection delay={0.1} className="mb-8">
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                    <TVLink href={`/activity?user=${encodeURIComponent(user?.username || '')}&period=today`}>
                      <StatCard
                        label="Watch Time Today"
                        value={isLoading ? '...' : formatMinutes(liveTodayMinutes)}
                        icon={<ClockIcon className="w-6 h-6" />}
                        delay={0}
                      />
                    </TVLink>
                    <TVLink href={`/activity?user=${encodeURIComponent(user?.username || '')}&period=week`}>
                      <StatCard
                        label="Watch Time This Week"
                        value={isLoading ? '...' : formatMinutes(liveWeekMinutes)}
                        icon={<CalendarIcon className="w-6 h-6" />}
                        delay={0.05}
                      />
                    </TVLink>
                    <StatCard
                      label="Current Streak"
                      value={`${streaks?.currentStreak || 0} days`}
                      icon={<FireIcon className="w-6 h-6" />}
                      delay={0.1}
                    />
                    <StatCard
                      label="Watch Velocity"
                      value="0h/day"
                      icon={<BoltIcon className="w-6 h-6" />}
                      delay={0.15}
                    />
              </div>
            </PageSection>

            {/* Charts Section */}
            <PageSection delay={0.2} className="mb-8">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {watchTimeData.length > 0 ? (
                  <>
                    <WatchTimeChart data={watchTimeData} />
                    <ContentBreakdownChart data={watchTimeData} />
                  </>
                ) : (
                  <div className="col-span-2 text-center py-16 text-muted">No watch time data available</div>
                )}
              </div>
            </PageSection>

            {/* Top Items and Activity */}
            <PageSection delay={0.3}>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Top Items */}
                <Card padding="lg">
                  <div className="flex items-center justify-between mb-6">
                    <h3 className="text-lg font-semibold text-default font-display">Top Watched</h3>
                  </div>

                  <StaggerContainer className="space-y-3">
                    {userTopItems.length > 0 ? userTopItems.map((item, index) => (
                  <StaggerItem key={item.id}>
                    <motion.div
                      whileHover={{ x: 4 }}
                      className="flex items-center gap-4 p-3 rounded-xl transition-colors group cursor-pointer bg-surface-hover hover:bg-surface"
                    >
                      {/* Rank */}
                      <div className="w-8 h-8 rounded-lg flex items-center justify-center text-sm font-bold text-muted" style={{ background: 'var(--color-surface)' }}>
                        {index + 1}
                      </div>

                      {/* Poster */}
                      <div className="w-12 h-16 rounded-lg flex items-center justify-center shrink-0 overflow-hidden bg-surface shadow-inner">
                        {item.poster ? (
                          <img src={item.poster} alt={item.name} className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center" style={{ background: 'var(--color-primary-muted)' }}>
                            {item.type === 'movie' ? (
                              <FilmIcon className="w-6 h-6" style={{ color: 'var(--color-primary)' }} />
                            ) : (
                              <TvIcon className="w-6 h-6" style={{ color: 'var(--color-secondary)' }} />
                            )}
                          </div>
                        )}
                      </div>

                      {/* Info */}
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-default break-words group-hover:text-primary transition-colors">
                          {item.name}
                        </p>
                        <p className="text-sm text-muted">
                          {formatMinutes(Math.round(item.watchTime))} watched
                        </p>
                        {/* Progress bar */}
                        <div className="mt-2 h-1 rounded-full overflow-hidden" style={{ background: 'var(--color-surface)' }}>
                          <motion.div
                            initial={{ width: 0 }}
                            animate={{ width: `${item.progress}%` }}
                            transition={{ duration: 0.8, delay: index * 0.1 }}
                            className="h-full rounded-full"
                            style={{ 
                              background: item.type === 'movie' ? 'var(--color-chart-1)' : 'var(--color-chart-2)'
                            }}
                          />
                        </div>
                      </div>

                      {/* Badge */}
                      <Badge variant={item.type === 'movie' ? 'primary' : 'secondary'} size="sm">
                        {item.type}
                      </Badge>
                    </motion.div>
                    </StaggerItem>
                    )) : (
                      <div className="text-center py-8 text-sm text-muted">No top items data</div>
                    )}
                  </StaggerContainer>
                </Card>

                {/* Activity Timeline */}
                <Card padding="lg">
                  <div className="flex items-center justify-between mb-6">
                    <h3 className="text-lg font-semibold text-default font-display">Recent Activity</h3>
                  </div>

                  <StaggerContainer className="space-y-3">
                    {userRecentActivity.length > 0 ? (
                      userRecentActivity.map((s: any, index: number) => (
                        <StaggerItem key={`activity-${s.id}-${index}`}>
                          <motion.div
                            whileHover={{ x: 4 }}
                            className="flex items-center gap-4 p-3 rounded-xl transition-colors group cursor-pointer bg-surface-hover hover:bg-surface border border-transparent hover:border-default"
                          >
                            {/* Poster */}
                            <div className="w-12 h-16 rounded-lg flex items-center justify-center shrink-0 overflow-hidden bg-surface shadow-inner">
                              {s.item.poster ? (
                                <img src={s.item.poster} alt={s.item.name} className="w-full h-full object-cover" />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center" style={{ background: 'var(--color-primary-muted)' }}>
                                  {s.item.type === 'movie' ? (
                                    <FilmIcon className="w-6 h-6" style={{ color: 'var(--color-primary)' }} />
                                  ) : (
                                    <TvIcon className="w-6 h-6" style={{ color: 'var(--color-secondary)' }} />
                                  )}
                                </div>
                              )}
                            </div>

                            {/* Info */}
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-0.5">
                                <p className="font-medium text-default break-words group-hover:text-primary transition-colors">
                                  {s.item.name}
                                </p>
                                {s.isActive && (
                                  <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-primary/10 border border-primary/20">
                                    <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
                                    <span className="text-[10px] font-bold text-primary uppercase tracking-wider">Live</span>
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-2 text-xs text-muted">
                                {s.item.type === 'series' && s.item.season && (
                                  <span className="font-medium text-secondary">
                                    S{String(s.item.season).padStart(2, '0')}E{String(s.item.episode).padStart(2, '0')}
                                  </span>
                                )}
                                <span>{new Date(s.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                                {s.durationSeconds > 0 && (
                                  <>
                                    <span>•</span>
                                    <span>{formatMinutes(Math.round(s.durationSeconds / 60))}</span>
                                  </>
                                )}
                              </div>
                            </div>

                            {/* Status */}
                            <div className="shrink-0">
                              {s.isActive ? (
                                <div className="p-2 rounded-full bg-secondary/10">
                                  <PlayIcon className="w-4 h-4 text-secondary" />
                                </div>
                              ) : (
                                <div className="p-2 rounded-full bg-primary/10">
                                  <CheckCircleIcon className="w-4 h-4 text-primary" />
                                </div>
                              )}
                            </div>
                          </motion.div>
                        </StaggerItem>
                      ))
                    ) : (
                      <div className="text-center py-8 text-sm text-muted">No recent activity</div>
                    )}
                  </StaggerContainer>
                </Card>
              </div>
            </PageSection>
              </>
            )}

            {/* Addons Tab Content */}
            {activeTab === 'addons' && hasAddonList(user) && (
              <>
                {/* Group Addons */}
                <PageSection delay={0.1} className="mb-8">
                  {renderGroupAddonsCard()}
                </PageSection>

                {/* Account Addons - the provider's own addon collection
                    (Stremio's addonCollectionSet or Nuvio's equivalent),
                    not Stremio-specific despite the section's old name -
                    this same list renders for Nuvio users too. */}
                <PageSection delay={0.2}>
                  {renderAccountAddonsCard()}
                </PageSection>
              </>
            )}
            </>
          ));
        default:
          return null;
      }
    };
    return (
      <>
        <ArrangeBar arrange={classicArrange} />
        {classicArrange.shown.map((key) => sectionOf(key))}
        <HiddenTray arrange={classicArrange} labelOf={(key) => CLASSIC_LABELS[key] || key} />
      </>
    );
  };

  const headerActions = v2 ? <ArrangeButton arrange={arrange} /> : classic ? (
    <div className="flex items-center gap-3 flex-wrap justify-end">
      <ArrangeButton arrange={classicArrange} />
      {detailActions}
    </div>
  ) : detailActions;

  // Pages and cards → Next and previous person: the pill beside the bell, ← and →, a sideways swipe.
  const peopleNav = isTV ? null : <PeopleNav id={params.id as string} readyId={isLoading ? null : user?.id} />;

  return (
    <Wrapper>
      {layoutMode !== 'nebula' && (
        <Header
          title={
            <Breadcrumbs
              items={[
                { label: 'Users', href: '/users' },
                { label: isLoading ? 'Loading...' : (user?.username || user?.name || 'User') },
              ]}
              className="text-xl font-semibold"
            />
          }
          actions={<div className="flex items-center gap-3 flex-wrap justify-end">{peopleNav}{headerActions}</div>}
        />
      )}

      <div className={layoutMode === 'nebula' ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
      <div {...pageColumn(layoutMode, column)}>
      {layoutMode === 'nebula' && (
        <NebulaPageHeading
          title={v2 ? 'Users' : isLoading ? 'Loading...' : (user?.username || user?.name || 'User')}
          subtitle={v2 ? undefined : 'Users'}
          actions={headerActions}
          trailing={peopleNav}
        />
      )}
        {/* Loading state */}
        {isLoading ? (
          <div className="text-center py-16">
            <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
              <div className="w-8 h-8 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" />
            </div>
            <p className="text-muted">Loading user data...</p>
          </div>
        ) : error ? (
          <LoadError what="this user" error={error} />
        ) : !user ? (
          <div className="text-center py-16">
            <p className="text-muted">User not found</p>
          </div>
        ) : v2 ? (
          renderV2()
        ) : (
          renderClassic()
        )}
      </div>
      </div>

      {/* Delete Confirmation */}
      <ConfirmModal
        isOpen={isDeleteModalOpen}
        onClose={() => setIsDeleteModalOpen(false)}
        onConfirm={handleDelete}
        title="Delete User"
        description={`Are you sure you want to delete ${user?.username || user?.name || 'this user'}? This action cannot be undone.`}
        confirmText={isDeleting ? 'Deleting...' : 'Delete'}
        variant="danger"
        isLoading={isDeleting}
      />

      {/* Undo-merge confirmation - splits the two accounts back apart using
          the pre-merge archive. Best-effort: any watching recorded on this
          account since the merge doesn't get un-merged, since there's no
          way to tell which side it belongs to after the fact. */}
      <ConfirmModal
        isOpen={isUndoModalOpen}
        onClose={() => setIsUndoModalOpen(false)}
        onConfirm={handleUndoMerge}
        title="Undo Merge"
        description={`This recreates ${mergeInfo?.donorUsername || 'the absorbed account'} as its own account again and splits its original watch history back out. Any new watching recorded on this account since the merge stays here — there's no way to tell which side it belongs to after the fact.`}
        confirmText={isUndoing ? 'Undoing...' : 'Undo Merge'}
        variant="danger"
        isLoading={isUndoing}
      />

      {/* Manual merge picker - any other user, not just an auto-detected
          same-email match. Filtered to the opposite provider client-side
          (merge is always cross-provider); the real validation (not already
          absorbed, not already someone else's absorbed secondary) happens
          server-side in getMergePreview and surfaces as a toast if violated. */}
      <Modal
        isOpen={isMergePickerOpen}
        onClose={() => setIsMergePickerOpen(false)}
        title="Merge with another user"
        description="Pick the other account to absorb into this one."
        size="md"
      >
        <div className="space-y-3">
          <div className="relative">
            <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
            <input
              autoFocus
              value={mergePickerSearch}
              onChange={(e) => setMergePickerSearch(e.target.value)}
              placeholder="Search users..."
              className="w-full pl-9 pr-4 py-2.5 rounded-xl focus:outline-none"
              style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
            />
          </div>
          <div data-mh-root="" className="max-h-80 overflow-y-auto space-y-1">
            {mergePickerUsers === null ? (
              <p className="text-sm text-muted py-4 text-center">Loading users...</p>
            ) : (() => {
              const query = mergePickerSearch.trim().toLowerCase();
              const candidates = mergePickerUsers.filter((u) => {
                if (u.id === params.id) return false;
                if ((u.providerType || 'stremio') === (user?.providerType || 'stremio')) return false;
                if (!query) return true;
                return (u.username || '').toLowerCase().includes(query) || (u.email || '').toLowerCase().includes(query);
              });
              if (candidates.length === 0) {
                return <p className="text-sm text-muted py-4 text-center">No matching users on another app found.</p>;
              }
              return candidates.map((u) => (
                <button
                  key={u.id}
                  onClick={() => handlePickMergeCandidate(u)}
                  className="w-full flex items-center gap-3 p-2.5 rounded-xl hover:bg-surface-hover transition-colors text-left"
                >
                  <UserAvatar
                    userId={u.id}
                    name={u.username || u.name}
                    email={u.email}
                    src={u.avatarUrl ?? undefined}
                    useGravatar={u.useGravatar}
                    colorIndex={u.colorIndex ?? undefined}
                    size="sm"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-default truncate">{u.username || u.name}</span>
                      <Badge variant={providerBadgeVariant(u)} size="sm">
                        {providerLabel(u)}
                      </Badge>
                    </div>
                    {u.email && <p className="text-xs text-muted truncate">{displayEmail(u.email)}</p>}
                  </div>
                </button>
              ));
            })()}
          </div>
        </div>
      </Modal>

      {/* Merge confirmation - shows real counts before committing, and flags
          if the two accounts are in different Groups (merge deliberately
          doesn't auto-combine group membership - see userMerge.js). */}
      {/* Cinemeta patch. Three removals, each independent, plus putting the
          original back exactly as it was. */}
      <Modal
        isOpen={cinemetaOpen}
        onClose={() => setCinemetaOpen(false)}
        title="Patch Cinemeta"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-muted">
            Cinemeta is the default metadata addon every account ships with. Remove the parts of it you don&apos;t want without
            uninstalling it - its catalogs sit at the top of the home screen, and its metadata overrides addons installed to replace it.
          </p>

          {user?.providerType === 'nuvio' && (
            <div className="p-3 rounded-lg text-xs" style={{ background: 'var(--color-warning-muted)', color: 'var(--color-text)' }}>
              <strong>Nuvio stores only the addon&apos;s address, not its manifest</strong> - the app fetches Cinemeta&apos;s own manifest
              directly, so a patch written here will not change what the device shows. To get Cinemeta&apos;s catalogs off a Nuvio home
              screen, hide those rows in the home-row editor instead. This works today on Stremio accounts.
            </div>
          )}

          {[
            { key: 'removeSearch' as const, label: 'Remove Cinemeta search', hint: 'Stops Cinemeta results appearing when you search.' },
            { key: 'removeCatalogs' as const, label: 'Remove Cinemeta catalogs', hint: 'Removes Popular, New and Featured from the home screen.' },
            { key: 'removeMeta' as const, label: 'Remove Cinemeta metadata', hint: 'Stops Cinemeta providing metadata for films and series.' },
          ].map((row) => (
            <div key={row.key} className="flex items-start justify-between gap-3 p-3 rounded-lg bg-surface-hover">
              <div className="min-w-0">
                <p className="text-sm font-medium text-default">{row.label}</p>
                <p className="text-xs text-muted">{row.hint}</p>
              </div>
              <ToggleSwitch
                checked={cinemetaDraft[row.key]}
                onChange={() => setCinemetaDraft((prev) => ({ ...prev, [row.key]: !prev[row.key] }))}
              />
            </div>
          ))}

          <div className="flex items-center justify-between gap-2 pt-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleResetCinemeta}
              disabled={cinemetaBusy || !cinemetaState?.canReset}
              title={cinemetaState?.canReset ? 'Put back the manifest exactly as it was before the first patch' : 'Nothing to restore - Cinemeta has not been patched from here'}
            >
              Restore original
            </Button>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setCinemetaOpen(false)}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={handleSaveCinemeta} isLoading={cinemetaBusy}>Save</Button>
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={isMergeModalOpen}
        onClose={() => setIsMergeModalOpen(false)}
        title="Merge Accounts"
        size="md"
      >
        {mergePreview && mergeCandidate && (
          <div className="space-y-4">
            <p className="text-default">
              Merge <strong>{mergePreview.donor.username}</strong> ({providerLabel(mergePreview.donor)}) into{' '}
              <strong>{mergePreview.survivor.username}</strong> ({providerLabel(mergePreview.survivor)})?
            </p>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div className="p-3 rounded-lg bg-surface-hover">
                <p className="text-muted">Movies</p>
                <p className="text-lg font-semibold text-default">{mergePreview.movieCount}</p>
              </div>
              <div className="p-3 rounded-lg bg-surface-hover">
                <p className="text-muted">Episodes</p>
                <p className="text-lg font-semibold text-default">{mergePreview.episodeCount}</p>
              </div>
            </div>
            <p className="text-sm text-muted">
              {mergePreview.donor.username}&apos;s watch history moves onto this account, both providers will keep syncing their own addons, and {mergePreview.donor.username} will be removed as a separate entry (its data is archived first).
            </p>
            {mergePreview.groupsDiffer && (
              <p className="text-sm p-3 rounded-lg bg-warning-muted text-warning">
                <strong>{mergePreview.donor.username}</strong> is in {mergePreview.donorGroupName || 'a different group'}, separate from {mergePreview.survivor.username}&apos;s {mergePreview.survivorGroupName || 'group'}. After merging, {mergePreview.donor.providerType} will keep following {mergePreview.donorGroupName || 'its current group'} unless you manually move it.
              </p>
            )}
            <div className="flex gap-3 justify-end pt-2">
              <Button variant="secondary" onClick={() => setIsMergeModalOpen(false)} disabled={isMerging}>
                Cancel
              </Button>
              <Button variant="primary" onClick={handleMerge} isLoading={isMerging}>
                {isMerging ? 'Merging...' : 'Merge Accounts'}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Reconnect Modal - reusing CreateUserModal */}
      <CreateUserModal
        isOpen={isReconnectModalOpen}
        onClose={() => setIsReconnectModalOpen(false)}
        mode="reconnect"
        userId={params.id as string}
        userName={user?.username || user?.name || 'User'}
        providerType={user?.providerType}
        onReconnectSuccess={() => {
          setIsReconnectModalOpen(false);
          window.location.reload();
        }}
      />

      {/* Preview what a sync would change before it touches the real
          account - see SyncPreviewDialog. */}
      {user && (
        <SyncPreviewDialog
          isOpen={isSyncPreviewOpen}
          onClose={() => setIsSyncPreviewOpen(false)}
          userId={user.id}
          userName={user.username}
          onConfirm={handleSync}
          person={{
            email: user.email,
            avatarUrl: user.avatarUrl,
            useGravatar: user.useGravatar,
            colorIndex: user.colorIndex || 0,
            appLabel: user.providerType === 'nuvio' ? 'Nuvio' : 'Stremio',
            groupName: (groups.find((g) => (user.groupIds || (user.groupId ? [user.groupId] : [])).includes(g.id)) || {}).name,
          }}
        />
      )}

      {/* SIMKL Link Modal */}
      <SimklLinkModal
        isOpen={isSimklModalOpen}
        onClose={() => setIsSimklModalOpen(false)}
        userId={params.id as string}
        onLinked={() => {
          setIsSimklModalOpen(false);
          setUser((prev: any) => prev ? { ...prev, simklConnected: true, simklConnectedAt: new Date().toISOString() } : prev);
        }}
      />

      {/* Edit Details Modal */}
      {isEditDetailsOpen && (
        <EditUserDetailsModal
          isOpen={isEditDetailsOpen}
          onClose={() => setIsEditDetailsOpen(false)}
          user={user}
          groups={groups}
          onUpdateGroup={handleGroupChange}
          onUpdateExpiresAt={handleExpiresAtChange}
        />
      )}
    </Wrapper>
  );
}

// SIMKL Link Modal - PIN flow. Start fetches a code + verification URL from
// Simkl, then polls at Simkl's own recommended interval until authorized or
// the code expires. No client_secret involved (PIN flow doesn't use one),
// so unlike Stremio's OAuth this needs no popup-blocking workaround - the
// verification link is just a normal tappable link the user follows
// themselves, same as the existing Nuvio/Stremio device-code cards.
function SimklLinkModal({
  isOpen,
  onClose,
  userId,
  onLinked,
}: {
  isOpen: boolean;
  onClose: () => void;
  userId: string;
  onLinked: () => void;
}) {
  const [status, setStatus] = useState<'idle' | 'starting' | 'waiting'>('idle');
  const [userCode, setUserCode] = useState<string | null>(null);
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const expiresAtRef = useRef<number>(0);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const start = async () => {
    setStatus('starting');
    try {
      const data = await api.startSimklPin(userId);
      setUserCode(data.userCode);
      setVerificationUrl(data.verificationUrl);
      expiresAtRef.current = Date.now() + data.expiresIn * 1000;
      setStatus('waiting');

      const intervalMs = Math.max(2, data.pollIntervalSeconds || 5) * 1000;
      pollRef.current = setInterval(async () => {
        if (Date.now() > expiresAtRef.current) {
          // Same toast-and-close treatment as the start failure above, and
          // as the Trakt row's own expiry path - not a modal left sitting
          // open with an error inside it.
          stopPolling();
          toast.error('SIMKL code expired', { line: 'Start linking again for a new one.' });
          onClose();
          return;
        }
        try {
          const poll = await api.pollSimklPin(userId, data.userCode);
          if (poll.status === 'authorized') {
            stopPolling();
            toast.success(poll.username ? `Linked SIMKL as ${poll.username}` : 'SIMKL linked');
            onLinked();
          }
        } catch {
          // transient poll error - keep trying until expiry
        }
      }, intervalMs);
    } catch (err: any) {
      // Surfaced as a toast and the modal closed, rather than a modal whose
      // entire content is an error message. Matches how the Trakt row on the
      // same card reports the identical class of problem ("this integration
      // isn't configured on this instance") - previously SIMKL opened a
      // modal containing red text while Trakt toasted, which read as two
      // unrelated error systems for the same situation.
      toast.error(err.message || 'Failed to start SIMKL authorization');
      onClose();
    }
  };

  useEffect(() => {
    if (isOpen) start();
    else {
      stopPolling();
      setStatus('idle');
      setUserCode(null);
      setVerificationUrl(null);
    }
    return stopPolling;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Link SIMKL">
      <div className="space-y-4 text-center py-2">
        {status === 'starting' && <p className="text-sm text-muted">Requesting a code from SIMKL...</p>}
        {status === 'waiting' && userCode && (
          <>
            <p className="text-sm text-muted">
              Go to <a href={verificationUrl || undefined} target="_blank" rel="noreferrer" className="text-primary underline">{verificationUrl}</a> and enter this code:
            </p>
            <div className="text-3xl font-mono font-bold tracking-widest py-3 rounded-xl" style={{ background: 'var(--color-surface-hover)' }}>
              {userCode}
            </div>
            <p className="text-xs text-muted">Waiting for you to authorize on SIMKL...</p>
          </>
        )}
      </div>
    </Modal>
  );
}

// Edit User Details Modal
function EditUserDetailsModal({
  isOpen,
  onClose,
  user,
  groups,
  onUpdateGroup,
  onUpdateExpiresAt,
}: {
  isOpen: boolean;
  onClose: () => void;
  user: any;
  groups: any[];
  onUpdateGroup: (groupId: string) => Promise<void>;
  onUpdateExpiresAt: (date: string) => Promise<void>;
}) {
  const [groupId, setGroupId] = useState(user.groupIds?.[0] || user.groupId || '');
  const [expiresAt, setExpiresAt] = useState(user.expiresAt ? format(new Date(user.expiresAt), "yyyy-MM-dd'T'HH:mm") : '');
  const [isLoading, setIsLoading] = useState(false);
  // The quick pick last pressed, and the date it gave: it stays lit until the date is changed by hand.
  const [picked, setPicked] = useState<number | null>(null);
  const [pickedAt, setPickedAt] = useState('');

  // Update local state when user prop changes
  useEffect(() => {
    setGroupId(user.groupIds?.[0] || user.groupId || '');
    setExpiresAt(user.expiresAt ? format(new Date(user.expiresAt), "yyyy-MM-dd'T'HH:mm") : '');
  }, [user]);

  const handleSave = async () => {
    setIsLoading(true);
    try {
      // Update group if changed
      const currentGroupId = user.groupIds?.[0] || user.groupId || '';
      if (groupId !== currentGroupId) {
        await onUpdateGroup(groupId);
      }

      // Update expiration if changed
      const currentExpires = user.expiresAt ? format(new Date(user.expiresAt), "yyyy-MM-dd'T'HH:mm") : '';
      if (expiresAt !== currentExpires) {
        await onUpdateExpiresAt(expiresAt);
      }
      
      onClose();
    } catch (error) {
      console.error('Failed to update details:', error);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Edit User Details"
      description="Update membership and group assignment"
      size="md"
    >
      <div className="space-y-6">
        {/* Group Selector */}
        <div>
          <label className="block text-sm font-medium mb-2 text-default">Group Assignment</label>
          <Select
            options={[
              { value: '', label: 'No group' },
              ...groups.map(g => ({ value: g.id, label: g.name })),
            ]}
            value={groupId}
            onChange={setGroupId}
          />
          <p className="text-xs text-muted mt-2">
            Assigning a group will automatically sync the group's addons to this user.
          </p>
        </div>

        {/* ExpiresAt */}
        <div>
          <label className="block text-sm font-medium mb-2 text-default">Membership Expiration</label>
          {/* Quick picks, the same lengths as a new invitation's, counted from now. */}
          <div className="flex flex-wrap gap-2 mb-2.5" role="group" aria-label="Quick picks">
            {MEMBERSHIP_PICKS.map((p) => {
              const on = p.days === 0 ? !expiresAt : picked === p.days && expiresAt === pickedAt;
              return (
                <button
                  key={p.label}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    const at = p.days === 0 ? '' : format(addDays(new Date(), p.days), "yyyy-MM-dd'T'HH:mm");
                    setPicked(p.days); setPickedAt(at); setExpiresAt(at);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${on ? 'seg-on' : 'seg-off-subtle'}`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
          <DateTimePicker
            value={expiresAt}
            onChange={setExpiresAt}
            min={new Date()}
            placeholder="Lifetime (Never expires)"
          />
          <p className="text-xs text-muted mt-2">
            Pick a length or a date, or Lifetime to never expire. They lose access after this date.
          </p>
        </div>

        <div className="flex gap-3 justify-end pt-4 border-t border-default">
          <Button variant="secondary" onClick={onClose} disabled={isLoading}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handleSave} isLoading={isLoading} data-save-window="">
            Save Changes
          </Button>
        </div>
      </div>
    </Modal>
  );
}
