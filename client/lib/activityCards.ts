// The Watched tab's cards, built from the metrics feed: one card per viewing
// per day, and in the grid one card per title per day with other watchers
// stacked on it. Kept apart from the page so it can be tested on its own.
import type { MetricsData } from './api';

// Activity types
export type ActivityType = 'watch' | 'pause' | 'complete' | 'sync';
export type ContentType = 'movie' | 'series';

export interface ActivityItem {
  // True for a card rebuilt from a per-day watch record, which carries a date
  // but no time of day. Such a card renders the date alone rather than a
  // 12:00 AM that would read as a real viewing time.
  dateOnly?: boolean;
  id: string;
  userId: string;
  userName: string;
  userEmail?: string;
  userColorIndex?: number;
  type: ActivityType;
  contentType: ContentType;
  contentId: string;
  contentName: string;
  videoId?: string; // the episode, for a show (Remove from Activity takes just that one)
  season?: number;
  episode?: number;
  episodeName?: string;
  progress?: number;
  durationSeconds?: number; // Watch duration in seconds
  requestCount?: number; // Number of individual requests merged into this session (from AIOStreams proxy stats)
  timestamp: Date; // Start time of the session
  endTime?: Date; // End time (if session is complete)
  isActive?: boolean; // True if still watching
  isSynthetic?: boolean;
  poster?: string;
  profileLabel?: string; // Nuvio or Stremio profile name this was watched under, if known
  userProvider?: string; // the person's own provider, for the "Watched on" filter
  userAvatarUrl?: string | null;
  userUseGravatar?: boolean;
  debridService?: string; // e.g. "torbox" - only set when confidently detected via the AIOStreams proxy (see server/utils/debridDetection.js). Absent doesn't mean "not debrid".
  completed?: boolean | null; // real completion: true = finished, false = started/dropped, null/undefined = unknown
  rewatchCount?: number; // movies only: times watched to the end again after first completion (0 = first watch)
  // Grid view only (see buildGridWatchers below) - other distinct users who
  // watched this SAME content on the SAME day, oldest first. Set only on the
  // longest activity for that content+day; the others are omitted
  // from the grid entirely (still present in list view/stats, unchanged).
  additionalWatchers?: Array<{ userId: string; userName: string; userEmail?: string; userColorIndex?: number; userAvatarUrl?: string | null; userUseGravatar?: boolean }>;
}

// Helper to transform metrics data to activity items
// History = completed DB sessions (endTime set, durationSeconds > 0), merged
// with recentActivity (movie/episode watch history from a separate, more
// reliable pipeline) for anything sessions missed — deduplicated by
// user+item so a watch caught by both isn't shown twice.
// Now Playing = handled separately (DB sessions with no endTime)
// startedPlaying = never shown
export function transformMetricsToActivity(metrics: MetricsData | null): ActivityItem[] {
  if (!metrics) return [];

  const activities: ActivityItem[] = [];
  // Keyed by user + item + DAY, not just user + item. This set exists to stop
  // one viewing appearing twice when both a WatchSession and the
  // WatchActivity-derived feed describe it - which is per-occasion, so it has
  // to be scoped to the day. Without the day, a film watched on three separate
  // days collapsed into one card, and rewatching it appeared to MOVE the card
  // to the newest day instead of adding one.
  //
  // Local date parts rather than toISOString(): these timestamps render in the
  // viewer's local timezone, so a UTC day key would file a late-evening watch
  // under the following day and fail to match the card it should dedupe with.
  const dayKeyOf = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  // The card each key produced, so a later entry for the same viewing can
  // improve it rather than only being dropped.
  const seenUserItemKeys = new Map<string, ActivityItem | null>();

  if (metrics.watchSessions && metrics.watchSessions.length > 0) {
    metrics.watchSessions.forEach((session) => {
      // Only completed sessions: must have endTime set
      if (!session.endTime) return;
      // Must have a real tracked duration. History is owned entirely by the
      // native pipeline, which records every source (including usenet) with a
      // real title, poster and duration. The proxy writes no history, so any
      // 0-duration row here is a leftover presence marker from an older build
      // and would only show as a blank duplicate of the native card.
      if ((session.durationSeconds || 0) <= 0) return;

      const sessionCard: ActivityItem = {
        id: session.id,
        userId: session.user.id,
        userName: session.user.username,
        userEmail: session.user.email,
        userColorIndex: session.user.colorIndex,
        type: 'complete' as ActivityType,
        contentType: (session.item.type === 'movie' ? 'movie' : 'series') as ContentType,
        contentId: session.item.id,
        contentName: session.item.name,
        videoId: session.videoId || undefined,
        season: session.item.season ?? undefined,
        episode: session.item.episode ?? undefined,
        durationSeconds: session.durationSeconds,
        requestCount: session.requestCount ?? undefined,
        timestamp: new Date(session.startTime),
        endTime: new Date(session.endTime),
        isActive: false,
        isSynthetic: false,
        poster: session.item.poster,
        userAvatarUrl: session.user.useGravatar ? null : (session.user.avatarUrl ?? null),
        userUseGravatar: !!session.user.useGravatar,
      };
      seenUserItemKeys.set(`${session.user.id}:${session.item.id}:${session.videoId || ''}:${dayKeyOf(new Date(session.startTime))}`, sessionCard);
      activities.push(sessionCard);
    });
  }

  // Merge in the reliable WatchActivity-derived feed (movies + episodes),
  // skipping anything already represented by a session above for the same
  // user+item so a watch that happened to be caught by both systems isn't
  // shown twice. This feed has no per-event duration of its own, but the
  // backend backfills durationSeconds onto an entry when it can match it to
  // a native WatchSession (mergeCrossPipelineDuplicates) - carry that
  // through when present; the UI already hides the badge cleanly when it's
  // undefined (see the render logic below).
  if (metrics.recentActivity && metrics.recentActivity.length > 0) {
    metrics.recentActivity.forEach((entry) => {
      // videoId is part of the key, not just item.id: for a series item.id is
      // the SHOW, so two episodes watched the same day would otherwise collide
      // and the second would be silently dropped.
      // An earlier day of a title carries the date alone: placed on that
      // date here, wherever the viewer is, never shifted by a timezone.
      const dayOnly = (entry as { dateOnly?: boolean; day?: string }).dateOnly ? (entry as { day?: string }).day : undefined;
      const dayParts = dayOnly ? dayOnly.split('-').map(Number) : null;
      const entryTime = dayParts && dayParts.length === 3 && dayParts.every(Number.isFinite)
        ? new Date(dayParts[0], dayParts[1] - 1, dayParts[2], 12)
        : new Date(entry.watchedAt);
      const key = `${entry.user.id}:${entry.item.id}:${entry.videoId || ''}:${dayKeyOf(entryTime)}`;
      if (seenUserItemKeys.has(key)) {
        // Same viewing, already on the page from its session - but a session
        // only holds its latest sitting, while this entry carries the whole
        // day's watched time. Keep the card and show the larger figure
        // (never the sum: both describe the same viewing).
        const shown = seenUserItemKeys.get(key);
        if (shown && (entry.durationSeconds || 0) > (shown.durationSeconds || 0)) {
          shown.durationSeconds = entry.durationSeconds;
        }
        return;
      }
      // Recorded, not just tested: the feed can now legitimately carry several
      // entries for the same title on DIFFERENT days, so without adding each
      // key the same day could still slip through twice.
      seenUserItemKeys.set(key, null);

      activities.push({
        id: `activity-${entry.user.id}-${entry.item.id}-${entry.videoId || 'movie'}-${entry.watchedAtTimestamp}`,
        userId: entry.user.id,
        userName: entry.user.username,
        userEmail: entry.user.email,
        userColorIndex: entry.user.colorIndex,
        type: 'complete' as ActivityType,
        contentType: (entry.item.type === 'movie' ? 'movie' : 'series') as ContentType,
        contentId: entry.item.id,
        contentName: entry.item.name,
        videoId: entry.videoId || undefined,
        season: entry.item.season ?? undefined,
        episode: entry.item.episode ?? undefined,
        episodeName: entry.episodeName ?? undefined,
        completed: entry.completed ?? null,
        rewatchCount: entry.rewatchCount ?? 0,
        durationSeconds: entry.durationSeconds && entry.durationSeconds > 0 ? entry.durationSeconds : undefined,
        timestamp: entryTime,
        endTime: entryTime,
        dateOnly: (entry as { dateOnly?: boolean }).dateOnly ?? false,
        isActive: false,
        isSynthetic: false,
        poster: entry.item.poster,
        profileLabel: entry.profileLabel ?? undefined,
        // A Jellyfin login is placed by its kind of server (Jellyfin,
        // AIOStreams, AIOMetadata) for the "Watched on" filter.
        userProvider: entry.user.providerType === 'jellyfin' ? ((entry.user as { jellyfinServerKind?: string | null }).jellyfinServerKind || 'jellyfin') : entry.user.providerType,
        userAvatarUrl: entry.user.useGravatar ? null : (entry.user.avatarUrl ?? null),
        userUseGravatar: !!entry.user.useGravatar,
        debridService: entry.debridService,
      });
    });
  }

  // Every card gets its person's provider, whichever pipeline it came from,
  // for the "Watched on" filter. History entries carry it.
  const providerByUser = new Map<string, string>();
  for (const entry of metrics.recentActivity || []) {
    if (entry.user?.providerType) {
      providerByUser.set(entry.user.id, entry.user.providerType === 'jellyfin' ? ((entry.user as { jellyfinServerKind?: string | null }).jellyfinServerKind || 'jellyfin') : entry.user.providerType);
    }
  }
  for (const a of activities) {
    if (!a.userProvider) a.userProvider = providerByUser.get(a.userId);
  }

  // Sort by timestamp, most recent first
  return activities.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
}

// Grid view only: when the SAME content (same contentId + season/episode) was
// watched by MULTIPLE distinct users within one day's group, that's usually
// either a genuine household overlap, or - just as often for a shared debrid
// login - the proxy's best guess disagreeing with itself between two watches
// of the same title (the proxy has no way to tell two profiles apart once
// they share one AIOStreams login; see proxyNowPlaying.js's disambiguateMatch
// for the full story). Either way, showing two separate posters for the same
// title/day is confusing and wastes grid space - collapse them into ONE card
// on the longest watch, carrying the others as additionalWatchers so
// their avatars stack on top of it instead of disappearing. List view is
// untouched (each row already shows its own user clearly, no crowding issue).
export function buildGridWatchers(activities: ActivityItem[]): ActivityItem[] {
  const contentKey = (a: ActivityItem) => `${a.contentId}:${a.season ?? ''}:${a.episode ?? ''}`;
  const groups = new Map<string, ActivityItem[]>();
  for (const a of activities) {
    const key = contentKey(a);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(a);
  }

  const result: ActivityItem[] = [];
  for (const group of groups.values()) {
    // The longest viewing first - that's the one whose poster/duration/etc.
    // the merged card displays, and whose avatar sits on top of the stack.
    // Most recent first used to decide it, and a few seconds another sign-in
    // caught of a film stood in for the whole viewing: 42s on the card for a
    // film watched for 1h 8m that evening (Dec 12 2026), because the long
    // viewing's day carried a date alone, placed at midday, so the 8:08 PM
    // glimpse was "newer". Equal or unknown times keep most recent first.
    const sorted = [...group].sort((a, b) =>
      (b.durationSeconds || 0) - (a.durationSeconds || 0) || b.timestamp.getTime() - a.timestamp.getTime());
    const primary = sorted[0];
    const seenUserIds = new Set([primary.userId]);
    const others: NonNullable<ActivityItem['additionalWatchers']> = [];
    for (const a of sorted.slice(1)) {
      if (seenUserIds.has(a.userId)) continue; // same user watched twice today - not "another watcher"
      seenUserIds.add(a.userId);
      others.push({
        userId: a.userId,
        userName: a.userName,
        userEmail: a.userEmail,
        userColorIndex: a.userColorIndex,
        userAvatarUrl: a.userAvatarUrl,
        userUseGravatar: a.userUseGravatar,
      });
    }
    result.push(others.length > 0 ? { ...primary, additionalWatchers: others } : primary);
  }
  // Keep most-recent-overall-first ordering, matching the ungrouped list.
  return result.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
}
