'use client';

import React, { useState, useCallback, useEffect, useRef, memo, useMemo, Fragment } from 'react';
import { pageColumn } from '@/lib/pageColumn';
import { useColumnPages } from '@/lib/arrange';
import { motion } from 'framer-motion';
import { useParams, useRouter } from 'next/navigation';
import { IntentLink as Link } from '@/components/layout/IntentLink';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';
import { TVLink } from '@/components/tv/TVLink';
import { api, User, Group, Addon } from '@/lib/api';
import { useLastKnown } from '@/lib/hooks/useLastKnown';
import { formatLastSync } from '@/lib/relativeTime';
import { Header, Breadcrumbs } from '@/components/layout/Header';
import { NebulaPageHeading } from '@/components/layout/NebulaTopbar';
import { displayEmail } from '@/lib/providers';
import { useLayoutMode } from '@/lib/layout-mode';
import { usePageDesign } from '@/lib/arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { GroupV2 } from '@/components/v2/GroupV2';
import { Button, Card, Avatar, AvatarColorSwatches, AvatarGroup, Badge, Modal, ConfirmModal, Input, ColorPicker, InlineEdit, ToggleSwitch, SyncBadge, VersionBadge, ResourceBadge, UserAvatar, SelectionCheckbox } from '@/components/ui';
import { AvatarPickerModal } from '@/components/modals/AvatarPickerModal';
import { PageSection, StaggerContainer, StaggerItem } from '@/components/layout/PageContainer';
import { toast } from '@/components/ui/Toast';
import { LimitsButton } from '@/components/user/LimitsButton';
import { showUndoable } from '@/components/ui/undoToast';
import { ArmedButton, ArmedFloat, findMenuButton } from '@/components/ui/ArmedButton';
import {
  ArrowPathIcon,
  PencilIcon,
  TrashIcon,
  UsersIcon,
  PuzzlePieceIcon,
  UserPlusIcon,
  UserMinusIcon,
  ClockIcon,
  CalendarIcon,
  CheckCircleIcon,
  CheckIcon,
  XMarkIcon,
  Bars3Icon,
  PlusIcon,
  ChartBarIcon,
  FilmIcon,
  TvIcon,
} from '@heroicons/react/24/outline';
import {
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  LabelList,
} from 'recharts';
import { DragEndEvent } from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import { DraggableList } from '@/components/ui/DragSortable';
import { CHART_TOOLTIP_STYLE, CHART_TOOLTIP_LABEL_STYLE } from '@/lib/chartTooltip';


// Chart color palette for users - theme-aware colors
const USER_COLORS = [
  'var(--color-chart-1)',  // Primary chart color
  'var(--color-chart-2)',  // Secondary chart color
  '#22d3ee',  // cyan-400
  '#a78bfa',  // violet-400
  '#fb923c',  // orange-400
  '#4ade80',  // green-400
  '#f472b6',  // pink-400
  '#facc15',  // yellow-400
  '#38bdf8',  // sky-400
  '#c084fc',  // purple-400
];

// Types for per-user watch time data
interface AggregatedWatchTimeData {
  date: string;
  [userId: string]: number | string; // userId -> minutes, plus 'date' string
}

interface AggregatedContentData {
  date: string;
  [key: string]: number | string; // 'date' + user movies/series keys
}

// Memoized tooltip style (same as UserDetailsPage)
const TOOLTIP_STYLE = CHART_TOOLTIP_STYLE;
const TOOLTIP_LABEL_STYLE = CHART_TOOLTIP_LABEL_STYLE;

function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return `${days}d ${remainingHours}h`;
}

// Group Watch Time Chart - shows per-user lines
const GroupWatchTimeChart = memo(function GroupWatchTimeChart({
  data,
  users,
}: {
  data: AggregatedWatchTimeData[];
  users: User[];
}) {
  // Get active users (those with data)
  const activeUsers = useMemo(() => {
    if (!data.length) return [];
    const firstEntry = data[0];
    return users.filter(u => firstEntry[u.id] !== undefined && firstEntry[u.id] !== 0);
  }, [data, users]);

  // Calculate max minutes for Y-axis ticks
  const maxMinutes = useMemo(() => {
    if (!data.length) return 60;
    let max = 0;
    data.forEach(day => {
      activeUsers.forEach(user => {
        const minutes = day[user.id] as number;
        if (minutes > max) max = minutes;
      });
    });
    return Math.max(max, 60);
  }, [data, activeUsers]);

  const hourTicks = Math.ceil(maxMinutes / 60);
  const ticks = Array.from({ length: hourTicks + 1 }, (_, i) => i * 60);

  if (activeUsers.length === 0 || data.length === 0) {
    return (
      <Card padding="lg">
        <div className="flex items-center justify-between mb-6">
          <h3 className="text-lg font-semibold text-default font-display">Watch Time</h3>
        </div>
        <div className="h-40 md:h-64 flex items-center justify-center text-muted">
          No watch time data available
        </div>
      </Card>
    );
  }

  return (
    <Card padding="lg" className="flex flex-col h-full">
      <div className="flex items-center justify-between mb-6">
        <h3 className="text-lg font-semibold text-default font-display">Watch Time by User</h3>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted">Per-user activity</span>
        </div>
      </div>

      <div className="h-40 md:h-64">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ bottom: 40 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
            <XAxis dataKey="date" stroke="#64748b" fontSize={12} interval="preserveStartEnd" minTickGap={28} />
            <YAxis
              width={60}
              stroke="#64748b"
              fontSize={12}
              ticks={ticks}
              tickFormatter={(value) => {
                if (value === 0) return '0m';
                const h = Math.floor(value / 60);
                const m = value % 60;
                if (h === 0) return `${m}m`;
                return m === 0 ? `${h}h` : `${h}h${m}m`;
              }}
            />
            <Tooltip
              contentStyle={TOOLTIP_STYLE}
              labelStyle={TOOLTIP_LABEL_STYLE}
              formatter={(value: any, name: any) => {
                const user = users.find(u => u.id === name);
                return [formatMinutes(value), user?.username || user?.name || 'Unknown'];
              }}
            />
            {activeUsers.map((user, index) => (
              <Line
                key={user.id}
                type="monotone"
                dataKey={user.id}
                stroke={USER_COLORS[index % USER_COLORS.length]}
                strokeWidth={2}
                dot={false}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* Legend */}
      <div className="flex items-center justify-center gap-4 mt-auto pt-4 border-t border-default flex-wrap">
        {activeUsers.map((user, index) => (
          <div key={user.id} className="flex items-center gap-2">
            <span
              className="w-3 h-3 rounded-full"
              style={{ backgroundColor: USER_COLORS[index % USER_COLORS.length] }}
            />
            <span className="text-sm text-muted break-words">
              {user.username || user.name || 'Unknown'}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
});

// Custom label for diagonal user names under bars
const UserLabel = (props: any) => {
  const { x, width, y, height, userName } = props;
  // Calculate baseline y position (y + height is the bottom of the bar)
  // We want to position the text well below the date labels
  const baselineY = y + height; 
  
  return (
    <text
      x={x + width / 2}
      y={baselineY + 35}
      fill="#64748b" // text-muted
      textAnchor="start"
      fontSize={10}
      transform={`rotate(45, ${x + width / 2}, ${baselineY + 35})`}
      style={{ pointerEvents: 'none' }}
    >
      {userName}
    </text>
  );
};

// Group Content Breakdown Chart - grouped stacked bars by date per user
const GroupContentBreakdownChart = memo(function GroupContentBreakdownChart({
  data,
  users,
}: {
  data: AggregatedContentData[];
  users: User[];
}) {
  // Get active users and transform data to grouped format
  const { activeUsers, groupedData } = useMemo(() => {
    if (!data.length) return { activeUsers: [], groupedData: [] };

    const activeUsersList = users.filter(u => {
      const hasData = data.some(day =>
        (day[`${u.id}_movies`] as number) > 0 || (day[`${u.id}_series`] as number) > 0
      );
      return hasData;
    });

    // Transform data: each date has stacked bars per user showing movies and series
    const transformedData = data.map(day => {
      const result: any = { date: day.date };
      activeUsersList.forEach(user => {
        const movies = (day[`${user.id}_movies`] as number) || 0;
        const series = (day[`${user.id}_series`] as number) || 0;
        // Store individual counts for stacking
        result[`${user.id}_movies`] = movies;
        result[`${user.id}_series`] = series;
        // Store breakdown for tooltip
        result[`${user.id}_breakdown`] = { movies, series };
      });
      return result;
    });

    return { activeUsers: activeUsersList, groupedData: transformedData };
  }, [data, users]);

  if (activeUsers.length === 0 || groupedData.length === 0) {
    return (
      <Card padding="lg">
        <div className="flex items-center justify-between mb-6">
          <h3 className="text-lg font-semibold text-default font-display">Content Breakdown</h3>
        </div>
        <div className="h-40 md:h-64 flex items-center justify-center text-muted">
          No content data available
        </div>
      </Card>
    );
  }

  return (
    <Card padding="lg" className="flex flex-col h-full">
      <div className="flex items-center justify-between mb-6">
        <h3 className="text-lg font-semibold text-default font-display">Content Breakdown by User</h3>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted">Movies vs Series per user</span>
        </div>
      </div>

      <div className="h-40 md:h-64">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={groupedData} barGap={2} barCategoryGap="20%" margin={{ bottom: 80 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
            <XAxis dataKey="date" stroke="#64748b" fontSize={12} interval="preserveStartEnd" minTickGap={28} />
            <YAxis width={60} stroke="#64748b" fontSize={12} />
            <Tooltip
              contentStyle={TOOLTIP_STYLE}
              labelStyle={TOOLTIP_LABEL_STYLE}
              cursor={{ fill: 'rgba(255,255,255,0.05)' }}
              formatter={(value: any, name: any, props: any) => {
                // Parse the dataKey to find the user and type
                const dataKey = props.dataKey as string;
                if (!dataKey) return [value, name];
                
                const parts = dataKey.split('_');
                const userId = parts[0];
                const type = parts[1]; // 'movies' or 'series'
                
                const user = users.find(u => u.id === userId);
                const userName = user?.username || user?.name || 'Unknown';
                
                return [`${value} ${type}`, userName];
              }}
            />
            {activeUsers.map((user) => (
              <React.Fragment key={user.id}>
                {/* Movies (Bottom) */}
                <Bar
                  dataKey={`${user.id}_movies`}
                  stackId={user.id}
                  fill="var(--color-primary)"
                  radius={[0, 0, 0, 0]}
                >
                  {/* Show user label under the stack */}
                  <LabelList 
                    dataKey={`${user.id}_movies`} 
                    content={(props: any) => <UserLabel {...props} userName={user.username || user.name || 'User'} />} 
                  />
                </Bar>
                {/* Series (Top) */}
                <Bar
                  dataKey={`${user.id}_series`}
                  stackId={user.id}
                  fill="var(--color-secondary)"
                  radius={[4, 4, 0, 0]}
                />
              </React.Fragment>
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>

      {/* Legend */}
      <div className="flex items-center justify-center gap-6 mt-auto pt-4 border-t border-default flex-wrap">
        <div className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full" style={{ backgroundColor: 'var(--color-primary)' }} />
          <span className="text-sm text-muted">Movies</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full" style={{ backgroundColor: 'var(--color-secondary)' }} />
          <span className="text-sm text-muted">Series</span>
        </div>
      </div>
    </Card>
  );
});

// Sortable Addon Item Component with clean draggable card design
// Makes its children reachable by the TV remote (OK = onEnter); a no-op wrapper elsewhere.
function TVAvatarWrap({ isTV, onEnter, children }: { isTV: boolean; onEnter: () => void; children: React.ReactNode }) {
  return isTV ? <TVFocusable onEnterPress={onEnter}>{children}</TVFocusable> : <>{children}</>;
}

// TV: the remote starts on Sync Group, not on the Active switch before it.
const GROUP_SYNC_KEY = 'group-sync';
function GroupTVPage({ children }: { children: React.ReactNode }) {
  return <TVPageProvider initialFocusKey={GROUP_SYNC_KEY}>{children}</TVPageProvider>;
}

export default function GroupDetailPage() {
  const { layoutMode } = useLayoutMode();
  const { design } = usePageDesign();
  const isTV = useIsTV();
  const v2 = design === 'v2' && !isTV;
  const column = useColumnPages(v2);
  const Wrapper = isTV ? GroupTVPage : Fragment;
  const tv = (node: React.ReactNode, onEnter: () => void, focusKey?: string) =>
    isTV ? <TVFocusable onEnterPress={onEnter} focusKey={focusKey}>{node}</TVFocusable> : node;
  const params = useParams();
  const router = useRouter();
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  // v2: the red "Delete?" / "Remove?" that comes up at the ⋯ after its menu item is pressed.
  const [armed, setArmed] = useState<{ kind: 'group' | 'member'; id: string; name: string; anchor: HTMLElement } | null>(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isAddMemberModalOpen, setIsAddMemberModalOpen] = useState(false);
  const [isAddAddonModalOpen, setIsAddAddonModalOpen] = useState(false);
  const [showColorPicker, setShowColorPicker] = useState(false);
  const [showAvatarPicker, setShowAvatarPicker] = useState(false);
  const colorPickerRef = useRef<HTMLDivElement>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // New state for clear all modals
  const [isClearMembersModalOpen, setIsClearMembersModalOpen] = useState(false);
  const [isClearAddonsModalOpen, setIsClearAddonsModalOpen] = useState(false);
  const [isClearing, setIsClearing] = useState(false);

  // Track syncing users
  const [syncingUsers, setSyncingUsers] = useState<Set<string>>(new Set());
  
  // Track group sync state for badge refresh
  const [groupSyncing, setGroupSyncing] = useState(false);
  
  // Track user syncing state for user badge refresh (when group members change)
  const [usersSyncing, setUsersSyncing] = useState(false);

  // Data state
  const [group, setGroup] = useState<(Group & { color?: string; colorIndex?: number }) | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [groupUsers, setGroupUsers] = useState<User[]>([]);
  const [addons, setAddons] = useState<Addon[]>([]);
  const [allAddons, setAllAddons] = useState<Addon[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // Instant navigation: the group and its members as last seen, shown at
  // once while fetchData below refreshes everything - see useLastKnown's
  // comment. Membership is derived here the same way fetchData derives it.
  useLastKnown<Group>(`/groups/${params.id}`, (cached) => setGroup(cached as Group & { color?: string; colorIndex?: number }));
  useLastKnown<User[]>('/users', (cached) => {
    setUsers(cached);
    const cachedGroup = api.peekGet<Group>(`/groups/${params.id}`);
    if (!cachedGroup) return;
    let ids: string[] = [];
    try {
      const raw = (cachedGroup as { userIds?: string | string[] }).userIds;
      ids = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
    } catch { ids = []; }
    setGroupUsers(cached.filter((u) => ids.includes(u.id)));
    setIsLoading(false);
  });
  const [error, setError] = useState<Error | null>(null);

  // Watch time data state
  const [watchTimeData, setWatchTimeData] = useState<AggregatedWatchTimeData[]>([]);
  const [contentBreakdownData, setContentBreakdownData] = useState<AggregatedContentData[]>([]);
  const [isLoadingCharts, setIsLoadingCharts] = useState(false);

  // DnD sensors (now handled by DraggableList)

  // Fetch watch time data for all group users
  const fetchWatchTimeData = useCallback(async (userIds: string[]) => {
    if (userIds.length === 0) {
      setWatchTimeData([]);
      setContentBreakdownData([]);
      return;
    }

    setIsLoadingCharts(true);
    try {
      // Fetch watch time for each user
      const userWatchTimePromises = userIds.map(async (userId) => {
        try {
          const data = await api.getUserWatchTime(userId, 'month');
          return { userId, data };
        } catch {
          return { userId, data: null };
        }
      });

      const userWatchTimeResults = await Promise.all(userWatchTimePromises);

      // Collect all unique dates
      const allDates = new Set<string>();
      userWatchTimeResults.forEach(({ data }) => {
        if (data?.byDate) {
          data.byDate.forEach((period: any) => {
            allDates.add(period.date);
          });
        }
      });

      // Sort dates
      const sortedDates = Array.from(allDates).sort();

      // Aggregate data per date per user
      const aggregatedWatchTime: AggregatedWatchTimeData[] = sortedDates.map(date => {
        const dayData: AggregatedWatchTimeData = { date };
        userWatchTimeResults.forEach(({ userId, data }) => {
          const userData = data?.byDate?.find((p: any) => p.date === date);
          dayData[userId] = userData ? Math.round((userData.watchTimeSeconds || 0) / 60) : 0;
        });
        return dayData;
      });

      // Aggregate content breakdown per date per user
      const aggregatedContent: AggregatedContentData[] = sortedDates.map(date => {
        const dayData: AggregatedContentData = { date };
        userWatchTimeResults.forEach(({ userId, data }) => {
          const userData = data?.byDate?.find((p: any) => p.date === date);
          dayData[`${userId}_movies`] = userData?.movies || 0;
          dayData[`${userId}_series`] = userData?.shows || 0;
        });
        return dayData;
      });

      setWatchTimeData(aggregatedWatchTime);
      setContentBreakdownData(aggregatedContent);
    } catch (err) {
      console.error('Failed to fetch watch time data:', err);
      setWatchTimeData([]);
      setContentBreakdownData([]);
    } finally {
      setIsLoadingCharts(false);
    }
  }, []);

  // Fetch group data
  useEffect(() => {
    const fetchData = async () => {
      setIsLoading(true);
      setError(null);
      try {
        // The group is applied the moment it arrives: if one of the other
        // three requests fails, the page still replaces the saved copy it
        // opened on (useLastKnown) instead of leaving a stale one up.
        const [groupData, usersData, groupAddonsData, allAddonsData] = await Promise.all([
          api.getGroup(params.id as string).then((g) => {
            setGroup(g as Group & { color?: string; colorIndex?: number });
            return g;
          }),
          api.getUsers(),
          api.getGroupAddons(params.id as string),
          api.getAddons(),
        ]);
        setUsers(usersData);
        // Filter out any addons without valid IDs
        const validGroupAddons = (groupAddonsData || []).filter((a: Addon) => {
          if (!a.id) {
            console.warn('Addon without ID found during initial fetch:', a);
            return false;
          }
          return true;
        });
        console.log('🟡 Frontend: Loaded group addons:', {
          total: groupAddonsData?.length || 0,
          valid: validGroupAddons.length,
          addonIds: validGroupAddons.map(a => ({ id: a.id, name: a.name, idType: typeof a.id }))
        });
        setAddons(validGroupAddons);
        setAllAddons(allAddonsData);

        // Filter users that belong to this group
        // userIds can be a JSON string or an array
        let groupUserIds: string[] = [];
        if (groupData?.userIds) {
          try {
            if (typeof groupData.userIds === 'string') {
              groupUserIds = JSON.parse(groupData.userIds);
            } else if (Array.isArray(groupData.userIds)) {
              groupUserIds = groupData.userIds;
            }
          } catch (e) {
            console.error('Error parsing group userIds:', e);
            groupUserIds = [];
          }
        }
        const filtered = usersData.filter(u => groupUserIds.includes(u.id));
        setGroupUsers(filtered);

        // Fetch watch time data for group users
        await fetchWatchTimeData(groupUserIds);
      } catch (err) {
        setError(err as Error);
      } finally {
        setIsLoading(false);
      }
    };

    if (params.id) {
      fetchData();
    }
  }, [params.id, fetchWatchTimeData]);

  useEffect(() => {
    if (group) {
      document.title = `SlickSync - ${group.name || 'Group Detail'}`;
    }
  }, [group]);

  const refetchData = useCallback(async () => {
    try {
      const [groupData, usersData, groupAddonsData, allAddonsData] = await Promise.all([
        api.getGroup(params.id as string),
        api.getUsers(),
        api.getGroupAddons(params.id as string),
        api.getAddons(),
      ]);
      setGroup(groupData as Group & { color?: string });
      setUsers(usersData);
      // Filter out any addons without valid IDs and ensure all have IDs
      const validGroupAddons = (groupAddonsData || []).filter((a: Addon) => {
        if (!a.id) {
          console.warn('Addon without ID found:', a);
          return false;
        }
        return true;
      });
      setAddons(validGroupAddons);
      setAllAddons(allAddonsData);

      // userIds can be a JSON string or an array
      let groupUserIds: string[] = [];
      if (groupData?.userIds) {
        try {
          if (typeof groupData.userIds === 'string') {
            groupUserIds = JSON.parse(groupData.userIds);
          } else if (Array.isArray(groupData.userIds)) {
            groupUserIds = groupData.userIds;
          }
        } catch (e) {
          console.error('Error parsing group userIds:', e);
          groupUserIds = [];
        }
      }
      const filtered = usersData.filter(u => groupUserIds.includes(u.id));
      setGroupUsers(filtered);

      // Refresh watch time data
      await fetchWatchTimeData(groupUserIds);
      
      // Debug: log addon IDs to help troubleshoot
      if (groupAddonsData && groupAddonsData.length > 0) {
        console.log('🟡 Frontend: Refetched group addons:', {
          total: groupAddonsData.length,
          addonIds: groupAddonsData.map(a => ({ id: a.id, name: a.name, idType: typeof a.id }))
        });
      }
    } catch (err) {
      console.error('Failed to refresh data:', err);
    }
  }, [params.id, fetchWatchTimeData]);

  const handleSync = useCallback(async () => {
    // Warning if no addons
    if (addons.length === 0) {
      toast.error('Cannot sync group: No addons assigned. Add addons before syncing.');
      return;
    }

    setIsSyncing(true);
    try {
      await api.syncGroup(params.id as string);
      toast.success('Group synced successfully');
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to sync group');
    } finally {
      setIsSyncing(false);
    }
  }, [params.id, refetchData, addons.length]);

  const groupName = group?.name || 'Group';
  const handleDelete = useCallback(async () => {
    setIsDeleting(true);
    try {
      const id = params.id as string;
      const name = groupName;
      const res = await api.deleteGroup(id) as { trashId?: string | null } | undefined;
      // Undo brings the group back (with its people and addons) and returns to it.
      showUndoable(`${name} deleted`, res?.trashId, `${name} is back`, () => router.push(`/groups/${id}`));
      router.push('/groups');
    } catch (err: any) {
      toast.error(err.message || 'Failed to delete group');
    } finally {
      setIsDeleting(false);
      setIsDeleteModalOpen(false);
    }
  }, [params.id, router, groupName]);

  const handleRemoveUser = useCallback(async (userId: string, userName: string) => {
    setUsersSyncing(true);
    try {
      const res = await api.removeUserFromGroup(params.id as string, userId) as { trashId?: string | null } | undefined;
      showUndoable(`${userName} removed from ${groupName}`, res?.trashId, `${userName} is back`, () => { void refetchData(); });
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || `Failed to remove ${userName}`);
    } finally {
      setUsersSyncing(false);
    }
  }, [params.id, refetchData, groupName]);

  // Sync individual user
  const handleSyncUser = useCallback(async (userId: string, userName: string) => {
    setSyncingUsers(prev => new Set(prev).add(userId));
    setGroupSyncing(true);
    try {
      await api.syncUser(userId);
      toast.success(`${userName} synced successfully`);
    } catch (err: any) {
      toast.error(err.message || `Failed to sync ${userName}`);
    } finally {
      setSyncingUsers(prev => {
        const next = new Set(prev);
        next.delete(userId);
        return next;
      });
      setGroupSyncing(false);
    }
  }, []);

  // Clear all members
  const handleClearAllMembers = useCallback(async () => {
    setIsClearing(true);
    setUsersSyncing(true);
    try {
      // Remove all users from group
      for (const user of groupUsers) {
        await api.removeUserFromGroup(params.id as string, user.id);
      }
      toast.success(`Removed ${groupUsers.length} members from group`);
      await refetchData();
      setIsClearMembersModalOpen(false);
    } catch (err: any) {
      toast.error(err.message || 'Failed to clear members');
    } finally {
      setIsClearing(false);
      setUsersSyncing(false);
    }
  }, [params.id, groupUsers, refetchData]);

  // Clear all addons
  const handleClearAllAddons = useCallback(async () => {
    setIsClearing(true);
    setGroupSyncing(true);
    setUsersSyncing(true);
    try {
      // Remove all addons from group
      for (const addon of addons) {
        await api.removeAddonFromGroup(params.id as string, addon.id);
      }
      toast.success(`Removed ${addons.length} addon${addons.length !== 1 ? 's' : ''} from group`);
      await refetchData();
      setIsClearAddonsModalOpen(false);
    } catch (err: any) {
      toast.error(err.message || 'Failed to clear addons');
    } finally {
      setIsClearing(false);
      setGroupSyncing(false);
      setUsersSyncing(false);
    }
  }, [params.id, addons, refetchData]);

  // Handle adding addon to group
  const handleAddAddon = useCallback(async (addonIds: string[], addonNames: string[]) => {
    setGroupSyncing(true);
    setUsersSyncing(true);
    try {
      for (const addonId of addonIds) {
        await api.addAddonToGroup(params.id as string, addonId);
      }
      toast.success(`${addonNames.length} addon${addonNames.length > 1 ? 's' : ''} added to group`);
      await refetchData();
      setIsAddAddonModalOpen(false);
    } catch (err: any) {
      toast.error(err.message || 'Failed to add addons');
    } finally {
      setGroupSyncing(false);
      setUsersSyncing(false);
    }
  }, [params.id, refetchData]);

  // Handle removing addon from group
  const handleRemoveAddon = useCallback(async (addonId: string) => {
    const addon = addons.find(a => a.id === addonId);
    setGroupSyncing(true);
    setUsersSyncing(true);
    try {
      await api.removeAddonFromGroup(params.id as string, addonId);
      toast.success(`${addon?.name || 'Addon'} removed from group`);
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to remove addon');
    } finally {
      setGroupSyncing(false);
      setUsersSyncing(false);
    }
  }, [params.id, addons, refetchData]);

  // Handle avatar change (color, URL, or uploaded image)
  const handleAvatarSave = useCallback(async (data: { avatarUrl?: string | null; colorIndex?: number }) => {
    setGroup(prev => prev ? { ...prev, ...data } : null);
    await api.updateGroup(params.id as string, data);
    await refetchData();
  }, [params.id, refetchData]);

  // Handle color change
  const handleColorChange = useCallback(async (colorIndex: number) => {
    // Optimistic update
    setGroup(prev => prev ? { ...prev, colorIndex } : null);
    
    try {
      await api.updateGroup(params.id as string, { colorIndex });
      toast.success('Group color updated');
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to update group color');
      await refetchData();
    }
  }, [params.id, refetchData]);

  // Handle name update
  const handleNameUpdate = useCallback(async (newName: string) => {
    try {
      await api.updateGroup(params.id as string, { name: newName });
      toast.success('Group name updated');
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to update group name');
    }
  }, [params.id, refetchData]);

  // Handle description update
  const handleDescriptionUpdate = useCallback(async (newDescription: string) => {
    try {
      await api.updateGroup(params.id as string, { description: newDescription || undefined });
      toast.success('Group description updated');
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to update group description');
    }
  }, [params.id, refetchData]);

  // The pencil on the v2 title: name and/or description in one save.
  const handleRename = useCallback(async (patch: { name?: string; description?: string }) => {
    try {
      await api.updateGroup(params.id as string, patch);
      toast.success('Group updated');
      await refetchData();
      return true;
    } catch (err) {
      toast.error((err instanceof Error && err.message) || 'Failed to update group');
      return false;
    }
  }, [params.id, refetchData]);

  // Handle toggle active status
  const handleToggleActive = useCallback(async () => {
    try {
      const currentGroup = await api.getGroup(params.id as string);
      // Same reading the switch uses, so a missing value means "active" in
      // both places instead of active on screen and inactive in the maths.
      const newStatus = !((currentGroup as any).isActive !== false);
      await api.toggleGroupStatus(params.id as string, newStatus);
      toast.success(`Group ${newStatus ? 'activated' : 'deactivated'}`);
      await refetchData();
    } catch (err: any) {
      toast.error(err.message || 'Failed to toggle group status');
    }
  }, [params.id, refetchData]);

  // Handle addon drag end for reordering
  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const activeId = String(active.id);
    const overId = String(over.id);

    const oldIndex = addons.findIndex(a => String(a.id) === activeId);
    const newIndex = addons.findIndex(a => String(a.id) === overId);

    if (oldIndex === -1 || newIndex === -1) {
      console.warn('Could not find addon indices:', { 
        activeId, 
        overId, 
        addons: addons.map(a => ({ id: a.id, name: a.name }))
      });
      return;
    }

    // Optimistic update
    const newAddons = arrayMove(addons, oldIndex, newIndex);
    setAddons(newAddons);
    setGroupSyncing(true);
    setUsersSyncing(true);

    try {
      const stringIds = newAddons
        .map(a => String(a.id).trim())
        .filter(id => id && id !== 'undefined' && id !== 'null');
      
      if (stringIds.length === 0) {
        throw new Error('No valid addon IDs to reorder');
      }
      
      console.log('🟢 Reordering addons:', stringIds);
      await api.reorderGroupAddons(params.id as string, stringIds);
      toast.success('Addon order updated');
      // Refetch to ensure we have the latest data
      await refetchData();
    } catch (err: any) {
      // Revert on error
      setAddons(addons);
      console.error('❌ Failed to reorder addons:', err);
      if (err?.response?.data) {
        console.error('📦 Error response details:', err.response.data);
      }
      const errorMessage = err?.response?.data?.message || err?.message || 'Failed to update addon order';
      toast.error(errorMessage);
    } finally {
      setGroupSyncing(false);
      setUsersSyncing(false);
    }
  }, [params.id, addons, refetchData]);

  // Get color index from color hex (for color picker)
  const getColorIndex = (color?: string) => {
    // Standard group color list for matching hex back to index if needed
    const standardColors = [
      '#7c3aed', '#06b6d4', '#10b981', '#f59e0b', '#f43f5e', '#8b5cf6', '#ec4899', '#14b8a6',
    ];
    if (group?.colorIndex !== undefined) return group.colorIndex;
    if (!color) return 0;
    const index = standardColors.findIndex(c => c.toLowerCase() === color.toLowerCase());
    return index >= 0 ? index : 0;
  };

  // Get addons not yet in this group
  const availableAddons = allAddons.filter(
    addon => !addons.some(groupAddon => groupAddon.id === addon.id)
  );

  // v2's numbers strip: the last seven days of the same data the charts use.
  const v2Watch = useMemo(() => {
    const cutoff = new Date(Date.now() - 6 * 86400000);
    const cutKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    const perUser = new Map<string, number>();
    let total = 0;
    for (const day of watchTimeData) {
      if (day.date < cutKey) continue;
      for (const u of groupUsers) {
        const m = Number(day[u.id]) || 0;
        total += m;
        perUser.set(u.id, (perUser.get(u.id) || 0) + m);
      }
    }
    let top: { name: string; minutes: number } | null = null;
    for (const u of groupUsers) {
      const m = perUser.get(u.id) || 0;
      if (m > 0 && (!top || m > top.minutes)) top = { name: u.username || u.name || 'Unknown', minutes: m };
    }
    let movies = 0;
    let shows = 0;
    for (const day of contentBreakdownData) {
      if (day.date < cutKey) continue;
      for (const u of groupUsers) {
        movies += Number(day[`${u.id}_movies`]) || 0;
        shows += Number(day[`${u.id}_series`]) || 0;
      }
    }
    return {
      weekMinutes: total,
      top,
      moviePercent: movies + shows > 0 ? Math.round((movies / (movies + shows)) * 100) : null,
    };
  }, [watchTimeData, contentBreakdownData, groupUsers]);

  const chartsGrid = (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      {isLoadingCharts ? (
        <div className="col-span-2 text-center py-16">
          <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
            <div className="w-8 h-8 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" />
          </div>
          <p className="text-muted">Loading chart data...</p>
        </div>
      ) : watchTimeData.length > 0 && groupUsers.length > 0 ? (
        <>
          <GroupWatchTimeChart data={watchTimeData} users={groupUsers} />
          <GroupContentBreakdownChart data={contentBreakdownData} users={groupUsers} />
        </>
      ) : (
        <div className="col-span-2 text-center py-16">
          <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
            <ChartBarIcon className="w-8 h-8 text-muted" />
          </div>
          <h3 className="text-lg font-medium mb-2 text-default">No Activity Data</h3>
          <p className="text-muted">Watch time data will appear once users start streaming content.</p>
        </div>
      )}
    </div>
  );

  const detailActions = (
    <div className="flex items-center gap-3 flex-wrap justify-end">
      {tv(
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted">Active</span>
          <ToggleSwitch
            checked={(group as any)?.isActive !== false}
            onChange={handleToggleActive}
            size="sm"
          />
        </div>,
        handleToggleActive,
      )}
      {/* Daily limit, bedtime and age limit for everyone in the group, in one popup. */}
      {group?.id && <LimitsButton id={group.id} name={group.name || 'this group'} forGroup size="md" />}
      {tv(
        <Button
          variant="glass"
          leftIcon={<ArrowPathIcon className={`w-5 h-5 ${isSyncing ? 'animate-spin' : ''}`} />}
          onClick={handleSync}
          isLoading={isSyncing}
        >
          Sync Group
        </Button>,
        handleSync,
        GROUP_SYNC_KEY,
      )}
      {tv(
        <Button
          variant="glass"
          leftIcon={<PencilIcon className="w-5 h-5" />}
          onClick={() => setIsEditModalOpen(true)}
        >
          Edit
        </Button>,
        () => setIsEditModalOpen(true),
      )}
      {tv(
        <ArmedButton
          variant="danger"
          leftIcon={<TrashIcon className="w-5 h-5" />}
          armedLabel="Delete?"
          onConfirm={handleDelete}
        >
          Delete
        </ArmedButton>,
        () => setIsDeleteModalOpen(true),
      )}
    </div>
  );

  return (
    <Wrapper>
      {layoutMode !== 'nebula' && (
        <Header
          title={
            <Breadcrumbs
              items={[
                { label: 'Groups', href: '/groups' },
                { label: isLoading ? 'Loading...' : (group?.name || 'Group') },
              ]}
              className="text-xl font-semibold"
            />
          }
          subtitle={v2 ? '' : (isLoading ? '' : (group?.description || ''))}
          actions={v2 ? undefined : detailActions}
        />
      )}

      <div className={layoutMode === 'nebula' ? 'px-4 md:px-6 pb-8 pt-6' : 'p-8'}>
      <div {...pageColumn(layoutMode, column)}>
      {layoutMode === 'nebula' && (
        <NebulaPageHeading
          title={v2 ? 'Groups' : (isLoading ? 'Loading...' : (group?.name || 'Group'))}
          subtitle={v2 ? undefined : (isLoading ? 'Groups' : (group?.description || 'Groups'))}
          actions={v2 ? undefined : detailActions}
        />
      )}
      {v2 && (
        <>
          <GroupV2
            group={group}
            isLoading={isLoading}
            people={groupUsers}
            addons={addons}
            watch={v2Watch}
            charts={chartsGrid}
            isSyncing={isSyncing}
            syncingUsers={syncingUsers}
            usersSyncing={usersSyncing}
            onSync={handleSync}
            onEdit={() => setIsEditModalOpen(true)}
            onRename={handleRename}
            onChangePicture={() => setShowAvatarPicker(true)}
            onToggleActive={handleToggleActive}
            onClearMembers={() => setIsClearMembersModalOpen(true)}
            onClearAddons={() => setIsClearAddonsModalOpen(true)}
            onDelete={() => {
              const anchor = findMenuButton('More');
              if (anchor) setArmed({ kind: 'group', id: params.id as string, name: groupName, anchor });
              else void handleDelete();
            }}
            onAddPerson={() => setIsAddMemberModalOpen(true)}
            onAddAddon={() => setIsAddAddonModalOpen(true)}
            onSyncUser={handleSyncUser}
            onRemoveUser={(id, name) => {
              const anchor = findMenuButton(`${name} options`);
              if (anchor) setArmed({ kind: 'member', id, name, anchor });
              else void handleRemoveUser(id, name);
            }}
            onRemoveAddon={handleRemoveAddon}
            onReorder={handleDragEnd}
          />
          <AvatarPickerModal
            isOpen={showAvatarPicker}
            onClose={() => setShowAvatarPicker(false)}
            name={group?.name || 'Group'}
            currentAvatarUrl={group?.avatarUrl}
            currentColorIndex={group?.colorIndex ?? 0}
            onSave={handleAvatarSave}
          />
        </>
      )}
      {!v2 && (<>
        {/* Group Hero Section */}
        <PageSection className="mb-8">
          <Card padding="lg">
            <div className="relative">
              {/* On a phone the member avatars drop under the title, or they squeeze the description to a syllable a line. */}
              <div className="flex items-start gap-4 max-md:flex-wrap">
                {/* Group Icon with Color Picker */}
                <motion.div
                  ref={colorPickerRef}
                  initial={{ scale: 0.8, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: 'spring', stiffness: 200 }}
                  className="relative shrink-0"
                >
                  <TVAvatarWrap isTV={isTV} onEnter={() => setShowAvatarPicker(true)}>
                  <div
                    onClick={() => setShowAvatarPicker(true)}
                    className="cursor-pointer hover:scale-105 transition-transform"
                  >
                    <Avatar 
                      name={group?.name || 'G'} 
                      size="2xl" 
                      src={group?.avatarUrl || undefined}
                      colorIndex={group?.colorIndex ?? 0}
                      className="shadow-lg ring-4 ring-[var(--color-bg)]"
                    />
                  </div>
                  </TVAvatarWrap>
                  <AvatarPickerModal
                    isOpen={showAvatarPicker}
                    onClose={() => setShowAvatarPicker(false)}
                    name={group?.name || 'Group'}
                    currentAvatarUrl={group?.avatarUrl}
                    currentColorIndex={group?.colorIndex ?? 0}
                    onSave={handleAvatarSave}
                  />
                </motion.div>

                {/* Info */}
                <div className="flex-1 min-w-0">
                  {/* Name with sync badge */}
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <InlineEdit
                      value={group?.name || 'Group'}
                      onSave={handleNameUpdate}
                      placeholder="Enter group name..."
                      maxLength={50}
                      className="text-2xl font-bold inline-flex"
                    />
                    <SyncBadge 
                      key={`group-sync-${group?.id}-${groupSyncing}`}
                      groupId={group?.id || ''} 
                      isSyncing={groupSyncing}
                      onSync={async (id) => {
                        setGroupSyncing(true);
                        setUsersSyncing(true);
                        try {
                          await api.syncGroup(id);
                          toast.success(`Synced ${group?.name} successfully`);
                        } catch (err: any) {
                          toast.error(err.message || `Failed to sync ${group?.name}`);
                        }
                        setTimeout(() => {
                          setGroupSyncing(false);
                          setUsersSyncing(false);
                        }, 300);
                      }}
                      size="sm"
                    />
                  </div>
                  <div className="mb-4">
                    <InlineEdit
                      value={group?.description || undefined}
                      onSave={handleDescriptionUpdate}
                      placeholder="Enter description..."
                      maxLength={200}
                      className="text-muted"
                    />
                  </div>

                  {/* Quick stats row */}
                  <div className="flex flex-wrap items-center gap-6">
                    <div className="flex items-center gap-2">
                      <UsersIcon className="w-5 h-5 text-secondary" />
                      <span className="text-default font-medium">{groupUsers.length}</span>
                      <span className="text-muted">member{groupUsers.length !== 1 ? 's' : ''}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <PuzzlePieceIcon className="w-5 h-5 text-secondary" />
                      <span className="text-default font-medium">{addons.length}</span>
                      <span className="text-muted">addon{addons.length !== 1 ? 's' : ''}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <ClockIcon className="w-5 h-5 text-secondary" />
                      {/* Was hardcoded to "Last sync: Unknown" - a string
                          literal with no data behind it, shown for every group
                          forever. Now the newest sync among the group's
                          members, or Never if none of them has synced. */}
                      <span className="text-muted">Last sync: {formatLastSync(group?.lastSyncedAt)}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <CalendarIcon className="w-5 h-5 text-secondary" />
                      <span className="text-muted">
                        Created: {group?.createdAt ? new Date(group.createdAt).toLocaleDateString() : 'Unknown'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Avatar stack - show on mobile too */}
                <div className="flex items-start shrink-0 mt-4 md:mt-0 max-md:basis-full">
                  <AvatarGroup
                    users={groupUsers.map(u => ({ name: u.name || u.username || 'Unknown', email: u.email, id: u.id, src: u.avatarUrl ?? undefined, useGravatar: u.useGravatar }))}
                    max={5}
                    size="md"
                  />
                </div>
              </div>
            </div>
          </Card>
        </PageSection>

        {/* Members Section */}
        <PageSection delay={0.1} className="mb-8">
          <Card padding="lg">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-blue-500/20">
                  <UsersIcon className="w-5 h-5 text-blue-400" />
                </div>
                <div>
                  <h3 className="text-lg font-semibold text-default">Members</h3>
                  <p className="text-sm text-muted">{groupUsers.length} user{groupUsers.length !== 1 ? 's' : ''} in this group</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {groupUsers.length > 0 && tv(
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setIsClearMembersModalOpen(true)}
                    className="text-error hover:bg-error-muted"
                  >
                    <TrashIcon className="w-4 h-4 mr-1" />
                    Clear All
                  </Button>,
                  () => setIsClearMembersModalOpen(true),
                )}
                {tv(
                  <Button
                    variant="primary"
                    size="sm"
                    leftIcon={<UserPlusIcon className="w-4 h-4" />}
                    onClick={() => setIsAddMemberModalOpen(true)}
                  >
                    Add Member
                  </Button>,
                  () => setIsAddMemberModalOpen(true),
                )}
              </div>
            </div>

            <StaggerContainer className="space-y-3">
              {isLoading ? (
                <div className="text-center py-8 text-sm text-muted">Loading...</div>
              ) : groupUsers.length > 0 ? (
                groupUsers.map((user) => {
                  const displayName = user.name || user.username || 'Unknown';
                  const isUserSyncing = syncingUsers.has(user.id) || usersSyncing;
                  return (
                    <StaggerItem key={user.id}>
                      <motion.div
                        whileHover={{ x: 4 }}
                        className="flex items-center gap-4 p-4 rounded-xl bg-surface-hover hover:bg-surface transition-colors group overflow-hidden"
                      >
                        <UserAvatar userId={user.id} name={displayName} email={user.email} src={user.avatarUrl ?? undefined} useGravatar={user.useGravatar} colorIndex={user.colorIndex} size="md" />

                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <TVLink
                              href={`/users/${user.id}`}
                              className="font-medium text-default hover:text-primary transition-colors break-words"
                            >
                              {displayName}
                            </TVLink>
                            <SyncBadge 
                              key={`user-sync-${user.id}-${isUserSyncing}`}
                              userId={user.id} 
                              isSyncing={isUserSyncing} 
                              onSync={() => handleSyncUser(user.id, displayName)}
                              size="sm" 
                            />
                          </div>
                          <p className="text-sm text-muted break-words">{displayEmail(user.email)}</p>
                        </div>

                        <div className="flex items-center gap-2 hover-reveal transition-opacity">
                          {tv(
                            <Button
                              variant="ghost"
                              size="sm"
                              leftIcon={<ArrowPathIcon className={`w-4 h-4 ${isUserSyncing ? 'animate-spin' : ''}`} />}
                              onClick={() => handleSyncUser(user.id, displayName)}
                              disabled={isUserSyncing}
                            >
                              Sync
                            </Button>,
                            () => { if (!isUserSyncing) handleSyncUser(user.id, displayName); },
                          )}
                          {tv(
                            <ArmedButton
                              variant="ghost"
                              size="sm"
                              leftIcon={<UserMinusIcon className="w-4 h-4" />}
                              armedLabel="Remove?"
                              onConfirm={() => handleRemoveUser(user.id, displayName)}
                              className="text-error hover:bg-error-muted"
                            >
                              Remove
                            </ArmedButton>,
                            () => handleRemoveUser(user.id, displayName),
                          )}
                        </div>
                      </motion.div>
                    </StaggerItem>
                  );
                })
              ) : (
                <div className="text-center py-8 text-sm text-muted">No members in this group</div>
              )}
            </StaggerContainer>
          </Card>
        </PageSection>

        {/* Addons Section */}
        <PageSection delay={0.2}>
          <Card padding="lg">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-purple-500/20">
                  <PuzzlePieceIcon className="w-5 h-5 text-purple-400" />
                </div>
                <div>
                  <h3 className="text-lg font-semibold text-default">Assigned Addons</h3>
                  <p className="text-sm text-muted">
                    {addons.length} addon{addons.length !== 1 ? 's' : ''} shared with this group
                    {addons.length > 0 && (
                      <span className="ml-2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-primary-muted/15 text-primary text-xs font-medium border border-primary/25">
                        <Bars3Icon className="w-3.5 h-3.5" />
                        Drag cards to reorder
                      </span>
                    )}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {addons.length > 0 && tv(
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setIsClearAddonsModalOpen(true)}
                    className="text-error hover:bg-error-muted"
                  >
                    <TrashIcon className="w-4 h-4 mr-1" />
                    Clear All
                  </Button>,
                  () => setIsClearAddonsModalOpen(true),
                )}
                {tv(
                  <Button
                    variant="primary"
                    size="sm"
                    leftIcon={<PlusIcon className="w-4 h-4" />}
                    onClick={() => setIsAddAddonModalOpen(true)}
                  >
                    Add Addon
                  </Button>,
                  () => setIsAddAddonModalOpen(true),
                )}
              </div>
            </div>

{isLoading ? (
              <div className="text-center py-8 text-sm text-muted">Loading...</div>
            ) : addons.length > 0 ? (
              (() => {
                const addonIds = addons.filter(addon => addon.id).map(addon => String(addon.id));
                return (
                  <DraggableList
                    items={addonIds}
                    onDragEnd={handleDragEnd}
                    renderItem={({ id, dragHandleProps, itemProps, isDragging }) => {
                      const addon = addons.find(a => String(a.id) === id);
                      if (!addon) return null;
                      const anyAddon = addon as any;
                      const logo = anyAddon.customLogo || anyAddon.manifest?.logo || addon.logo || anyAddon.iconUrl;
                      return (
                        <motion.div
                          ref={itemProps.ref}
                          style={itemProps.style}
                          className={`flex items-center gap-4 p-4 rounded-xl bg-surface-hover hover:bg-surface border transition-all group overflow-hidden ${
                            isDragging
                              ? 'border-primary shadow-lg shadow-primary/25 scale-[1.01]'
                              : 'border-default hover:border-primary hover:shadow-md'
                          }`}
                        >
                          <div
                            {...dragHandleProps}
                            className="cursor-grab active:cursor-grabbing p-1 rounded hover:bg-surface-hover shrink-0"
                          >
                            <Bars3Icon className="w-5 h-5 text-subtle" />
                          </div>
                          <TVLink
                            href={`/addons/${addon.id}`}
                            className="flex items-center gap-4 flex-1 min-w-0 cursor-pointer"
                            focusWrapperClassName="flex-1 min-w-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="shrink-0 w-10 h-10 rounded-lg flex items-center justify-center bg-surface-hover">
                              {logo ? (
                                <img src={logo} alt={addon.name} className="w-8 h-8 object-contain" />
                              ) : (
                                <PuzzlePieceIcon className="w-6 h-6 text-primary" />
                              )}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1">
                                <h4 className="font-semibold text-default break-words text-base flex-1 min-w-[10rem]">
                                  {addon.name || 'Unnamed Addon'}
                                </h4>
                                {addon.version && (
                                  <VersionBadge version={addon.version} size="sm" />
                                )}
                              </div>
                              {addon.description && (
                                <p className="text-sm text-muted truncate mb-2">{addon.description}</p>
                              )}
                              {(addon.resources || []).length > 0 && (
                                <div className="flex flex-wrap gap-1.5 mt-1">
                                  {(addon.resources || []).slice(0, 4).map((res: string) => (
                                    <ResourceBadge key={res} resource={res} />
                                  ))}
                                  {(addon.resources || []).length > 4 && (
                                    <Badge variant="muted" size="sm">
                                      +{(addon.resources || []).length - 4}
                                    </Badge>
                                  )}
                                </div>
                              )}
                            </div>
                          </TVLink>
                          <div className="flex items-center gap-2 shrink-0 hover-reveal transition-opacity">
                            {tv(
                              <Button
                                variant="ghost"
                                size="sm"
                                onMouseDown={(e) => e.stopPropagation()}
                                onTouchStart={(e) => e.stopPropagation()}
                                onClick={() => {
                                  if (addon.id) {
                                    handleRemoveAddon(addon.id);
                                  }
                                }}
                                className="text-error hover:bg-error-muted rounded-lg"
                              >
                                <XMarkIcon className="w-5 h-5" />
                              </Button>,
                              () => { if (addon.id) handleRemoveAddon(addon.id); },
                            )}
                          </div>
                        </motion.div>
                      );
                    }}
                  />
                );
              })()
            ) : (
              <div className="text-center py-8">
                <PuzzlePieceIcon className="w-12 h-12 mx-auto mb-4 text-muted opacity-50" />
                <p className="text-muted mb-4">No addons in this group</p>
                {tv(
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<PlusIcon className="w-4 h-4" />}
                    onClick={() => setIsAddAddonModalOpen(true)}
                  >
                    Add First Addon
                  </Button>,
                  () => setIsAddAddonModalOpen(true),
                )}
          </div>
        )}
      </Card>
    </PageSection>

        {/* Charts Section */}
        <PageSection delay={0.3} className="mt-8 mb-8">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {isLoadingCharts ? (
              <div className="col-span-2 text-center py-16">
                <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
                  <div className="w-8 h-8 border-2 border-current border-t-transparent rounded-full animate-spin text-primary" />
                </div>
                <p className="text-muted">Loading chart data...</p>
              </div>
            ) : watchTimeData.length > 0 && groupUsers.length > 0 ? (
              <>
                <GroupWatchTimeChart data={watchTimeData} users={groupUsers} />
                <GroupContentBreakdownChart data={contentBreakdownData} users={groupUsers} />
              </>
            ) : (
              <div className="col-span-2 text-center py-16">
                <div className="w-16 h-16 mx-auto rounded-2xl flex items-center justify-center mb-4 bg-surface-hover">
                  <ChartBarIcon className="w-8 h-8 text-muted" />
                </div>
                <h3 className="text-lg font-medium mb-2 text-default">No Activity Data</h3>
                <p className="text-muted">Watch time data will appear once users start streaming content.</p>
              </div>
            )}
          </div>
        </PageSection>
      </>)}
      </div>
      </div>

      {armed && (
        <ArmedFloat
          anchor={armed.anchor}
          armedLabel={armed.kind === 'group' ? 'Delete?' : 'Remove?'}
          onCancel={() => setArmed(null)}
          onConfirm={() => {
            const a = armed;
            setArmed(null);
            if (a.kind === 'group') void handleDelete(); else void handleRemoveUser(a.id, a.name);
          }}
        />
      )}

      {/* Delete Confirmation Modal (TV; the other designs ask with a red Delete? button) */}
      <ConfirmModal
        isOpen={isDeleteModalOpen}
        onClose={() => setIsDeleteModalOpen(false)}
        onConfirm={handleDelete}
        title="Delete Group"
        description={`Are you sure you want to delete "${group?.name || 'this group'}"? This will remove all member associations but won't delete the users themselves.`}
        confirmText={isDeleting ? 'Deleting...' : 'Delete Group'}
        variant="danger"
        isLoading={isDeleting}
      />

      {/* Edit Group Modal */}
      <Modal
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        title="Edit Group"
        description="Update group details"
        size="md"
      >
        <EditGroupForm
          group={group}
          onClose={() => setIsEditModalOpen(false)}
        />
      </Modal>

      {/* Add Member Modal */}
      <Modal
        isOpen={isAddMemberModalOpen}
        onClose={() => setIsAddMemberModalOpen(false)}
        title="Add Member"
        description="Add a user to this group"
        size="md"
      >
        <AddMemberForm
          groupId={params.id as string}
          existingUserIds={groupUsers.map(u => u.id)}
          onClose={() => setIsAddMemberModalOpen(false)}
          onUsersChanged={async () => {
            setUsersSyncing(true);
            await refetchData();
            setUsersSyncing(false);
          }}
        />
      </Modal>

      {/* Add Addon Modal */}
      <Modal
        isOpen={isAddAddonModalOpen}
        onClose={() => setIsAddAddonModalOpen(false)}
        title="Add Addon"
        description="Add an addon to this group"
        size="md"
      >
        <AddAddonForm
          availableAddons={availableAddons}
          onAdd={handleAddAddon}
          onClose={() => setIsAddAddonModalOpen(false)}
        />
      </Modal>

      {/* Clear All Members Confirmation Modal */}
      <ConfirmModal
        isOpen={isClearMembersModalOpen}
        onClose={() => setIsClearMembersModalOpen(false)}
        onConfirm={handleClearAllMembers}
        title="Clear All Members"
        description={`Are you sure you want to remove all ${groupUsers.length} members from this group? This will not delete the users, only remove them from the group.`}
        confirmText={isClearing ? 'Clearing...' : 'Clear All Members'}
        variant="danger"
        isLoading={isClearing}
      />

      {/* Clear All Addons Confirmation Modal */}
      <ConfirmModal
        isOpen={isClearAddonsModalOpen}
        onClose={() => setIsClearAddonsModalOpen(false)}
        onConfirm={handleClearAllAddons}
        title="Clear All Addons"
        description={`Are you sure you want to remove all ${addons.length} addon${addons.length !== 1 ? 's' : ''} from this group? Users will need to be re-synced after this.`}
        confirmText={isClearing ? 'Clearing...' : 'Clear All Addons'}
        variant="danger"
        isLoading={isClearing}
      />
    </Wrapper>
  );
}

// Edit Group Form Component
function EditGroupForm({ group, onClose }: { group: Group | null; onClose: () => void }) {
  const [isLoading, setIsLoading] = useState(false);
  const [name, setName] = useState(group?.name || '');
  const [description, setDescription] = useState(group?.description || '');
  const [selectedColorIndex, setSelectedColorIndex] = useState(group?.colorIndex ?? 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!group?.id) return;
    setIsLoading(true);
    try {
      await api.updateGroup(group.id, { name, description, colorIndex: selectedColorIndex });
      toast.success('Group updated successfully');
      onClose();
      window.location.reload();
    } catch (err) {
      toast.error((err instanceof Error && err.message) || 'Failed to update group');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <Input
        label="Group Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="e.g., Family, Premium, Movies"
        required
      />

      <Input
        label="Description"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="Brief description of this group"
      />

      <div>
        <label className="block text-sm font-medium mb-3 text-muted">
          Group Color
        </label>
        <AvatarColorSwatches value={selectedColorIndex} onChange={setSelectedColorIndex} />
      </div>

      <div className="flex gap-3 justify-end pt-4">
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" isLoading={isLoading}>
          Save Changes
        </Button>
      </div>
    </form>
  );
}

// Add Member Form Component
function AddMemberForm({ groupId, existingUserIds, onClose, onUsersChanged }: {
  groupId: string;
  existingUserIds: string[];
  onClose: () => void;
  onUsersChanged?: () => void;
}) {
  const [isLoading, setIsLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(new Set());

  // Fetch available users
  const [availableUsers, setAvailableUsers] = useState<User[]>([]);

  useEffect(() => {
    api.getUsers().then(setAvailableUsers).catch(console.error);
  }, []);

  // Filter out users already in the group
  const existingUserSet = new Set(existingUserIds);
  const filteredUsers = availableUsers.filter(
    user => {
      // Exclude users already in the group
      if (existingUserSet.has(user.id)) return false;
      const name = user.name || user.username || '';
      return name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (user.email && user.email.toLowerCase().includes(searchQuery.toLowerCase()));
    }
  );

  const toggleUser = (userId: string) => {
    setSelectedUserIds(prev => {
      const next = new Set(prev);
      if (next.has(userId)) {
        next.delete(userId);
      } else {
        next.add(userId);
      }
      return next;
    });
  };

  const handleAddSelected = async () => {
    if (selectedUserIds.size === 0) return;

    setIsLoading(true);
    try {
      const usersToAdd = availableUsers.filter(u => selectedUserIds.has(u.id));
      for (const userId of selectedUserIds) {
        await api.addUserToGroup(groupId, userId);
      }
      const count = selectedUserIds.size;
      toast.success(`${count} user${count > 1 ? 's' : ''} added to group`);
      onClose();
      if (onUsersChanged) {
        onUsersChanged();
      }
    } catch (err: any) {
      toast.error(err.message || `Failed to add users to group`);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <Input
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Search users..."
      />

      <div className="space-y-2 max-h-64 overflow-y-auto">
        {filteredUsers.map((user) => {
          const displayName = user.name || user.username || 'Unknown';
          const isSelected = selectedUserIds.has(user.id);
          return (
            <motion.div
              key={user.id}
              className={`flex items-center gap-3 p-3 rounded-xl transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-primary/10 border border-primary'
                  : 'bg-surface-hover hover:bg-surface'
              }`}
              onClick={() => toggleUser(user.id)}
            >
              <SelectionCheckbox
                checked={isSelected}
                onChange={() => toggleUser(user.id)}
              />
              <UserAvatar userId={user.id} name={displayName} email={user.email} src={user.avatarUrl ?? undefined} useGravatar={user.useGravatar} colorIndex={user.colorIndex} size="sm" />
              <div className="flex-1 min-w-0">
                <p className="font-medium text-default break-words">{displayName}</p>
                <p className="text-sm text-muted break-words">{displayEmail(user.email)}</p>
              </div>
            </motion.div>
          );
        })}

        {filteredUsers.length === 0 && (
          <div className="text-center py-8 text-muted">
            <UsersIcon className="w-8 h-8 mx-auto mb-2 opacity-50" />
            <p>No users found</p>
          </div>
        )}
      </div>

      <div className="flex justify-between pt-4">
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={handleAddSelected}
          disabled={selectedUserIds.size === 0}
          isLoading={isLoading}
        >
          Add {selectedUserIds.size > 0 ? `(${selectedUserIds.size})` : ''}
        </Button>
      </div>
    </div>
  );
}

// Add Addon Form Component
interface AddAddonFormProps {
  availableAddons: Addon[];
  onAdd: (addonIds: string[], addonNames: string[]) => void;
  onClose: () => void;
}

function AddAddonForm({ availableAddons, onAdd, onClose }: AddAddonFormProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const filteredAddons = availableAddons.filter(
    addon =>
      addon.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (addon.description && addon.description.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  const toggleSelect = (addonId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(addonId)) {
        next.delete(addonId);
      } else {
        next.add(addonId);
      }
      return next;
    });
  };

  const handleAdd = () => {
    const selectedAddons = availableAddons.filter(a => selectedIds.has(a.id));
    onAdd(
      selectedAddons.map(a => a.id),
      selectedAddons.map(a => a.name)
    );
  };

  return (
    <div className="space-y-4">
      <Input
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Search addons..."
      />

      <div className="space-y-2 max-h-64 overflow-y-auto">
        {filteredAddons.map((addon) => {
          // Extract logo from various sources: customLogo > manifest.logo > logo > iconUrl
          const anyAddon = addon as any;
          const logo = anyAddon.customLogo || anyAddon.manifest?.logo || addon.logo || anyAddon.iconUrl;
          const isSelected = selectedIds.has(addon.id);
          return (
          <motion.div
            key={addon.id}
            whileHover={{ x: 4 }}
            className={`flex items-center gap-3 p-3 rounded-xl transition-colors cursor-pointer ${
              isSelected ? 'bg-primary-muted border border-primary' : 'bg-surface-hover hover:bg-surface'
            }`}
            onClick={() => toggleSelect(addon.id)}
          >
            <div className="shrink-0 flex items-center justify-center">
              <div className={`w-5 h-5 rounded border-2 flex items-center justify-center ${
                isSelected ? 'bg-primary-solid border-primary-solid' : 'border-default'
              }`}>
                {isSelected && <CheckIcon className="w-3 h-3 text-white" />}
              </div>
            </div>
            <div className="shrink-0">
              {logo ? (
                <img src={logo} alt={addon.name} className="w-8 h-8 object-contain rounded-md" />
              ) : (
                <PuzzlePieceIcon className="w-6 h-6 text-primary" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-0.5">
                <p className="font-medium text-default break-words">{addon.name}</p>
                {addon.version && <VersionBadge version={addon.version} size="sm" />}
              </div>
              {addon.description && (
                <p className="text-xs text-muted truncate">{addon.description}</p>
              )}
              {addon.resources && addon.resources.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1">
                  {addon.resources.slice(0, 3).map((res: string) => (
                    <ResourceBadge key={res} resource={res} />
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        );
        })}

        {filteredAddons.length === 0 && (
          <div className="text-center py-8 text-muted">
            <PuzzlePieceIcon className="w-8 h-8 mx-auto mb-2 opacity-50" />
            {/* Pasting a URL here is a natural mistake - the box looks like
                somewhere a manifest URL should go, but it only filters the
                addons this account already has. Say so, instead of the
                misleading "no addons found". */}
            {/\/trax\//.test(searchQuery) ? (
              <div className="max-w-sm mx-auto space-y-1">
                <p className="text-default font-medium">SlickTrax can&apos;t be added to a group</p>
                <p className="text-xs">
                  Its manifest URL contains one person&apos;s private token - handing it to a group would give
                  everyone that user&apos;s watchlist and history, and let them change it. It is enabled per user
                  instead: Addons → Browse → SlickTrax → Configure, or the toggle on the user&apos;s own page.
                </p>
              </div>
            ) : /^https?:\/\//i.test(searchQuery.trim()) ? (
              <div className="max-w-sm mx-auto space-y-1">
                <p className="text-default font-medium">This box searches, it doesn&apos;t import</p>
                <p className="text-xs">
                  It only filters addons this account already has. To bring a new addon in from a URL, add it on
                  the Addons page first - then it appears here to assign.
                </p>
              </div>
            ) : (
              <p>{availableAddons.length === 0 ? 'All addons are already in this group' : 'No addons found'}</p>
            )}
          </div>
        )}
      </div>

      <div className="flex justify-between pt-4">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button 
          variant="primary" 
          onClick={handleAdd}
          disabled={selectedIds.size === 0}
        >
          Add {selectedIds.size > 0 ? `(${selectedIds.size})` : ''}
        </Button>
      </div>
    </div>
  );
}
