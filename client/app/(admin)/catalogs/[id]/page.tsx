'use client';

import { useState, useEffect, useCallback, useRef, memo, Fragment } from 'react';
import { pageColumn } from '@/lib/pageColumn';
import { useColumnPages } from '@/lib/arrange';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Header, Breadcrumbs } from '@/components/layout/Header';
import { avatarColorFill } from '@/components/ui/Avatar';
import {
  Card, Button, Badge, Modal, ConfirmModal, MediaDetailModal, PosterCard, PosterCardItem,
  SelectionCheckbox, SelectAllCheckbox, ToggleSwitch,
  DndContext, closestCenter, SortableContext, useSortable, useSortableSensors, CSS,
} from '@/components/ui';
import { rectSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { restrictToParentElement } from '@dnd-kit/modifiers';
import type { DragEndEvent } from '@dnd-kit/core';
import { AvatarPickerModal } from '@/components/modals/AvatarPickerModal';
import { AnimatePresence, motion } from 'framer-motion';
import { PageSection } from '@/components/layout/PageContainer';
import { NebulaPageHeading } from '@/components/layout/NebulaTopbar';
import { useLayoutMode } from '@/lib/layout-mode';
import { usePageHeader } from '@/lib/pageHeader';
import { usePageDesign } from '@/lib/arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { CatalogV2Head, CatalogV2Toolbar } from '@/components/v2/CatalogV2';
import { V2Button } from '@/components/v2/V2Bits';
import { CatalogProblemBanner } from '@/components/catalogs/CatalogProblemBanner';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/components/ui/Toast';
import { api, CustomList, CustomListItem, CatalogSuggestion, RatingsBatchEntry, SmartCatalogRule } from '@/lib/api';
import { useLastKnown } from '@/lib/hooks/useLastKnown';
import { SmartRuleForm } from '@/components/catalogs/SmartRuleForm';
import { encodeCatalogShareCode } from '@/lib/shareCodes';
import { ShareCodeDialog } from '@/components/ui/ShareCodeDialog';
import { useRatingsBatch } from '@/lib/hooks/useRatingsBatch';
import { useWatchlistState } from '@/lib/hooks/useWatchlistState';
import { useWatchedStatusBatch } from '@/lib/hooks/useWatchedStatusBatch';
import { usePersonalFeatures } from '@/lib/hooks/usePersonalFeatures';
import {
  RectangleStackIcon, PencilSquareIcon, TrashIcon, XMarkIcon, ArrowLeftIcon, SparklesIcon, PhotoIcon,
  CheckCircleIcon, XCircleIcon, ArrowUpTrayIcon, ArrowPathIcon, ShareIcon, ShieldExclamationIcon,
  EllipsisVerticalIcon, GlobeAltIcon, FunnelIcon,
} from '@heroicons/react/24/outline';

// Matches AvatarPickerModal's own color-swatch formula exactly (also used by
// the Catalogs index card), so a catalog's solid-color cover looks identical
// on both surfaces.
// A catalog as the page uses it: lists it reads are always there, even if a
// reply leaves one out, so one odd reply can't take the whole page down.
function withDefaults(l: CustomList): CustomList {
  return { ...l, items: l.items || [], keptRatings: l.keptRatings || [] };
}

function coverColorStyle(colorIndex: number): React.CSSProperties {
  return { background: avatarColorFill(colorIndex) };
}

// "More" action menu building blocks (the catalog detail page's secondary
// actions, everything past Suggest titles/Refresh - see editActions below).
// A small uppercase label over a group of related rows, matching the
// section-header treatment used elsewhere (e.g. HealthIgnoredList,
// SettingsSection headers) rather than one flat undifferentiated list.
function MoreMenuSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="px-2 py-1">
      <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--color-text-muted)' }}>
        {label}
      </p>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

// One row: icon in a small tinted chip (reads as "designed", not a bare
// glyph floating next to text) + label, with an active/pressed state for
// toggles (Share, Content Rating) that stay relevant after closing.
function MoreMenuItem({
  icon, tint, children, onClick, disabled, active, title,
}: {
  icon: React.ReactNode;
  tint: 'primary' | 'secondary' | 'error';
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  title?: string;
}) {
  const tintVar = `var(--color-${tint})`;
  const isTV = useIsTV();
  const btn = (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      data-mh-item=""
      className="w-full flex items-center gap-3 px-2 py-2 rounded-xl text-sm text-left transition-colors enabled:hover:bg-surface-hover disabled:opacity-40 disabled:cursor-not-allowed"
      style={{ '--tint': tintVar } as React.CSSProperties}
    >
      <span
        className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${active ? 'tint-ico-on' : 'tint-ico-off'}`}
      >
        {icon}
      </span>
      <span className={`truncate ${active ? 'tint-lbl-on' : 'text-default'}`}>
        {children}
      </span>
    </button>
  );
  return isTV && !disabled ? <TVFocusable onEnterPress={onClick}>{btn}</TVFocusable> : btn;
}

// PosterCard only needs this narrowed shape (see its own comment) - a
// Catalog item's `year` becomes PosterCard's `releaseInfo` string, matching
// how Discover already formats Cinemeta's own releaseInfo field.
function toPosterCardItem(item: CustomListItem): PosterCardItem {
  return {
    id: item.id,
    type: item.type,
    name: item.name,
    poster: item.poster ?? null,
    releaseInfo: item.year ? String(item.year) : null,
  };
}

// One grid cell: PosterCard + the catalog-only remove button, always wired
// through useSortable (disabled outside "List order" sort / select mode -
// see canReorder) rather than branching between a sortable and plain render
// path, since dnd-kit's own `disabled` option already makes a no-op drag
// handle behave like a normal card with zero extra logic here.
// Wrapped in memo, with every callback prop below now a stable top-level
// reference (see the .map call site) instead of a fresh per-item closure -
// otherwise this card re-rendered on ANY state change on the page at all,
// including simply closing the detail modal, exactly the class of bug
// documented on PosterCardProps.onMenuOpenChange. onOpenDetails/
// onToggleWatchlist/onToggleWatched/onRemove now take the item itself
// (matching what PosterCard already asks its own callers for) so the
// parent's handlers can be defined once, not once per rendered item.
const CatalogGridCard = memo(function CatalogGridCard({
  item, ratings, watched, inWatchlist, showWatchlistMenu, showWatchlistBadge,
  showWatchedMenu, showWatchedBadge, onOpenDetails, onToggleWatchlist, onToggleWatched,
  isMenuOpen, onMenuOpenChange, onRemove, selectMode, isSelected, onToggleSelect, disabled,
}: {
  item: CustomListItem;
  ratings?: RatingsBatchEntry;
  watched?: boolean;
  inWatchlist: boolean;
  showWatchlistMenu: boolean;
  showWatchlistBadge: boolean;
  showWatchedMenu: boolean;
  showWatchedBadge: boolean;
  onOpenDetails: (item: CustomListItem) => void;
  onToggleWatchlist: (item: PosterCardItem, next: boolean) => void;
  onToggleWatched: (item: PosterCardItem, next: boolean) => void;
  isMenuOpen: boolean;
  onMenuOpenChange: (open: boolean, itemId: string) => void;
  onRemove?: (item: CustomListItem) => void;
  selectMode: boolean;
  isSelected: boolean;
  onToggleSelect: (id: string) => void;
  disabled: boolean;
}) {
  const isTV = useIsTV();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.id, disabled });
  const style: React.CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition: isDragging ? 'none' : transition,
    zIndex: isDragging ? 50 : undefined,
  };
  const pcItem = toPosterCardItem(item);

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`relative group ${isDragging ? 'opacity-50' : ''}`}
      {...(disabled ? {} : { ...attributes, ...listeners })}
    >
      <PosterCard
        item={pcItem}
        ratings={ratings}
        watched={watched}
        inWatchlist={inWatchlist}
        showWatchlistMenu={showWatchlistMenu && !selectMode}
        showWatchlistBadge={showWatchlistBadge && !selectMode}
        showWatchedMenu={showWatchedMenu && !selectMode}
        showWatchedBadge={showWatchedBadge && !selectMode}
        onOpenDetails={() => (selectMode ? onToggleSelect(item.id) : onOpenDetails(item))}
        onToggleWatchlist={onToggleWatchlist}
        onToggleWatched={onToggleWatched}
        // Removal now lives in PosterCard's own long-press/right-click menu
        // (see its own comment on onRemoveFromCatalog) instead of a separate
        // always-visible X button - that button sat in the same top-right
        // corner as the watched badge and read as a confusing double-icon.
        // Hidden during select mode, same as the other menu items, since a
        // tap there toggles selection instead.
        onRemoveFromCatalog={selectMode ? undefined : (onRemove ? () => onRemove(item) : undefined)}
        isMenuOpen={isMenuOpen}
        onMenuOpenChange={onMenuOpenChange}
        focusable={isTV}
      />
      {selectMode && (
        <div className="absolute top-1.5 left-1.5 z-20">
          <SelectionCheckbox checked={isSelected} onChange={() => onToggleSelect(item.id)} visible />
        </div>
      )}
    </div>
  );
});

// Mirrors Discover's own sort options - "List order" here instead of
// "Default order" since that's what it actually is (items in the order they
// were added), not a server-side catalog sort.
const SORT_OPTIONS = [
  { key: 'default', label: 'List order' },
  { key: 'title', label: 'Title (A-Z)' },
  { key: 'year-desc', label: 'Year (Newest)' },
  { key: 'year-asc', label: 'Year (Oldest)' },
  { key: 'rating-desc', label: 'Rating (Highest)' },
] as const;
type SortKey = typeof SORT_OPTIONS[number]['key'];

// A list's own page (roadmap #7 follow-up) - opening a list is a destination,
// not a transient popup, so it gets a real route (/catalogs/[id]) with a URL you
// can bookmark/share/back-button out of, same as /groups/[id] or /users/[id].
// Individual titles inside still open the shared MediaDetailModal - that part
// IS a quick preview, unlike the list itself.
export default function ListDetailPage() {
  const { layoutMode } = useLayoutMode();
  // Compact page header on a phone: the buttons drop their small icons so
  // all of them and the ... fit on one line (see editActions).
  const { mode: headerMode } = usePageHeader();
  const phoneRow = layoutMode === 'nebula' && headerMode === 'compact';
  const rowIcon = phoneRow ? 'w-4 h-4 max-sm:hidden' : 'w-4 h-4';
  // v2 page design (Themes → Layout → Page design); Classic stays as it is.
  const { design } = usePageDesign();
  const isTV = useIsTV();
  const v2 = design === 'v2' && !isTV;
  const column = useColumnPages(v2);
  const Wrapper = isTV ? TVPageProvider : Fragment;
  // TV: one D-pad stop around a button / select; OK calls the same handler the click does.
  const tv = (node: React.ReactNode, onEnter: () => void) =>
    isTV ? <TVFocusable onEnterPress={onEnter}>{node}</TVFocusable> : node;
  const [searchQuery, setSearchQuery] = useState('');
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const listId = params.id as string;

  const [list, setList] = useState<CustomList | null>(null);
  // Lets handleRemoveItem below stay a stable, zero-dependency useCallback
  // while still always acting on the current list - reading `list` itself as
  // a dependency would recreate the callback (and defeat CatalogGridCard's
  // memo for every card) on every removal, not just on unrelated re-renders.
  const listRef = useRef(list);
  useEffect(() => { listRef.current = list; }, [list]);
  const [isLoading, setIsLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  // Instant navigation: this catalog as it was last seen in the catalog
  // list, shown at once while load() below refreshes it. A catalog that is
  // no longer in the cached list simply waits for the fetch, as before.
  useLastKnown<CustomList[]>('/lists', (cached) => {
    const found = cached.find((l) => l.id === listId);
    if (!found) return;
    setList(withDefaults(found));
    setIsLoading(false);
  });
  const [detail, setDetail] = useState<CustomListItem | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  // Suggest-titles (opt-in, never automatic): opens a review panel of
  // TMDb-sourced candidates for this catalog's theme; nothing is added
  // until the user explicitly picks titles and confirms.
  const [suggesting, setSuggesting] = useState(false);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [suggestions, setSuggestions] = useState<CatalogSuggestion[]>([]);
  const [selectedSuggestionIds, setSelectedSuggestionIds] = useState<Set<string>>(new Set());
  const [addingSuggestions, setAddingSuggestions] = useState(false);
  // Which poster's right-click menu is open — same lifted single-open-menu
  // pattern Discover uses for its own grid.
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  // One stable identity per handler, shared by every rendered card, instead
  // of a fresh closure created per item on every render - see CatalogGridCard's
  // own comment for why that silently defeated its memo.
  const handleMenuOpenChange = useCallback((open: boolean, itemId: string) => {
    setOpenMenuKey(open ? itemId : null);
  }, []);
  const handleOpenDetails = useCallback((item: CustomListItem) => {
    setDetail(item);
  }, []);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  // "More" overflow menu for the secondary edit actions (everything past
  // Suggest titles / Refresh) - those two are common enough to earn a
  // permanent slot, the rest were making the header row wrap onto 2-3
  // lines on both PC and mobile.
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const sortSelectRef = useRef<HTMLSelectElement | null>(null);
  const [showExportConfirm, setShowExportConfirm] = useState(false);
  // Share-as-code (ShareCodeDialog) - explicit confirm, then the code.
  const [showShareCode, setShowShareCode] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<{ name: string; slug: string | null; url: string | null; added: number | null; existing: number | null; notFound: number | null } | null>(null);
  // Export to SIMKL - picks a linked user's Plan to Watch as the target
  // (see server/utils/simklLists.js for why there's no named-list option).
  const [simklUsers, setSimklUsers] = useState<Array<{ id: string; username: string; avatarUrl: string | null; colorIndex: number | null }>>([]);
  const [simklUsersLoaded, setSimklUsersLoaded] = useState(false);
  const [showExportSimkl, setShowExportSimkl] = useState(false);
  const [exportSimklUserId, setExportSimklUserId] = useState('');
  const [exportingSimkl, setExportingSimkl] = useState(false);
  const [exportSimklResult, setExportSimklResult] = useState<{ added: number; notFound: number; existing: number; username: string } | null>(null);
  // Refresh from source - two-step (preview diff, then apply) since
  // wholesale-replacing itemsJson would silently wipe any titles added or
  // removed by hand since the original import.
  const [refreshDiff, setRefreshDiff] = useState<{ added: number; removed: number; unchanged: number } | null>(null);
  const [loadingRefreshDiff, setLoadingRefreshDiff] = useState(false);
  const [applyingRefresh, setApplyingRefresh] = useState(false);
  // Bulk select - mirrors the Set<string> + floating-action-bar pattern from
  // users/page.tsx. Entering select mode hides PosterCard's own badges/menu
  // on every card (see CatalogGridCard below) so a tap toggles selection
  // instead of opening details.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);

  const { enableWatchlist, enableWatchedIndicators } = usePersonalFeatures();
  const { inWatchlistIds, toggleWatchlist } = useWatchlistState();
  const { watchedStatus, toggleWatched } = useWatchedStatusBatch((list?.items || []).map((i) => i.id), enableWatchedIndicators);

  const ratingsById = useRatingsBatch((list?.items || []).map((i) => i.id));
  const sortedAll = !list ? [] : sortBy === 'default' ? list.items : [...list.items].sort((a, b) => {
    if (sortBy === 'title') return a.name.localeCompare(b.name);
    if (sortBy === 'year-desc') return (Number(b.year) || 0) - (Number(a.year) || 0);
    if (sortBy === 'year-asc') return (Number(a.year) || 0) - (Number(b.year) || 0);
    const ratingOf = (i: CustomListItem) => parseFloat(ratingsById[i.id]?.imdbRating || '0') || 0;
    return ratingOf(b) - ratingOf(a);
  });

  // v2's "Find a title": filters by name only; empty query (always, in
  // Classic) leaves the list untouched.
  const searchTerm = v2 ? searchQuery.trim().toLowerCase() : '';
  const sortedItems = searchTerm ? sortedAll.filter((i) => i.name.toLowerCase().includes(searchTerm)) : sortedAll;

  const load = useCallback(() => {
    setIsLoading(true);
    api.getLists()
      .then((all) => {
        const found = all.find((l) => l.id === listId) || null;
        setList(found ? withDefaults(found) : null);
        setNotFound(!found);
      })
      .catch(() => setNotFound(true))
      .finally(() => setIsLoading(false));
  }, [listId]);
  useEffect(() => { if (listId) load(); }, [listId, load]);

  // Close the "More" actions menu on outside click or Escape.
  useEffect(() => {
    if (!showMoreMenu) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      const withinMenu = moreMenuRef.current?.contains(target);
      const withinButton = moreMenuButtonRef.current?.contains(target);
      if (!withinMenu && !withinButton) setShowMoreMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowMoreMenu(false); };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('touchstart', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('touchstart', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [showMoreMenu]);

  // --- Smart rule (utils/smartCatalogs.js) ---
  const [smartOpen, setSmartOpen] = useState(false);
  const [smartSaving, setSmartSaving] = useState(false);
  const [smartDraft, setSmartDraft] = useState<Partial<SmartCatalogRule>>({});
  // LumiereDB changes what the rule can do (IMDb ratings, Trending) - read
  // when the editor opens.
  const [lumiereReady, setLumiereReady] = useState(false);
  useEffect(() => {
    if (!smartOpen) return;
    let cancelled = false;
    api.getDiscoverLumiere().then((r) => { if (!cancelled) setLumiereReady(r.ready); });
    return () => { cancelled = true; };
  }, [smartOpen]);
  useEffect(() => {
    if (!smartOpen) return;
    try {
      setSmartDraft(list?.smartRuleJson ? JSON.parse(list.smartRuleJson) : { type: null, genres: [], unwatchedOnly: false, limit: 40 });
    } catch {
      setSmartDraft({ type: null, genres: [], unwatchedOnly: false, limit: 40 });
    }
  }, [smartOpen, list?.smartRuleJson]);

  const saveSmartRule = async (clear = false) => {
    if (!list) return;
    setSmartSaving(true);
    try {
      await api.setSmartRule(list.id, clear ? null : (smartDraft as SmartCatalogRule));
      if (clear) {
        toast.success('Rule cleared', { line: 'It’s an ordinary catalog again and keeps its titles.' });
      } else {
        // Evaluate straight away: a rule you cannot see the result of is
        // just a promise. Failure here leaves the catalog untouched.
        const r = await api.refreshSmartCatalog(list.id);
        toast.success('Rule saved', { line: `${r.count} title${r.count === 1 ? '' : 's'} match right now.` });
      }
      setSmartOpen(false);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save the rule');
    } finally {
      setSmartSaving(false);
    }
  };

  const handleRename = async () => {
    if (!list) return;
    const name = renameValue.trim();
    if (!name) return;
    try {
      const updated = await api.updateList(list.id, { name });
      setList(withDefaults(updated));
      setRenaming(false);
      toast.success('Renamed');
    } catch { toast.error('Failed to rename'); }
  };

  const handleDelete = async () => {
    if (!list) return;
    try {
      await api.deleteList(list.id);
      toast.success(`Deleted "${list.name}"`);
      router.push('/catalogs');
    } catch { toast.error('Failed to delete'); }
  };

  const handleCoverSave = async (data: { avatarUrl?: string | null; colorIndex?: number }) => {
    if (!list) return;
    const patch: { coverImageUrl?: string | null; coverColorIndex?: number | null } = {};
    if ('avatarUrl' in data) patch.coverImageUrl = data.avatarUrl ?? null;
    if ('colorIndex' in data) patch.coverColorIndex = data.colorIndex ?? null;
    const updated = await api.updateList(list.id, patch);
    setList(withDefaults(updated));
  };

  const handleExportToMdblist = async () => {
    if (!list) return;
    setExporting(true);
    try {
      const result = await api.exportListToMdblist(list.id);
      setShowExportConfirm(false);
      setExportResult(result);
      toast.success(`Exported "${list.name}" to MDBList`);
    } catch (e: any) {
      toast.error(e?.message || 'Failed to export to MDBList');
    } finally {
      setExporting(false);
    }
  };

  const handleOpenExportSimkl = () => {
    setShowExportSimkl(true);
    if (simklUsersLoaded) return;
    api.getSimklLinkedUsers()
      .then((users) => {
        setSimklUsers(users);
        if (users.length === 1) setExportSimklUserId(users[0].id);
      })
      .catch(() => setSimklUsers([]))
      .finally(() => setSimklUsersLoaded(true));
  };

  const handleExportToSimkl = async () => {
    if (!list || !exportSimklUserId) return;
    setExportingSimkl(true);
    try {
      const result = await api.exportListToSimkl(list.id, exportSimklUserId);
      setShowExportSimkl(false);
      setExportSimklResult(result);
      toast.success(`Added ${result.added} title${result.added !== 1 ? 's' : ''} to SIMKL`, { line: `They’re in ${result.username}’s Plan to Watch.` });
    } catch (e: any) {
      toast.error(e?.message || 'Failed to export to SIMKL');
    } finally {
      setExportingSimkl(false);
    }
  };

  // Step 1: fetch the diff without applying it, opens the confirm modal.
  const handleOpenRefresh = async () => {
    if (!list) return;
    setLoadingRefreshDiff(true);
    try {
      const result = await api.refreshList(list.id, false);
      setRefreshDiff({ added: result.added, removed: result.removed, unchanged: result.unchanged });
    } catch (e: any) {
      toast.error(e?.message || 'Failed to check the source list');
    } finally {
      setLoadingRefreshDiff(false);
    }
  };

  // Step 2: actually replace the catalog's items with the source's current
  // contents.
  const handleApplyRefresh = async () => {
    if (!list) return;
    setApplyingRefresh(true);
    try {
      const updated = await api.refreshList(list.id, true);
      setList(withDefaults({ ...updated, refreshProblem: null }));
      setRefreshDiff(null);
      toast.success(`Refreshed "${list.name}" from source`);
    } catch (e: any) {
      toast.error(e?.message || 'Failed to refresh from source');
    } finally {
      setApplyingRefresh(false);
    }
  };

  const [savingAutoRefresh, setSavingAutoRefresh] = useState(false);
  const handleToggleAutoRefresh = async () => {
    if (!list || savingAutoRefresh) return;
    const next = !list.autoRefresh;
    setSavingAutoRefresh(true);
    try {
      const updated = await api.updateList(list.id, { autoRefresh: next });
      setList(withDefaults(updated));
      const freq = updated.autoRefreshFrequency === 'weekly' ? 'weekly' : 'daily';
      if (next) toast.success('Auto-refresh on', { line: `This catalog refreshes from its source ${freq}.` });
      else toast.success('Auto-refresh turned off');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to update auto-refresh');
    } finally {
      setSavingAutoRefresh(false);
    }
  };

  const handleChangeAutoRefreshFrequency = async (frequency: 'daily' | 'weekly') => {
    if (!list || savingAutoRefresh || list.autoRefreshFrequency === frequency) return;
    setSavingAutoRefresh(true);
    try {
      const updated = await api.updateList(list.id, { autoRefreshFrequency: frequency });
      setList(withDefaults(updated));
      toast.success(`Auto-refresh set to ${frequency}`);
    } catch (e: any) {
      toast.error(e?.message || 'Failed to update auto-refresh schedule');
    } finally {
      setSavingAutoRefresh(false);
    }
  };

  const [savingShared, setSavingShared] = useState(false);
  const handleToggleShared = async () => {
    if (!list || savingShared) return;
    const next = !list.shared;
    setSavingShared(true);
    try {
      const updated = await api.updateList(list.id, { shared: next });
      setList(withDefaults(updated));
      toast.success(next ? 'This catalog is now visible (read-only) to other accounts on this instance' : 'No longer shared');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to update sharing');
    } finally {
      setSavingShared(false);
    }
  };

  // --- Federation: publish this catalog to OTHER instances -------------------
  //
  // Deliberately separate from the `shared` toggle above. That one makes a
  // catalog visible to other accounts on THIS instance; this hands a URL to a
  // different household entirely. Conflating them would mean anyone who had
  // shared internally was suddenly readable from the internet.
  const [showShareLink, setShowShareLink] = useState(false);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  // The server returns an origin-less path: behind a reverse proxy it cannot
  // reliably know the hostname it is reached by. Joining it onto the origin
  // being viewed gives the right answer in the common case, and the field is
  // selectable so it can be corrected if the instance answers on another name.
  const toShareUrl = (path: string) =>
    typeof window === 'undefined' ? path : `${window.location.origin}${path}`;

  const openShareLink = async () => {
    if (!list) return;
    setShowShareLink(true);
    setShareBusy(true);
    try {
      // Read first, mint only if not already published: re-opening this dialog
      // must never rotate a link the owner has already handed out.
      const existing = await api.getCatalogShareLink(list.id);
      if (existing.published && existing.path) {
        setShareLink(toShareUrl(existing.path));
      } else {
        const created = await api.publishCatalog(list.id);
        setShareLink(toShareUrl(created.path));
        // Refetch rather than patching the local object: `load()` is the one
        // path that defines what this page believes, so the menu label can
        // never disagree with the server about whether this is published.
        load();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to create the share link');
      setShowShareLink(false);
    } finally {
      setShareBusy(false);
    }
  };

  const rotateShareLink = async () => {
    if (!list || shareBusy) return;
    setShareBusy(true);
    try {
      const created = await api.publishCatalog(list.id);
      setShareLink(toShareUrl(created.path));
      toast.success('New link issued', { line: 'The previous one stopped working.' });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to issue a new link');
    } finally {
      setShareBusy(false);
    }
  };

  const revokeShareLink = async () => {
    if (!list || shareBusy) return;
    setShareBusy(true);
    try {
      await api.unpublishCatalog(list.id);
      load();
      setShareLink(null);
      setConfirmRevoke(false);
      setShowShareLink(false);
      toast.success('Unpublished', { line: 'No new pulls. Anyone already subscribed keeps what they have.' });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to unpublish');
    } finally {
      setShareBusy(false);
    }
  };

  const copyShareLink = async () => {
    if (!shareLink) return;
    try {
      await copyToClipboard(shareLink);
      toast.success('Link copied');
    } catch {
      // Clipboard is blocked on insecure origins and in some embedded
      // browsers - the field is selectable, so say so rather than failing mute.
      toast.error('Couldn’t copy the link', { line: 'Select it and copy it by hand.' });
    }
  };


  // Content-rating ALLOWLIST (server/utils/contentRating.js) - checking a
  // rating means KEEP it; applying removes every item whose rating isn't
  // checked. Destructive, so the flow is always preview (see what would
  // happen) before apply (actually do it), and apply always leaves a
  // one-step undo available via lastRemovalAt/restoreContentRatingRemoval.
  const RATING_OPTIONS = ['G', 'PG', 'PG-13', 'R', 'NC-17', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'Not Rated', 'Unrated'] as const;
  const [showPolicyModal, setShowPolicyModal] = useState(false);
  const [draftRatings, setDraftRatings] = useState<string[]>([]);
  const [loadingBreakdown, setLoadingBreakdown] = useState(false);
  const [ratingBreakdown, setRatingBreakdown] = useState<{ counts: Record<string, number>; unknownCount: number; checked: number } | null>(null);
  const openPolicyModal = () => {
    setDraftRatings(list?.keptRatings || []);
    setPreviewResult(null);
    setShowPolicyModal(true);
    if (list) {
      setLoadingBreakdown(true);
      api.getContentRatingBreakdown(list.id)
        .then(setRatingBreakdown)
        .catch(() => setRatingBreakdown(null))
        .finally(() => setLoadingBreakdown(false));
    }
  };
  const toggleDraftRating = (rating: string) => {
    setDraftRatings((prev) => (prev.includes(rating) ? prev.filter((r) => r !== rating) : [...prev, rating]));
  };

  // Auto-open Content Rating when arriving via ?openRating=1 (the Catalogs
  // list page's right-click menu links here instead of duplicating this
  // page's own modal). Waits for `list` so draftRatings seeds correctly
  // from the real keptRatings, and only fires once - the query param is
  // then stripped so a refresh or the back button doesn't reopen it.
  const hasAutoOpenedRatingRef = useRef(false);
  useEffect(() => {
    if (hasAutoOpenedRatingRef.current || !list) return;
    if (searchParams.get('openRating') !== '1') return;
    hasAutoOpenedRatingRef.current = true;
    openPolicyModal();
    router.replace(`/catalogs/${listId}`);
  }, [list, searchParams, listId, router]);

  const [previewing, setPreviewing] = useState(false);
  const [previewResult, setPreviewResult] = useState<{ keep: CustomListItem[]; remove: (CustomListItem & { rated: string })[]; unknown: CustomListItem[]; checked: number } | null>(null);
  const handlePreview = async () => {
    if (!list) return;
    setPreviewing(true);
    try {
      setPreviewResult(await api.previewContentRating(list.id, draftRatings));
    } catch (e: any) {
      toast.error(e?.message || 'Failed to preview content rating');
    } finally {
      setPreviewing(false);
    }
  };

  const [applying, setApplying] = useState(false);
  const handleApply = async () => {
    if (!list) return;
    setApplying(true);
    try {
      const { removedCount, ...updated } = await api.applyContentRating(list.id, draftRatings);
      setList(withDefaults(updated));
      setShowPolicyModal(false);
      setPreviewResult(null);
      if (draftRatings.length === 0) toast.success('Content rating policy cleared');
      else if (removedCount > 0) {
        toast.success(`Removed ${removedCount} title${removedCount !== 1 ? 's' : ''}`, {
          line: 'They didn’t fit the content rating policy.',
          actions: [{ label: 'Undo', onClick: () => { void handleRestoreRemoval(); } }],
        });
      } else toast.success('Policy saved', { line: 'Nothing needed removing.' });
    } catch (e: any) {
      toast.error(e?.message || 'Failed to apply content rating');
    } finally {
      setApplying(false);
    }
  };

  const [restoring, setRestoring] = useState(false);
  const handleRestoreRemoval = async () => {
    if (!list) return;
    setRestoring(true);
    try {
      const updated = await api.restoreContentRatingRemoval(list.id);
      setList(withDefaults(updated));
      toast.success('Restored the last content-rating removal');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to restore');
    } finally {
      setRestoring(false);
    }
  };

  // useCallback with no dependencies (reads listRef instead of closing over
  // `list` directly) so this stays the same reference across every render -
  // CatalogGridCard is memoized and this is one of its props, so recreating
  // it on every render would defeat that memo for every card on the page.
  const handleRemoveItem = useCallback(async (item: CustomListItem) => {
    const current = listRef.current;
    if (!current) return;
    const updated = { ...current, items: current.items.filter((i) => i.id !== item.id) };
    setList(withDefaults(updated));
    try { await api.removeFromList(current.id, item.id); }
    catch { toast.error('Failed to remove'); load(); }
  }, [load]);

  const toggleSelectItem = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
  }, []);

  const handleBulkDelete = useCallback(async () => {
    if (!list) return;
    setIsBulkDeleting(true);
    const ids = Array.from(selectedIds);
    let success = 0;
    for (const id of ids) {
      try { await api.removeFromList(list.id, id); success++; }
      catch (err) { console.error('Failed to remove item:', err); }
    }
    setIsBulkDeleting(false);
    setShowBulkDeleteConfirm(false);
    if (success > 0) toast.success(`Removed ${success} title${success !== 1 ? 's' : ''}`);
    exitSelectMode();
    load();
  }, [list, selectedIds, exitSelectMode, load]);

  const sensors = useSortableSensors();
  // Manual reorder only makes sense against the list's own stored order -
  // dragging a card while it's sorted by title/year/rating would visually
  // reorder the SORTED view but silently write a different underlying
  // itemsJson order, which reads as broken the next time sort resets to
  // "List order". Also off during select mode so a drag gesture can't
  // fight with tap-to-select.
  const canReorder = sortBy === 'default' && !selectMode && !searchTerm && sortedItems.length > 1 && !!list?.isOwner;

  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    if (!list || !canReorder) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = list.items.findIndex((i) => i.id === active.id);
    const newIndex = list.items.findIndex((i) => i.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    const reordered = arrayMove(list.items, oldIndex, newIndex);
    const previous = list;
    // Optimistic - reorder locally immediately, revert if the server's
    // same-id-set check rejects it (e.g. a concurrent add/remove elsewhere).
    setList({ ...list, items: reordered });
    try {
      await api.reorderListItems(list.id, reordered.map((i) => i.id));
    } catch (e: any) {
      setList(previous);
      toast.error(e?.message || 'Failed to save new order');
    }
  }, [list, canReorder]);

  const handleOpenSuggest = async () => {
    if (!list) return;
    setSuggesting(true);
    setLoadingSuggestions(true);
    setSelectedSuggestionIds(new Set());
    try {
      const res = await api.suggestCatalogTitles(list.id);
      setSuggestions(res.suggestions);
      // Pre-select everything - reviewing and unchecking the odd miss is
      // faster than starting from nothing and checking each one.
      setSelectedSuggestionIds(new Set(res.suggestions.map((s) => s.id)));
    } catch (e: any) {
      toast.error(e.message || 'Failed to get suggestions');
      setSuggesting(false);
    } finally {
      setLoadingSuggestions(false);
    }
  };

  const handleAddSelectedSuggestions = async () => {
    if (!list) return;
    const toAdd = suggestions.filter((s) => selectedSuggestionIds.has(s.id));
    if (toAdd.length === 0) { setSuggesting(false); return; }
    setAddingSuggestions(true);
    try {
      for (const item of toAdd) {
        await api.addToList(list.id, item);
      }
      toast.success(`Added ${toAdd.length} title${toAdd.length !== 1 ? 's' : ''}`);
      setSuggesting(false);
      load();
    } catch {
      toast.error('Some titles failed to add');
      load();
    } finally {
      setAddingSuggestions(false);
    }
  };

  const title = isLoading ? 'Loading…' : notFound ? 'Catalog not found' : (list?.name || 'Catalog');
  const subtitle = isLoading ? '' : notFound ? '' : `${list?.items?.length || 0} title${list?.items?.length !== 1 ? 's' : ''}`;

  // Explicit navigation to /catalogs (not router.back()) - back should always
  // land on the Catalogs index in one hop, regardless of how this page was
  // reached, per feedback that clicking "Catalogs" in the nav to get back felt
  // like backtracking.
  const backButton = tv(
    <Button variant="ghost" size="sm" leftIcon={<ArrowLeftIcon className="w-4 h-4" />} onClick={() => router.push('/catalogs')}>
      Back
    </Button>,
    () => router.push('/catalogs'),
  );

  // Nebula: Back sits alone in the heading's left column (see `leading`
  // below) - Rename/Delete stay grouped with the bell on the right, since
  // "leave this list" reads as a different kind of action from "edit it".
  // The sidebar Header below has no such left column, so it keeps Back
  // bundled with the other actions - there's nothing to separate it from.
  // The bell now always renders on its own line above whatever this
  // returns (NebulaPageHeading's own line-break spacer), so all 5 buttons
  // can stay inline here with no page-specific layout trick needed.
  // A shared-with-you catalog is read-only - every button in here mutates
  // the list, and the server already 404s any write from a non-owner
  // account, so gating this one variable (used by both the non-nebula
  // Header and NebulaPageHeading below) hides every header-level mutating
  // action at once instead of needing a per-button check.
  // data-ph-keep: the buttons keep their words in the Compact header.
  // phoneRow (Compact header on a phone): one line from the left edge to the
  // ... above the bell, every gap 4px - the buttons widen to fill it, and wrap
  // among themselves before ... would ever leave the line. Refresh moves into
  // the ... menu there. Elsewhere PillWrap is a Fragment: nothing changes.
  const PillWrap: React.ElementType = phoneRow ? 'div' : Fragment;
  const pillWrapProps = phoneRow ? { className: 'contents max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:gap-x-1 max-sm:gap-y-1.5 max-sm:flex-1 max-sm:min-w-0' } : {};
  const pill = phoneRow ? 'max-sm:flex-auto max-sm:whitespace-nowrap max-sm:px-1.5' : undefined;
  const editActions = list && !isLoading && !notFound && list.isOwner ? (
    <div data-ph-keep className={phoneRow ? 'flex items-center gap-2 flex-wrap justify-end max-sm:flex-nowrap max-sm:items-start max-sm:w-full max-sm:gap-1' : 'flex items-center gap-2 flex-wrap justify-end'}>
      <PillWrap {...pillWrapProps}>
      {tv(<Button
        variant={(list.keptRatings?.length ?? 0) > 0 ? 'primary' : 'secondary'}
        size="sm"
        leftIcon={<ShieldExclamationIcon className={rowIcon} />}
        onClick={openPolicyModal}
        className={pill}
        title={(list.keptRatings?.length ?? 0) > 0 ? `Keeping only: ${(list.keptRatings || []).join(', ')}` : 'Set a content rating policy for this catalog (e.g. a Kids catalog)'}
      >
        {(list.keptRatings?.length ?? 0) > 0 ? `Content Rating (${(list.keptRatings?.length ?? 0)})` : 'Content Rating'}
      </Button>, openPolicyModal)}
      {tv(<Button variant="secondary" size="sm" leftIcon={<SparklesIcon className={rowIcon} />} onClick={handleOpenSuggest} className={pill}>
        Suggest titles
      </Button>, handleOpenSuggest)}
      {/* Smart rule: criteria the catalog keeps re-evaluating, as opposed to
          Suggest titles (a one-off) or Refresh (re-pulls an imported URL). */}
      {tv(<Button
        variant={list.smartRuleJson ? 'primary' : 'secondary'}
        size="sm"
        leftIcon={<FunnelIcon className={rowIcon} />}
        onClick={() => setSmartOpen(true)}
        className={pill}
        title="Give this catalog criteria it keeps re-evaluating, instead of a fixed list"
      >
        {list.smartRuleJson ? 'Smart rule on' : 'Smart rule'}
      </Button>, () => setSmartOpen(true))}
      {list.importSourceUrl && tv(
        <Button variant="secondary" size="sm" leftIcon={<ArrowPathIcon className={rowIcon} />} onClick={handleOpenRefresh} isLoading={loadingRefreshDiff} className={phoneRow ? 'max-sm:hidden' : undefined}>
          Refresh
        </Button>,
        handleOpenRefresh,
      )}
      </PillWrap>
      <div className={phoneRow ? 'relative max-sm:shrink-0' : 'relative'} ref={moreMenuRef}>
        {tv(<Button
          ref={moreMenuButtonRef}
          variant="secondary"
          size="sm"
          onClick={() => setShowMoreMenu((v) => !v)}
          aria-label="More actions"
          aria-expanded={showMoreMenu}
          className={phoneRow ? '!px-2.5 max-sm:!px-2' : '!px-2.5'}
        >
          <EllipsisVerticalIcon className="w-4 h-4" />
        </Button>, () => setShowMoreMenu((v) => !v))}
        <AnimatePresence>
          {showMoreMenu && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setShowMoreMenu(false)} />
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: -8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: -8 }}
                transition={{ duration: 0.15 }}
                data-mh-root=""
                className="absolute right-0 top-full mt-2.5 z-50 w-72 rounded-2xl overflow-hidden"
                style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', boxShadow: '0 20px 40px -12px rgba(0,0,0,0.5)' }}
              >
                {/* Small caret pointing up at the button that opened this -
                    same speech-bubble trick NotificationsDropdown uses, so
                    the panel reads unambiguously as coming from that button. */}
                <div
                  className="absolute -top-1 right-4 w-3 h-3 rotate-45 border-l border-t border-default"
                  style={{ background: 'var(--color-surface)' }}
                />
                <div className="relative py-2">
                  <MoreMenuSection label="Organize">
                    {/* Phones: Refresh sits here, so the button line never breaks. */}
                    {phoneRow && list.importSourceUrl && (
                      <div className="sm:hidden">
                        <MoreMenuItem icon={<ArrowPathIcon className="w-4 h-4" />} tint="secondary" disabled={loadingRefreshDiff} onClick={() => { setShowMoreMenu(false); handleOpenRefresh(); }}>
                          Refresh
                        </MoreMenuItem>
                      </div>
                    )}
                    <MoreMenuItem icon={<PhotoIcon className="w-4 h-4" />} tint="secondary" onClick={() => { setShowMoreMenu(false); setShowCoverPicker(true); }}>
                      Cover art
                    </MoreMenuItem>
                    <MoreMenuItem icon={<PencilSquareIcon className="w-4 h-4" />} tint="secondary" onClick={() => { setShowMoreMenu(false); setRenameValue(list.name); setRenaming(true); }}>
                      Rename
                    </MoreMenuItem>
                  </MoreMenuSection>

                  <MoreMenuSection label="Share">
                    <MoreMenuItem
                      icon={<ShareIcon className="w-4 h-4" />}
                      tint="primary"
                      active={list.shared}
                      onClick={() => { setShowMoreMenu(false); handleToggleShared(); }}
                      title={list.shared ? 'Visible (read-only) to other accounts on this instance - click to stop sharing' : 'Make this catalog visible (read-only) to other accounts on this instance'}
                    >
                      {list.shared ? 'Shared (click to unshare)' : 'Share'}
                    </MoreMenuItem>
                    {/* Publishing to other INSTANCES, as opposed to the item
                        above which shares within this one. Two different
                        audiences, so two separate controls. */}
                    <MoreMenuItem
                      icon={<GlobeAltIcon className="w-4 h-4" />}
                      tint="primary"
                      active={list.federationPublished}
                      onClick={() => { setShowMoreMenu(false); openShareLink(); }}
                      title={list.federationPublished
                        ? 'Published - other SlickSync instances can subscribe. Click to view or revoke the link.'
                        : 'Publish this catalog so another household can subscribe to it from their own SlickSync'}
                    >
                      {list.federationPublished ? 'Published (manage link)' : 'Publish to other instances'}
                    </MoreMenuItem>
                    {/* Content Rating moved to its own always-visible button
                        next to Suggest titles - stays here only as the
                        "undo" for a removal it triggered, since that's rare
                        enough to belong in the overflow menu. */}
                    {list.lastRemovalAt && (
                      <MoreMenuItem
                        icon={<ArrowPathIcon className="w-4 h-4" />}
                        tint="primary"
                        onClick={() => { setShowMoreMenu(false); handleRestoreRemoval(); }}
                        title={`Undo the content-rating removal from ${new Date(list.lastRemovalAt).toLocaleString()}`}
                      >
                        Restore last removal
                      </MoreMenuItem>
                    )}
                  </MoreMenuSection>

                  <MoreMenuSection label="Export">
                    <MoreMenuItem
                      icon={<ArrowUpTrayIcon className="w-4 h-4" />}
                      tint="secondary"
                      disabled={list.items.length === 0}
                      onClick={() => { setShowMoreMenu(false); setShowExportConfirm(true); }}
                      title={list.items.length === 0 ? 'Add titles first' : undefined}
                    >
                      Export to MDBList
                    </MoreMenuItem>
                    <MoreMenuItem
                      icon={<ArrowUpTrayIcon className="w-4 h-4" />}
                      tint="secondary"
                      disabled={list.items.length === 0}
                      onClick={() => { setShowMoreMenu(false); handleOpenExportSimkl(); }}
                      title={list.items.length === 0 ? 'Add titles first' : undefined}
                    >
                      Export to SIMKL
                    </MoreMenuItem>
                    <MoreMenuItem
                      icon={<ArrowUpTrayIcon className="w-4 h-4" />}
                      tint="secondary"
                      disabled={list.items.length === 0}
                      onClick={() => { setShowMoreMenu(false); setShowShareCode(true); }}
                      title={list.items.length === 0 ? 'Add titles first' : 'A copy-paste code any SlickSync can import - no MDBList/SIMKL account needed'}
                    >
                      Share as code
                    </MoreMenuItem>
                  </MoreMenuSection>

                  <div className="mx-2 my-1.5 border-t border-default" />
                  <div className="px-2">
                    <MoreMenuItem icon={<TrashIcon className="w-4 h-4" />} tint="error" onClick={() => { setShowMoreMenu(false); setDeleting(true); }}>
                      Delete catalog
                    </MoreMenuItem>
                  </div>
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>
      </div>
    </div>
  ) : null;

  const detailActions = editActions ? (
    <div className="flex items-center gap-2 flex-wrap">
      {backButton}
      {editActions}
    </div>
  ) : backButton;

  // v2 identity block (cover, name, pills, facts, buttons) once the catalog
  // has loaded; loading / not-found keep the plain heading.
  const v2Head = v2 && !!list && !isLoading && !notFound;

  return (
    <Wrapper>
      {layoutMode !== 'nebula' && (
        <Header
          title={
            <Breadcrumbs
              items={[{ label: 'Catalogs', href: '/catalogs' }, { label: title }]}
              className="text-xl font-semibold"
            />
          }
          subtitle={v2Head ? '' : subtitle}
          actions={v2Head ? backButton : detailActions}
        />
      )}

      <div className={layoutMode === 'nebula' ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
      <div {...pageColumn(layoutMode, column)}>
        {layoutMode === 'nebula' && (
          v2Head
            ? <NebulaPageHeading title="Catalogs" leading={backButton} />
            : <NebulaPageHeading title={title} subtitle={subtitle || 'Catalogs'} leading={backButton} actions={editActions} phoneRow />
        )}

        {v2Head && list && (
          <CatalogV2Head
            list={list}
            coverStyle={coverColorStyle}
            handlers={{
              onSuggest: handleOpenSuggest,
              onRename: () => { setRenameValue(list.name); setRenaming(true); },
              onCoverArt: () => setShowCoverPicker(true),
              onContentRating: openPolicyModal,
              onSmartRule: () => setSmartOpen(true),
              onRefresh: handleOpenRefresh,
              onRestoreRemoval: handleRestoreRemoval,
              onToggleShared: handleToggleShared,
              onDelete: () => setDeleting(true),
              onShareCode: () => setShowShareCode(true),
              onPublish: openShareLink,
              onExportMdblist: () => setShowExportConfirm(true),
              onExportSimkl: handleOpenExportSimkl,
            }}
          />
        )}

        {/* Cover banner - only rendered once a custom cover is actually set;
            this page never had a collage/placeholder here before, so there's
            nothing to "fall back" to otherwise (unlike the index card).
            The cover can be anything a user pastes/uploads via
            AvatarPickerModal - a portrait poster, a landscape backdrop, at
            any resolution - so a single object-cover <img> stretched to
            this banner's full page width forces one of two bad outcomes:
            contain-fit leaves a thin sliver in an empty strip ("looks
            ridiculous" - confirmed feedback), while cover-fit on a
            moderate-res poster upscales it 2x+ to fill the width and comes
            out visibly blurry (also confirmed - same complaint, different
            image). Fixed both at once the way Modal.tsx's own
            backdropImage already does: a blurred, scaled-up copy fills the
            full box (its own softness is invisible under blur(24px), same
            as Modal), while a second copy sits on top at its natural size
            (max-h/max-w-full only, no forced stretch) - crisp because it's
            never upscaled past its own resolution, however small. */}
        {!v2Head && list && (list.coverImageUrl || list.coverColorIndex !== null) && (
          <div className="relative mb-6 h-40 md:h-56 rounded-xl overflow-hidden bg-black">
            {list.coverImageUrl ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={list.coverImageUrl}
                  alt=""
                  aria-hidden="true"
                  className="absolute inset-0 w-full h-full object-cover scale-110"
                  style={{ filter: 'blur(24px) brightness(0.55)' }}
                />
                <div className="absolute inset-0 flex items-center justify-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={list.coverImageUrl} alt="" className="relative max-h-full max-w-full object-contain" />
                </div>
              </>
            ) : (
              <div className="w-full h-full" style={coverColorStyle(list.coverColorIndex!)} />
            )}
          </div>
        )}

        {/* Held back or can't update (owner only) - gone once a refresh applies. */}
        {list?.refreshProblem && (!v2Head || list.items.length === 0) && (
          <div className="mb-4">
            <CatalogProblemBanner
              problem={list.refreshProblem}
              action={v2Head
                ? <V2Button onClick={handleOpenRefresh} disabled={loadingRefreshDiff}>Review refresh</V2Button>
                : tv(<Button variant="secondary" size="sm" onClick={handleOpenRefresh} isLoading={loadingRefreshDiff}>Review refresh</Button>, handleOpenRefresh)}
            />
          </div>
        )}

        {!v2Head && list && !list.isOwner && (
          <div className="flex items-center gap-2 mb-4 p-3 rounded-lg bg-subtle border border-default">
            <ShareIcon className="w-4 h-4 text-muted shrink-0" />
            <p className="text-xs text-muted">
              Shared with you by another account on this instance - read only, you can browse and open titles but can&apos;t edit this catalog.
            </p>
          </div>
        )}

        <PageSection>
          {notFound ? (
            <Card padding="lg" className="text-center">
              <RectangleStackIcon className="w-10 h-10 mx-auto text-subtle mb-3" />
              <p className="text-sm text-muted">This catalog doesn&apos;t exist (it may have been deleted).</p>
              {tv(<Button variant="secondary" size="sm" className="mt-4" onClick={() => router.push('/catalogs')}>Back to Catalogs</Button>, () => router.push('/catalogs'))}
            </Card>
          ) : isLoading ? (
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="aspect-[2/3] rounded-md skeleton-fill" />
              ))}
            </div>
          ) : list && list.items.length === 0 ? (
            <Card padding="lg" className="text-center">
              <RectangleStackIcon className="w-10 h-10 mx-auto text-subtle mb-3" />
              <p className="text-sm text-muted">No titles yet.</p>
              <p className="text-xs text-subtle mt-1">Open any movie or show and use &quot;Add to catalog&quot;.</p>
            </Card>
          ) : list ? (
            <>
              {v2Head && (
                <CatalogV2Toolbar
                  isOwner={list.isOwner}
                  query={searchQuery}
                  onQuery={setSearchQuery}
                  sortControl={(
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-muted">Sort:</span>
                      <select
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value as SortKey)}
                        aria-label="Sort list"
                        className="px-2.5 py-1.5 rounded-lg text-[13px] font-medium bg-surface text-default border border-default cursor-pointer"
                      >
                        {SORT_OPTIONS.map((opt) => (
                          <option key={opt.key} value={opt.key}>{opt.label}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  selectMode={selectMode}
                  onEnterSelect={() => setSelectMode(true)}
                  onExitSelect={exitSelectMode}
                  totalCount={sortedItems.length}
                  selectedCount={selectedIds.size}
                  onSelectAll={() => setSelectedIds(new Set(sortedItems.map((i) => i.id)))}
                  onDeselectAll={() => setSelectedIds(new Set())}
                  banner={list.refreshProblem ? (
                    <CatalogProblemBanner
                      problem={list.refreshProblem}
                      action={<V2Button onClick={handleOpenRefresh} disabled={loadingRefreshDiff}>Review refresh</V2Button>}
                    />
                  ) : undefined}
                />
              )}
              {!v2Head && list.items.length > 1 && (
                <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                  <div className="flex items-center gap-2">
                    {selectMode && list.isOwner ? (
                      <>
                        {tv(
                          <SelectAllCheckbox
                            totalCount={sortedItems.length}
                            selectedCount={selectedIds.size}
                            onSelectAll={() => setSelectedIds(new Set(sortedItems.map((i) => i.id)))}
                            onDeselectAll={() => setSelectedIds(new Set())}
                          />,
                          () => setSelectedIds(selectedIds.size === 0 ? new Set(sortedItems.map((i) => i.id)) : new Set()),
                        )}
                        <span className="text-xs text-muted">{selectedIds.size} of {sortedItems.length} selected</span>
                        {/* Right next to "selected", not off on the far side
                            with Sort - real feedback that it read as "no way
                            to back out of Select mode" until stumbled on
                            much later. Only this side of the row changes
                            meaning between the two states (Select button ->
                            checkbox+count+Cancel); Sort stays put on the
                            right in both. */}
                        {tv(
                          <Button variant="ghost" size="sm" leftIcon={<XCircleIcon className="w-4 h-4" />} onClick={exitSelectMode}>
                            Cancel
                          </Button>,
                          exitSelectMode,
                        )}
                      </>
                    ) : list.isOwner ? (
                      tv(
                        <Button variant="ghost" size="sm" leftIcon={<CheckCircleIcon className="w-4 h-4" />} onClick={() => setSelectMode(true)}>
                          Select
                        </Button>,
                        () => setSelectMode(true),
                      )
                    ) : (
                      <Badge variant="muted" size="sm">Shared with you - read only</Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-muted">Sort:</span>
                    {(() => {
                      const sortSelect = (
                        <select
                          ref={sortSelectRef}
                          value={sortBy}
                          onChange={(e) => setSortBy(e.target.value as SortKey)}
                          aria-label="Sort list"
                          className="px-2.5 py-1 rounded-md text-xs font-medium bg-surface-hover text-muted hover:text-default border border-default cursor-pointer"
                        >
                          {SORT_OPTIONS.map((opt) => (
                            <option key={opt.key} value={opt.key}>{opt.label}</option>
                          ))}
                        </select>
                      );
                      return isTV ? <TVFocusable onEnterPress={() => sortSelectRef.current?.focus()}>{sortSelect}</TVFocusable> : sortSelect;
                    })()}
                  </div>
                </div>
              )}
              {v2Head && searchTerm && sortedItems.length === 0 && (
                <p className="text-sm text-muted py-6">No title here matches &quot;{searchQuery.trim()}&quot;.</p>
              )}
              {!selectMode && sortBy !== 'default' && (
                <p className="text-xs text-subtle mb-3">Switch to List order to drag-reorder titles.</p>
              )}
              {/* restrictToParentElement clamps the dragged card's translate
                  to the grid's own bounds - without it, dragging a card far
                  right/down moves it (via CSS transform) past the grid's
                  edge, which the browser treats as real overflowing content
                  and grows the page's scrollable width to fit, making the
                  whole page appear wider than it is and pushing later cards
                  off-screen until the drag ends. */}
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} modifiers={[restrictToParentElement]}>
                <SortableContext items={sortedItems.map((i) => i.id)} strategy={rectSortingStrategy}>
                  <div className={v2Head
                    ? 'grid grid-cols-3 min-[640px]:grid-cols-4 min-[768px]:grid-cols-6 min-[1700px]:grid-cols-8 min-[2300px]:grid-cols-10 min-[3000px]:grid-cols-12 gap-3'
                    : 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3'}>
                    {sortedItems.map((item) => (
                      <CatalogGridCard
                        key={item.id}
                        item={item}
                        ratings={ratingsById[item.id]}
                        watched={watchedStatus[item.id]}
                        inWatchlist={inWatchlistIds.has(item.id)}
                        showWatchlistMenu={enableWatchlist}
                        showWatchlistBadge={enableWatchlist}
                        showWatchedMenu={enableWatchedIndicators}
                        showWatchedBadge={enableWatchedIndicators}
                        onOpenDetails={handleOpenDetails}
                        onToggleWatchlist={toggleWatchlist}
                        onToggleWatched={toggleWatched}
                        isMenuOpen={openMenuKey === item.id}
                        onMenuOpenChange={handleMenuOpenChange}
                        onRemove={list.isOwner ? handleRemoveItem : undefined}
                        selectMode={selectMode}
                        isSelected={selectedIds.has(item.id)}
                        onToggleSelect={toggleSelectItem}
                        disabled={!canReorder}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            </>
          ) : null}
        </PageSection>
      </div>
      </div>

      {/* Floating bulk-action bar - same pattern as users/page.tsx. */}
      <AnimatePresence>
        {selectMode && selectedIds.size > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 100 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 100 }}
            className="fixed bottom-8 left-1/2 -translate-x-1/2 z-50"
          >
            <div className="flex items-center gap-4 px-6 py-4 rounded-2xl shadow-2xl bg-surface border border-default backdrop-blur-xl">
              <div className="flex items-center gap-2 pr-4 border-r border-default">
                <div className="w-8 h-8 rounded-lg bg-primary-muted flex items-center justify-center">
                  <span className="text-sm font-bold text-primary">{selectedIds.size}</span>
                </div>
                <span className="text-sm text-muted">selected</span>
              </div>
              {tv(
                <Button variant="danger" size="sm" leftIcon={<TrashIcon className="w-4 h-4" />} onClick={() => setShowBulkDeleteConfirm(true)}>
                  Remove
                </Button>,
                () => setShowBulkDeleteConfirm(true),
              )}
              {tv(
                <button
                  onClick={exitSelectMode}
                  aria-label="Exit selection"
                  className="p-2 rounded-lg text-muted hover:bg-surface-hover transition-colors"
                >
                  <XMarkIcon className="w-5 h-5" />
                </button>,
                exitSelectMode,
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmModal
        isOpen={showBulkDeleteConfirm}
        onClose={() => setShowBulkDeleteConfirm(false)}
        onConfirm={handleBulkDelete}
        title="Remove titles"
        description={`Remove ${selectedIds.size} title${selectedIds.size !== 1 ? 's' : ''} from "${list?.name}"? This removes them from this catalog only — nothing about your watch history changes.`}
        confirmText={isBulkDeleting ? 'Removing...' : 'Remove'}
        variant="danger"
        isLoading={isBulkDeleting}
      />

      <ConfirmModal
        isOpen={showExportConfirm}
        onClose={() => setShowExportConfirm(false)}
        onConfirm={handleExportToMdblist}
        title="Export to MDBList"
        description={`This creates a new, separate MDBList list from "${list?.name}"'s ${list?.items?.length || 0} title${list?.items?.length !== 1 ? 's' : ''}. SlickSync can create the list, but adding it as a catalog inside an addon (e.g. AIOMetadata) is a manual step in that addon's own settings afterward. It's a one-time copy either way — later changes to this Catalog won't reach the exported list, and vice versa.`}
        confirmText={exporting ? 'Exporting...' : 'Export'}
        isLoading={exporting}
      />

      {/* Export result - links straight to the real created list. MDBList's
          create-list response includes the actual public URL directly
          (confirmed live this session), so there's no guessing at a
          username/slug format here. */}
      {/* Share link for cross-instance subscription. Deliberately explicit
          about what does and does not travel: the reason this is safe to hand
          to another household is that it carries titles only. */}
      <Modal isOpen={showShareLink} onClose={() => { setShowShareLink(false); setConfirmRevoke(false); }} title="Publish to other instances" size="md">
        <div className="space-y-4">
          {shareBusy && !shareLink ? (
            <p className="text-sm text-muted">Creating the share link...</p>
          ) : shareLink ? (
            <>
              <p className="text-sm text-default">
                Anyone with this link can subscribe to <span className="font-semibold">{list?.name}</span> from their own SlickSync.
                They get the list of titles - it plays through <em>their</em> addons and debrid, not yours.
              </p>

              <div>
                <label className="block text-xs font-medium mb-1.5 text-muted">Share link</label>
                <input
                  readOnly
                  value={shareLink}
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full px-3 py-2 rounded-lg text-xs font-mono focus:outline-none"
                  style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                />
                <p className="text-xs text-subtle mt-1.5">
                  Built from the address you are viewing this on. If your instance is reached on a different hostname, edit that part when you send it.
                </p>
              </div>

              <div className="text-xs text-muted space-y-1">
                <p><span className="text-default font-medium">What is shared:</span> title, year and poster of each item.</p>
                <p><span className="text-default font-medium">What is not:</span> your credentials, addons, users, or watch history.</p>
                <p>The subscriber can refresh it on a schedule, so changes you make here reach them automatically.</p>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" onClick={copyShareLink} disabled={shareBusy}>Copy link</Button>
                <Button size="sm" variant="ghost" onClick={rotateShareLink} disabled={shareBusy}>Issue a new link</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(true)} disabled={shareBusy}>Unpublish</Button>
              </div>

              {confirmRevoke && (
                <div className="rounded-lg p-3 text-xs space-y-2" style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)' }}>
                  <p className="text-default">
                    Unpublish this catalog? The link stops working immediately. Anyone already subscribed keeps the titles they last pulled -
                    this cannot reach into their instance and remove them.
                  </p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="danger" onClick={revokeShareLink} disabled={shareBusy}>Unpublish</Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(false)} disabled={shareBusy}>Cancel</Button>
                  </div>
                </div>
              )}

              <p className="text-xs text-subtle">
                &quot;Issue a new link&quot; replaces this one - the old URL stops working straight away, so only use it if the link leaked.
              </p>
            </>
          ) : null}
        </div>
      </Modal>

      <Modal isOpen={!!exportResult} onClose={() => setExportResult(null)} title="Exported to MDBList" size="sm">
        {exportResult && (
          <div className="space-y-3">
            <p className="text-sm text-default">Created <span className="font-semibold">{exportResult.name}</span> on MDBList.</p>
            <div className="text-xs text-muted space-y-1">
              <p>{exportResult.added ?? 0} added{exportResult.existing ? `, ${exportResult.existing} already existed` : ''}{exportResult.notFound ? `, ${exportResult.notFound} not found on MDBList` : ''}.</p>
            </div>
            {exportResult.url ? (
              <a
                href={exportResult.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-primary hover:underline inline-block"
              >
                Open &quot;{exportResult.name}&quot; on MDBList →
              </a>
            ) : (
              <a
                href="https://mdblist.com/lists"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-primary hover:underline inline-block"
              >
                Open your MDBList lists →
              </a>
            )}
            <div className="flex justify-end pt-2">
              <Button variant="ghost" size="sm" onClick={() => setExportResult(null)}>Close</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Export to SIMKL - picks which linked user's Plan to Watch gets this
          catalog's titles added to it (see server/utils/simklLists.js). */}
      <Modal isOpen={showExportSimkl} onClose={() => setShowExportSimkl(false)} title="Export to SIMKL" size="sm">
        <div className="space-y-4">
          {simklUsersLoaded && simklUsers.length === 0 ? (
            <p className="text-sm text-muted">
              No users have linked a SIMKL account yet. Link one from a user&apos;s own page (Users → open a user → Link SIMKL), then come back here.
            </p>
          ) : (
            <>
              <div>
                <label className="block text-xs font-medium text-muted mb-1.5">Add to which user&apos;s SIMKL Plan to Watch?</label>
                <select
                  value={exportSimklUserId}
                  onChange={(e) => setExportSimklUserId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-surface-hover text-default text-sm border border-transparent focus:border-primary focus:outline-none"
                >
                  <option value="">Select a SIMKL-linked user…</option>
                  {simklUsers.map((u) => (
                    <option key={u.id} value={u.id}>{u.username}</option>
                  ))}
                </select>
                <p className="text-xs text-subtle mt-1.5">
                  Adds this catalog&apos;s {list?.items?.length || 0} title{list?.items?.length !== 1 ? 's' : ''} to that user&apos;s SIMKL Plan to Watch. SIMKL doesn&apos;t expose named lists via API yet, so this is the closest equivalent — it&apos;s additive, nothing already on their SIMKL account is removed.
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setShowExportSimkl(false)} disabled={exportingSimkl}>Cancel</Button>
                <Button variant="primary" size="sm" onClick={handleExportToSimkl} disabled={!exportSimklUserId || exportingSimkl}>
                  {exportingSimkl ? 'Exporting…' : 'Export'}
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <Modal isOpen={!!exportSimklResult} onClose={() => setExportSimklResult(null)} title="Exported to SIMKL" size="sm">
        {exportSimklResult && (
          <div className="space-y-3">
            <p className="text-sm text-default">Added to <span className="font-semibold">{exportSimklResult.username}</span>&apos;s SIMKL Plan to Watch.</p>
            <div className="text-xs text-muted space-y-1">
              <p>{exportSimklResult.added} added{exportSimklResult.existing ? `, ${exportSimklResult.existing} already there` : ''}{exportSimklResult.notFound ? `, ${exportSimklResult.notFound} not found on SIMKL` : ''}.</p>
            </div>
            <div className="flex justify-end pt-2">
              <Button variant="ghost" size="sm" onClick={() => setExportSimklResult(null)}>Close</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Content rating ALLOWLIST (server/utils/contentRating.js) - checking
          a rating means KEEP it. Applying removes everything else from this
          catalog right now. Always preview before apply; apply always
          leaves a one-step undo (the "Restore last removal" button above,
          shown whenever list.lastRemovalAt is set). */}
      <Modal isOpen={showPolicyModal} onClose={() => setShowPolicyModal(false)} title="Content Rating" size="lg">
        <div className="space-y-4">
          <div
            className="text-sm rounded-lg p-3"
            style={{ background: 'var(--color-warning-muted)', color: 'var(--color-warning)', border: '1px solid var(--color-warning)' }}
          >
            <strong>This removes titles from the catalog, and stays enforced automatically</strong> - any title added later that doesn&apos;t match gets rejected, and a daily sweep catches anything that slips in another way (import, refresh, etc.), until you clear the policy. Check the ratings you want to KEEP - everything else gets removed when you apply. Preview shows exactly what stays and what goes before anything changes, and the most recent removal can always be undone afterward.
          </div>
          <p className="text-xs text-subtle">
            {loadingBreakdown ? 'Checking what\'s currently in this catalog...' : ratingBreakdown
              ? `Currently: ${Object.entries(ratingBreakdown.counts).map(([r, n]) => `${n} ${r}`).join(', ') || 'nothing rated yet'}${ratingBreakdown.unknownCount > 0 ? `, ${ratingBreakdown.unknownCount} unrated/unknown` : ''} (${ratingBreakdown.checked} total).`
              : null}
          </p>
          <div className="grid grid-cols-2 gap-2">
            {RATING_OPTIONS.map((rating) => (
              <label key={rating} className="flex items-center gap-2 text-sm text-default cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftRatings.includes(rating)}
                  onChange={() => { toggleDraftRating(rating); setPreviewResult(null); }}
                  className="rounded"
                />
                {rating}
                {ratingBreakdown?.counts[rating] ? (
                  <span className="text-subtle">({ratingBreakdown.counts[rating]})</span>
                ) : null}
              </label>
            ))}
          </div>

          {previewResult && (
            <div className="space-y-2 pt-1">
              <p className="text-sm font-medium text-default">
                {previewResult.remove.length === 0
                  ? 'Nothing would be removed.'
                  : `${previewResult.remove.length} of ${previewResult.checked} would be removed, ${previewResult.keep.length} would stay.`}
              </p>
              {previewResult.remove.length > 0 && (
                <div className="max-h-72 overflow-y-auto grid grid-cols-4 sm:grid-cols-5 gap-2 rounded-lg p-2" style={{ background: 'var(--color-surface-hover)' }}>
                  {previewResult.remove.map((item) => (
                    <div key={item.id} className="text-left">
                      <div className="relative rounded-md overflow-hidden aspect-[2/3] bg-surface border border-default">
                        {item.poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={item.poster} alt="" className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-[10px] text-subtle p-1 text-center">{item.name}</div>
                        )}
                        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/0 to-black/0" />
                        <Badge variant="error" size="sm" className="absolute bottom-1 left-1 right-1 justify-center">{item.rated}</Badge>
                      </div>
                      <p className="text-[10px] text-muted mt-0.5 truncate" title={item.name}>{item.name}</p>
                    </div>
                  ))}
                </div>
              )}
              {previewResult.unknown.length > 0 && (
                <p className="text-xs text-subtle">
                  {previewResult.unknown.length} title{previewResult.unknown.length !== 1 ? 's have' : ' has'} no rating on file (OMDb doesn&apos;t have one, or it hasn&apos;t been looked up) - kept either way, since an unknown rating is never auto-removed.
                </p>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" size="sm" onClick={() => setShowPolicyModal(false)} disabled={applying}>Cancel</Button>
            {!previewResult ? (
              <Button variant="secondary" size="sm" onClick={handlePreview} isLoading={previewing}>
                Preview
              </Button>
            ) : (
              <Button variant="danger" size="sm" onClick={handleApply} isLoading={applying}>
                {draftRatings.length === 0 ? 'Save (clear policy)' : `Apply${previewResult.remove.length > 0 ? ` & Remove ${previewResult.remove.length}` : ''}`}
              </Button>
            )}
          </div>
        </div>
      </Modal>

      {/* Refresh from source - never a silent replace. Shows exactly what
          the re-pull found before touching anything; applying wholesale-
          replaces itemsJson, so titles added/removed by hand since import
          are lost either way, but at least never as a surprise. */}
      <Modal isOpen={!!refreshDiff} onClose={() => setRefreshDiff(null)} title="Refresh from source" size="sm">
        {refreshDiff && (
          <div className="space-y-4">
            <p className="text-sm text-default">
              The source list currently has <span className="font-semibold">{refreshDiff.added}</span> new title{refreshDiff.added !== 1 ? 's' : ''} and is missing <span className="font-semibold">{refreshDiff.removed}</span> title{refreshDiff.removed !== 1 ? 's' : ''} this catalog has ({refreshDiff.unchanged} unchanged).
            </p>
            <p className="text-xs text-muted">
              Applying replaces this catalog&apos;s titles with the source list&apos;s current contents. Any titles you&apos;ve added or removed by hand since importing will be lost.
            </p>
            <div className="p-3 rounded-lg bg-surface-hover space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-default">Auto-refresh</p>
                  <p className="text-xs text-muted">
                    {list?.autoRefresh && list.lastAutoRefreshAt
                      ? `Last auto-refreshed ${new Date(list.lastAutoRefreshAt).toLocaleDateString()}`
                      : 'Automatically re-pull and apply, no confirmation'}
                  </p>
                </div>
                <ToggleSwitch checked={!!list?.autoRefresh} onChange={handleToggleAutoRefresh} disabled={savingAutoRefresh} />
              </div>
              {list?.autoRefresh && (
                <div className="flex items-center gap-2 pt-1 border-t border-default">
                  <p className="text-xs text-muted pt-2">Schedule</p>
                  <div className="flex gap-1 pt-2">
                    {(['daily', 'weekly'] as const).map((freq) => {
                      const active = (list.autoRefreshFrequency || 'daily') === freq;
                      return (
                        <button
                          key={freq}
                          type="button"
                          onClick={() => handleChangeAutoRefreshFrequency(freq)}
                          disabled={savingAutoRefresh}
                          className={`px-2.5 py-1 rounded-lg text-xs font-medium capitalize transition-colors disabled:opacity-50 ${active ? 'seg-on' : 'seg-off-subtle'}`}
                        >
                          {freq}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setRefreshDiff(null)}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={handleApplyRefresh} isLoading={applyingRefresh}>Apply</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal isOpen={smartOpen} onClose={() => setSmartOpen(false)} title="Smart rule" size="md">
        <div className="space-y-4">
          <p className="text-xs text-muted">
            A Smart Catalog keeps its criteria instead of a fixed list, and re-evaluates them daily. Leave a field
            blank to not filter on it.
          </p>

          <SmartRuleForm draft={smartDraft} setDraft={setSmartDraft} lumiereReady={lumiereReady} />

          <label className="flex items-start gap-2 text-xs text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={smartDraft.unwatchedOnly === true}
              onChange={(e) => setSmartDraft((d) => ({ ...d, unwatchedOnly: e.target.checked }))}
              className="mt-0.5"
            />
            <span>Only titles nobody in the household has watched. Answered from your own history{lumiereReady ? ', and left out before counting, so the catalog still fills up' : ''}.</span>
          </label>

          <p className="text-[11px] text-subtle">
            {lumiereReady
              ? 'Uses your LumiereDB (IMDb’s data) - or TMDb, for a rule about keywords.'
              : 'Needs a TMDb key, or a LumiereDB address in Settings → External API Keys.'}{' '}
            If the rule ever cannot be evaluated, the catalog keeps the titles it already has rather than being emptied.
          </p>

          <div className="flex justify-between gap-2 pt-1">
            {list?.smartRuleJson
              ? <Button variant="ghost" size="sm" onClick={() => saveSmartRule(true)} disabled={smartSaving}>Clear rule</Button>
              : <span />}
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setSmartOpen(false)}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={() => saveSmartRule(false)} isLoading={smartSaving}>Save and run</Button>
            </div>
          </div>
        </div>
      </Modal>

      <Modal isOpen={renaming} onClose={() => setRenaming(false)} title="Rename list" size="sm">
        <div className="space-y-4">
          <input
            autoFocus
            type="text"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleRename(); }}
            className="w-full px-3 py-2 rounded-lg bg-surface-hover text-default text-sm border border-transparent focus:border-primary focus:outline-none"
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setRenaming(false)}>Cancel</Button>
            <Button variant="primary" size="sm" onClick={handleRename} disabled={!renameValue.trim()}>Save</Button>
          </div>
        </div>
      </Modal>

      <Modal isOpen={deleting} onClose={() => setDeleting(false)} title="Delete list" size="sm">
        <div className="space-y-4">
          <p className="text-sm text-muted">Delete <span className="font-medium text-default">{list?.name}</span>? This removes the list only — nothing about your watch history changes.</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setDeleting(false)}>Cancel</Button>
            <Button variant="danger" size="sm" onClick={handleDelete}>Delete</Button>
          </div>
        </div>
      </Modal>

      {/* Suggest titles - purely a review step. Opening this never adds
          anything; only "Add selected" below does. */}
      <Modal isOpen={suggesting} onClose={() => setSuggesting(false)} title={`Suggest titles for "${list?.name || ''}"`} size="xl">
        <div className="space-y-4">
          {loadingSuggestions ? (
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-4">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="aspect-[2/3] rounded-md skeleton-fill" />
              ))}
            </div>
          ) : suggestions.length === 0 ? (
            <p className="text-sm text-muted text-center py-6">
              No matches found for &quot;{list?.name}&quot; — try renaming the catalog to something more specific (e.g. &quot;Halloween&quot;, &quot;Christmas&quot;) and suggest again.
            </p>
          ) : (
            <>
              <p className="text-xs text-muted">
                {selectedSuggestionIds.size} of {suggestions.length} selected — uncheck anything that doesn&apos;t belong, nothing is added until you confirm.
              </p>
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-4 max-h-[65vh] overflow-y-auto pr-1">
                {suggestions.map((s) => {
                  const checked = selectedSuggestionIds.has(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setSelectedSuggestionIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(s.id)) next.delete(s.id); else next.add(s.id);
                          return next;
                        });
                      }}
                      className="text-left group"
                    >
                      <div className={`relative rounded-md overflow-hidden aspect-[2/3] bg-surface-hover border-2 transition-colors ${checked ? 'border-primary' : 'border-transparent group-hover:border-default'}`}>
                        {s.poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={s.poster} alt="" className="w-full h-full object-cover" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-xs text-subtle p-1 text-center">{s.name}</div>
                        )}
                        <div className={`absolute inset-0 transition-colors ${checked ? 'bg-primary/20' : 'bg-black/0 group-hover:bg-black/10'}`} />
                        <div className={`absolute top-1.5 right-1.5 w-5 h-5 rounded-sm border flex items-center justify-center ${checked ? 'bg-primary-solid border-primary-solid' : 'bg-black/50 border-white/60'}`}>
                          {checked && <span className="text-white text-xs leading-none">✓</span>}
                        </div>
                      </div>
                      <p className="mt-1.5 text-xs text-default leading-snug line-clamp-2">
                        {s.name}{s.year ? <span className="text-subtle"> ({s.year})</span> : ''}
                      </p>
                    </button>
                  );
                })}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setSuggesting(false)}>Cancel</Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={handleAddSelectedSuggestions}
                  isLoading={addingSuggestions}
                  disabled={selectedSuggestionIds.size === 0}
                >
                  Add {selectedSuggestionIds.size || ''} title{selectedSuggestionIds.size !== 1 ? 's' : ''}
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      {list && (
        <ShareCodeDialog
          isOpen={showShareCode}
          onClose={() => setShowShareCode(false)}
          title="Share catalog as code"
          summary={`the catalog “${list.name}” and its ${list.items.length} title${list.items.length === 1 ? '' : 's'}`}
          generate={() => encodeCatalogShareCode({
            name: list.name,
            description: list.description || undefined,
            items: list.items.map((i) => ({ id: i.id, type: i.type, name: i.name, poster: i.poster ?? null, year: i.year ?? null })),
          })}
        />
      )}
      {detail && (
        <MediaDetailModal
          isOpen={!!detail}
          onClose={() => setDetail(null)}
          itemId={detail.id}
          itemType={detail.type}
          fallbackTitle={detail.name}
          fallbackPoster={detail.poster || undefined}
          fallbackRating={ratingsById[detail.id]?.imdbRating}
          fallbackRottenTomatoes={ratingsById[detail.id]?.rottenTomatoes}
          fallbackMetacritic={ratingsById[detail.id]?.metacritic}
        />
      )}

      {list && showCoverPicker && (
        <AvatarPickerModal
          isOpen={showCoverPicker}
          onClose={() => setShowCoverPicker(false)}
          name={list.name}
          currentAvatarUrl={list.coverImageUrl}
          currentColorIndex={list.coverColorIndex ?? 0}
          title=""
          previewShape="rect"
          size="lg"
          onSave={handleCoverSave}
        />
      )}

    </Wrapper>
  );
}
