'use client';

import { useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { FilterTabs, FilterTabOption } from './FilterTabs';
import { SearchInput } from './Input';
import { SelectAllCheckbox } from './SelectAllCheckbox';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { Card } from './Card';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { TOPBAR_TUCK_EVENT, topbarBottom, topbarTucked } from '@/lib/topbarTuck';

/**
 * Sticky filters: the toolbar stays under the top bar as the page scrolls,
 * so the search box and filters are always in reach. Scrolling down quickly
 * tucks it out of the way; scrolling up a little brings it back. While it is
 * stuck it gets a solid backing (it normally sits on its panel's own glass).
 * Where the top bar ends is read as you scroll and again whenever the bar
 * changes size: it shrinks over a moment when its menu folds away, mostly
 * after the scroll that set it off has stopped, and a row placed only on
 * scroll was left about 100px below it.
 */
function useStickyToolbar(ref: React.RefObject<HTMLDivElement | null>, off: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el || off) return;
    let frame = 0;
    let last = window.scrollY;
    let lastAt = performance.now();
    // Set by a scroll; a resize only places the row again. Speed is measured
    // between scrolls alone: a resize landing between two of them would make
    // an ordinary scroll look like a flick and tuck the row away.
    let moved = false;
    let watched: HTMLElement | null = null;
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => onResize());
    const update = () => {
      frame = 0;
      const bar = document.querySelector<HTMLElement>('[data-nebula-topbar]');
      if (resized && bar !== watched) {
        if (watched) resized.unobserve(watched);
        if (bar) resized.observe(bar);
        watched = bar;
      }
      // Snug under the bar's own panel: its outer padding is empty space. With
      // the bar tucked away on a phone, up into its place, clear of the status bar.
      const top = bar && topbarTucked()
        ? Math.round(parseFloat(getComputedStyle(bar).top) || 0) + 8
        : bar ? Math.max(0, Math.round(topbarBottom(bar)) - 10) : 8;
      el.style.top = `${top}px`;
      const y = window.scrollY;
      const stuck = y > 0 && el.getBoundingClientRect().top <= top + 1;
      el.classList.toggle('stuck', stuck);
      if (!moved) {
        if (!stuck) el.classList.remove('tucked');
        return;
      }
      moved = false;
      const now = performance.now();
      const d = y - last;
      // Pixels a millisecond: an ordinary wheel turn or a slow drag is well
      // under one, a flick of the finger or a held Page Down is over it.
      const speed = d / Math.max(8, now - lastAt);
      last = y;
      lastAt = now;
      if (!stuck || d < -3) el.classList.remove('tucked');
      else if (speed > 1.3) el.classList.add('tucked');
    };
    const onResize = () => { if (!frame) frame = requestAnimationFrame(update); };
    const onScroll = () => { moved = true; onResize(); };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener(TOPBAR_TUCK_EVENT, onResize);
    return () => { cancelAnimationFrame(frame); resized?.disconnect(); window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onResize); window.removeEventListener(TOPBAR_TUCK_EVENT, onResize); el.classList.remove('stuck', 'tucked'); el.style.top = ''; };
  }, [ref, off]);
}

export interface PageToolbarSelectionConfig {
  totalCount: number;
  selectedCount: number;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}

export interface PageToolbarSearchConfig {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Fired on Enter. For searches too expensive to run per keystroke - an
   *  AI-backed lookup, say - where typing must not fire the request. */
  onSubmit?: () => void;
  /** This page's recent searches show under the empty box (Pages and cards → Recent searches). */
  recentKey?: string;
}

export interface PageToolbarFilterConfig {
  /** Stretch the tabs across the space between search and actions. */
  fill?: boolean;
  options: FilterTabOption[];
  activeKey: string;
  onChange: (key: string) => void;
  /** Unique layout ID for Framer Motion (use different IDs for multiple toolbars) */
  layoutId?: string;
  /** Control visibility for animated show/hide (defaults to true) */
  visible?: boolean;
  /** When true, each tab becomes a dnd-kit drop target — must be rendered
   *  inside a DndContext. See FilterTabs' matching prop. */
  enableDropTargets?: boolean;
  /** Droppable-id prefix, passed through to FilterTabs when enableDropTargets is set. */
  dropTargetPrefix?: string;
}

export interface PageToolbarPrimaryTabsConfig {
  options: FilterTabOption[];
  activeKey: string;
  onChange: (key: string) => void;
  /** Unique layout ID for Framer Motion */
  layoutId?: string;
}

export interface PageToolbarViewConfig {
  mode: 'grid' | 'list';
  onChange: (mode: 'grid' | 'list') => void;
  showLabels?: boolean;
}

export interface PageToolbarProps {
  /** Selection checkbox configuration */
  selectionConfig?: PageToolbarSelectionConfig;
  
  /** Search input configuration */
  searchConfig?: PageToolbarSearchConfig;
  
  /** Primary navigation tabs (larger, always visible) - used for top-level view switching */
  primaryTabs?: PageToolbarPrimaryTabsConfig;
  
  /** Filter tabs configuration (smaller, can be conditionally shown) */
  filterTabs?: PageToolbarFilterConfig;
  
  /** View mode toggle configuration (grid/list) */
  viewModeConfig?: PageToolbarViewConfig;
  
  /** Primary action button (e.g., "Add" button) */
  primaryAction?: React.ReactNode;
  
  /** Additional actions to render on the right side (before view toggle) */
  rightActions?: React.ReactNode;
  
  /** Custom content for the left section (replaces selection + search) */
  leftContent?: React.ReactNode;
  
  /** Custom content for the center section (replaces filter tabs) */
  centerContent?: React.ReactNode;
  
  /** Custom content for the right section (replaces view toggle + actions) */
  rightContent?: React.ReactNode;
  
  /** Visual variant */
  variant?: 'default' | 'card';
  
  /** Additional CSS classes */
  className?: string;
  
  /** Whether to animate on mount */
  animate?: boolean;
  
  /** Animation delay (in seconds) */
  animationDelay?: number;
  /** Stay under the top bar as the page scrolls (the default). Off where the toolbar sits inside something that scrolls or sticks by itself. */
  stick?: boolean;
}

/**
 * PageToolbar - A unified toolbar component for management pages
 * 
 * Features:
 * - 3-column responsive grid layout
 * - Optional selection checkbox with count
 * - Search input with consistent sizing
 * - Primary tabs for top-level navigation (larger, with icons)
 * - Filter tabs with animated sliding indicator (smaller, contextual)
 * - Grid/List view toggle
 * - Support for custom content in any section
 * - Card variant for visual separation
 * 
 * @example
 * ```tsx
 * <PageToolbar
 *   searchConfig={{
 *     value: searchQuery,
 *     onChange: setSearchQuery,
 *     placeholder: "Search items...",
 *   }}
 *   primaryTabs={{
 *     options: [
 *       { key: 'watch', label: 'Watch', icon: <PlayIcon /> },
 *       { key: 'tasks', label: 'Tasks', icon: <ClockIcon /> },
 *     ],
 *     activeKey: viewMode,
 *     onChange: setViewMode,
 *   }}
 *   filterTabs={{
 *     options: [{ key: 'all', label: 'All' }, { key: 'active', label: 'Active' }],
 *     activeKey: filter,
 *     onChange: setFilter,
 *     visible: viewMode === 'watch', // Only show when watch is active
 *   }}
 *   viewModeConfig={{
 *     mode: viewMode,
 *     onChange: setViewMode,
 *   }}
 * />
 * ```
 */
export function PageToolbar({
  selectionConfig,
  searchConfig,
  primaryTabs,
  filterTabs,
  viewModeConfig,
  primaryAction,
  rightActions,
  leftContent,
  centerContent,
  rightContent,
  variant = 'default',
  className = '',
  animate = true,
  animationDelay = 0,
  stick = true,
}: PageToolbarProps) {
  const hasLeftSection = leftContent || selectionConfig || searchConfig;
  const hasCenterSection = centerContent || primaryTabs || filterTabs;
  const hasRightSection = rightContent || rightActions || viewModeConfig;
  
  // Determine if filter tabs should be visible
  const showFilterTabs = filterTabs && filterTabs.visible !== false;

  // On a phone every page's tabs are the same sliding row - full names,
  // dragged, swiped or moved with the edge arrow - on a line of their own
  // under the search and actions, instead of a drop-down. Only one row is
  // ever mounted, so drop targets on the tabs (Addons' Protected) exist once.
  const isMobile = useIsMobile();
  // TV: Select all and the search box are remote stops (OK on the search box
  // opens the TV's keyboard).
  const isTV = useIsTV();
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef<HTMLDivElement>(null);
  useStickyToolbar(stickRef, isTV || variant === 'card' || !stick);
  const rowOnPhone = !!filterTabs;
  const phoneRow = rowOnPhone && isMobile;

  // flex-wrap so the actions drop to their own line rather than overflowing
  // on a narrow screen. Both sections used to be shrink-0 on a non-wrapping
  // row, so at phone widths the action buttons were pushed past the right
  // edge and clipped by the panel's overflow-x:hidden - rendered, but
  // literally unreachable (verified at 375px: the Add button sat at x=389 on
  // a 375px viewport and failed hit-testing).
  const toolbarContent = (
    <div className="relative flex flex-wrap items-center justify-between gap-3 md:gap-2 min-h-[44px]">
      {/* Left Section: Selection + Search */}
      <div className="flex items-center gap-3 min-w-0 flex-1 md:flex-none">
        {leftContent ? (
          leftContent
        ) : (
          <>
            {selectionConfig && (isTV ? (
              <TVFocusable
                className="inline-flex rounded-lg"
                onEnterPress={() => (selectionConfig.selectedCount === selectionConfig.totalCount && selectionConfig.totalCount > 0 ? selectionConfig.onDeselectAll() : selectionConfig.onSelectAll())}
              >
                <SelectAllCheckbox
                  totalCount={selectionConfig.totalCount}
                  selectedCount={selectionConfig.selectedCount}
                  onSelectAll={selectionConfig.onSelectAll}
                  onDeselectAll={selectionConfig.onDeselectAll}
                  title={selectionConfig.selectedCount === 0 ? 'Select all' : 'Deselect all'}
                />
              </TVFocusable>
            ) : (
              <SelectAllCheckbox
                totalCount={selectionConfig.totalCount}
                selectedCount={selectionConfig.selectedCount}
                onSelectAll={selectionConfig.onSelectAll}
                onDeselectAll={selectionConfig.onDeselectAll}
                title={
                  selectionConfig.selectedCount === 0
                    ? 'Select all'
                    : selectionConfig.selectedCount === selectionConfig.totalCount
                      ? 'Deselect all'
                      : 'Deselect all'
                }
              />
            ))}
            {searchConfig && (() => {
              const box = (
              <div ref={searchBoxRef} className={`h-11 flex items-center ${filterTabs?.fill ? 'w-40' : 'w-40 md:w-48 lg:w-56'}`}>
                <SearchInput
                  size="sm"
                  value={searchConfig.value}
                  onChange={(e) => searchConfig.onChange(e.target.value)}
                  placeholder={searchConfig.placeholder || 'Search...'}
                  onKeyDown={(e) => { if (e.key === 'Enter' && searchConfig.onSubmit) { e.preventDefault(); searchConfig.onSubmit(); } }}
                  recentKey={searchConfig.recentKey}
                />
              </div>
              );
              return isTV ? <TVFocusable className="rounded-lg" onEnterPress={() => searchBoxRef.current?.querySelector('input')?.focus()}>{box}</TVFocusable> : box;
            })()}
          </>
        )}
      </div>

      {/* Center Section: Primary Tabs + Filter Tabs. Fills the space between
          the search and the actions, the same gap on each side; it used to
          float centered over the row, which capped it at half the width. */}
      {!phoneRow && <div className={`hidden md:flex items-center gap-3 flex-1 min-w-0 ${filterTabs?.fill ? '' : 'justify-center'}`}>
        {centerContent ? (
          centerContent
        ) : (
          <>
            {/* Primary Tabs (larger, always visible) */}
            {primaryTabs && (
              <FilterTabs
                options={primaryTabs.options}
                activeKey={primaryTabs.activeKey}
                onChange={primaryTabs.onChange}
                layoutId={primaryTabs.layoutId || 'primary-tabs'}
                size="md"
              />
            )}
            
            {/* Divider + Filter Tabs (animated visibility) */}
            <AnimatePresence mode="wait">
              {showFilterTabs && (
                <motion.div
                  initial={{ opacity: 0, width: 0, marginLeft: 0 }}
                  animate={{ opacity: 1, width: 'auto', marginLeft: primaryTabs ? 12 : 0 }}
                  exit={{ opacity: 0, width: 0, marginLeft: 0 }}
                  transition={{ duration: 0.2, ease: 'easeInOut' }}
                  className={`flex items-center gap-3 overflow-hidden flex-1 min-w-0 ${filterTabs.fill ? '' : 'justify-center'}`}
                >
                  {/* Subtle divider between primary and filter tabs */}
                  {primaryTabs && (
                    <div className="h-6 w-px bg-default/50 shrink-0" />
                  )}

                  <FilterTabs
                    options={filterTabs.options}
                    activeKey={filterTabs.activeKey}
                    onChange={filterTabs.onChange}
                    layoutId={filterTabs.layoutId || 'filter-tabs'}
                    fill={filterTabs.fill}
                    size="sm"
                    enableDropTargets={filterTabs.enableDropTargets}
                    dropTargetPrefix={filterTabs.dropTargetPrefix}
                  />
                </motion.div>
              )}
            </AnimatePresence>

            {/* Fallback: Show filter tabs without animation if no primaryTabs */}
            {!primaryTabs && filterTabs && filterTabs.visible !== false && !showFilterTabs && (
              <FilterTabs
                options={filterTabs.options}
                activeKey={filterTabs.activeKey}
                onChange={filterTabs.onChange}
                layoutId={filterTabs.layoutId}
                fill={filterTabs.fill}
                size="sm"
                enableDropTargets={filterTabs.enableDropTargets}
                dropTargetPrefix={filterTabs.dropTargetPrefix}
              />
            )}
          </>
        )}
      </div>}

      {/* Right Section: Actions */}
      <div className="flex justify-end items-center gap-3 shrink-0 ml-auto">
        {/* Shown at every width. This used to be `hidden md:block`, which
            meant the main action of a page - Add user, Add group, Create
            invitation, Add/Browse addon - simply did not exist on a phone.
            The only way in was the empty-state button, so once a list had
            anything in it the page became read-only on mobile. */}
        {/* Grid or list for this page only (Themes sets the default). Phones are always grid. */}
        {primaryAction && <div>{primaryAction}</div>}
        {rightContent ? rightContent : rightActions}
      </div>

      {/* Phone: the full-name tab row on a line of its own. */}
      {phoneRow && filterTabs && showFilterTabs && (
        <div className="basis-full min-w-0">
          <FilterTabs
            options={filterTabs.options}
            activeKey={filterTabs.activeKey}
            onChange={filterTabs.onChange}
            layoutId={filterTabs.layoutId || 'filter-tabs'}
            fill
            size="sm"
            enableDropTargets={filterTabs.enableDropTargets}
            dropTargetPrefix={filterTabs.dropTargetPrefix}
          />
        </div>
      )}
    </div>
  );

  // Wrap in motion div for animation
  const animatedContent = animate ? (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: animationDelay }}
      ref={stickRef}
      className={`${stick ? 'page-toolbar-stick ' : ''}mb-8 ${className}`}
    >
      {toolbarContent}
    </motion.div>
  ) : (
    <div ref={stickRef} className={`${stick ? 'page-toolbar-stick ' : ''}mb-8 ${className}`}>{toolbarContent}</div>
  );

  // Wrap in Card if variant is 'card'
  if (variant === 'card') {
    return (
      <div className={`mb-6 ${className}`}>
        {animate ? (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: animationDelay }}
          >
            <Card padding="md">
              {toolbarContent}
            </Card>
          </motion.div>
        ) : (
          <Card padding="md">
            {toolbarContent}
          </Card>
        )}
      </div>
    );
  }

  return animatedContent;
}

/**
 * PageToolbarCompact - A simplified single-row toolbar for pages with minimal filtering needs
 */
export function PageToolbarCompact({
  searchConfig,
  viewModeConfig,
  rightActions,
  className = '',
}: Pick<PageToolbarProps, 'searchConfig' | 'viewModeConfig' | 'rightActions' | 'className'>) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      className={`flex items-center justify-between gap-4 mb-8 ${className}`}
    >
      {/* Search */}
      {searchConfig && (
        <div className="flex-1" style={{ maxWidth: '448px' }}>
          <SearchInput
            size="sm"
            value={searchConfig.value}
            onChange={(e) => searchConfig.onChange(e.target.value)}
            placeholder={searchConfig.placeholder || 'Search...'}
            onKeyDown={(e) => { if (e.key === 'Enter' && searchConfig.onSubmit) { e.preventDefault(); searchConfig.onSubmit(); } }}
            recentKey={searchConfig.recentKey}
          />
        </div>
      )}

      {/* Right side */}
      <div className="flex items-center gap-2">
        {rightActions}
      </div>
    </motion.div>
  );
}
