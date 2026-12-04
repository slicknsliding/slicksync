'use client';

import { LoadError } from '@/components/ui/LoadState';
import { Fragment, useState, useEffect, useRef } from 'react';
import { startAdaptivePoll } from '@/lib/adaptivePoll';
import { motion } from 'framer-motion';
import {
  ClockIcon,
  ArrowPathIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  ExclamationCircleIcon,
} from '@heroicons/react/24/outline';
import { useUserAuth, useUserAuthHeaders } from '@/lib/hooks/useUserAuth';
import { ProfileAvatar } from '@/components/user/NuvioProfileSwitcher';
import { ContinueWatchingRow } from '@/components/user/ContinueWatchingRow';
import { userActivity, userSync, UserActivityData, HomeStatusResponse, SetupCheckResult, getOwnScreenTime } from '@/lib/user-api';
import { HomeStatusBanners, signInAgainUrl } from '@/components/user/home/HomeStatusBanners';
import { SetupCheckPopup } from '@/components/user/home/SetupCheckPopup';
import { MoonIcon as PausedMoonIcon, PauseCircleIcon as PausedIcon } from '@heroicons/react/24/outline';
import { providerTypeLabel } from '@/lib/providers';
import { NowPlayingBanner } from '@/components/user/home/NowPlayingBanner';
import { UpcomingSection } from '@/components/user/home/UpcomingSection';
import { HomeNumbers } from '@/components/user/home/HomeNumbers';
import { RecentAndMost } from '@/components/user/home/RecentAndMost';
import { useDefaultViewMode } from '@/lib/viewMode';
import { usePageArrangement } from '@/lib/arrange';
import { ArrangeBar, ArrangeButton, ArrangePanel, HiddenTray } from '@/components/ui/Arrange';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';

// The names the Arrange tray uses for hidden sections.
const HOME_LABELS: Record<string, string> = {
  nowPlaying: 'Now Playing', continue: 'Continue Watching', upcoming: 'Upcoming', numbers: 'Your numbers', recent: 'Recently watched',
};

export default function UserHomePage() {
  const { userId, userInfo, provider, logout } = useUserAuth();
  const providerLabel = providerTypeLabel(provider);
  const isTV = useIsTV();
  const Wrapper = isTV ? TVPageProvider : Fragment;
  const { authKey, isReady } = useUserAuthHeaders();
  // Grid or list, as picked under Themes (phones are always grid).
  const { viewMode } = useDefaultViewMode();
  // Paused by a daily limit or bedtime: said at the top, so an empty stream
  // list in their app has its reason here. Looked at again every minute.
  const [paused, setPaused] = useState<{ untilLabel: string; reason: 'limit' | 'bedtime' } | null>(null);
  useEffect(() => {
    if (!isReady || !userId || !authKey) return;
    let stopped = false;
    const look = () => getOwnScreenTime(userId, authKey).then((r) => { if (!stopped) setPaused(r.paused); }).catch(() => {});
    look();
    const stopPoll = startAdaptivePoll(look, 60 * 1000, 60 * 1000);
    return () => { stopped = true; stopPoll(); };
  }, [userId, authKey, isReady]);
  
  const [activityData, setActivityData] = useState<UserActivityData | null>(null);
  // The state in words, the access line and their notes (server/utils/memberSetup.js).
  const [home, setHome] = useState<HomeStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  // Check my setup: what it found, shown under its button until closed.
  const [checkResult, setCheckResult] = useState<SetupCheckResult | null>(null);
  const checkBtnRef = useRef<HTMLButtonElement>(null);

  // Fetch activity data and at-risk status
  useEffect(() => {
    if (!isReady || !userId) return;

    const fetchData = async () => {
      setLoading(true);
      setError(null);
      try {
        // Fetch activity and risk status in parallel, but handle failures gracefully
        const [activityResult, riskResult] = await Promise.allSettled([
          userActivity.getActivity(userId, authKey || undefined),
          userSync.getHomeStatus(userId, authKey || undefined),
        ]);
        
        if (activityResult.status === 'fulfilled') {
          setActivityData(activityResult.value);
        } else {
          console.error('Failed to load activity:', activityResult.reason);
          // Set error only if activity fails - this is the main data
          setError(activityResult.reason?.message || 'Failed to load activity data');
        }
        
        if (riskResult.status === 'fulfilled') {
          setHome(riskResult.value);
        } else {
          // Optional, and it fails for anyone with no app connected (nothing to
          // check), so it stays out of the console's errors.
          console.debug('Risk status not available:', riskResult.reason?.message || riskResult.reason);
        }
      } catch (err: any) {
        console.error('Failed to load data:', err);
        setError(err?.message || 'Failed to load data');
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [userId, authKey, isReady]);

  // While they're watching, the card follows along without a reload.
  const watchingNow = !!activityData?.nowPlaying?.[0];
  useEffect(() => {
    if (!watchingNow || !isReady || !userId) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      userActivity.getActivity(userId, authKey || undefined).then(setActivityData).catch(() => {});
    }, 20000);
    return () => clearInterval(id);
  }, [watchingNow, userId, authKey, isReady]);

  // Check my setup: their sign-in, addons, server and last sync, then a sync;
  // what it found opens under the button. Asked again within a couple of
  // minutes, the server answers with the last result.
  const handleCheck = async () => {
    if (!userId || syncing) return;

    setSyncing(true);
    setSyncMessage(null);
    setCheckResult(null);
    try {
      const result = await userSync.checkSetup(userId, authKey || undefined);
      setCheckResult(result);
      setHome((prev) => (prev ? { ...prev, status: result.status } : prev));
      // The banner and notes follow what the check found.
      userSync.getHomeStatus(userId, authKey || undefined).then(setHome).catch(() => {});
    } catch (err: any) {
      setSyncMessage(err.message || 'Could not check just now. Try again in a minute.');
      setTimeout(() => setSyncMessage(null), 4000);
    } finally {
      setSyncing(false);
    }
  };

  // Their stored sign-in is dead: this device's sign-in goes, and the page
  // starts again on the right app (the login page sends a signed-in person
  // straight back here otherwise).
  const handleSignInAgain = (app: string) => {
    logout();
    window.location.assign(signInAgainUrl(app));
  };

  const handleDismissNote = (id: string) => {
    if (!userId) return;
    setHome((prev) => (prev ? { ...prev, messages: prev.messages.filter((m) => m.id !== id) } : prev));
    userSync.dismissMessage(userId, id, authKey || undefined).catch(() => {});
  };

  // The state in words: a real problem says what it is; being idle never counts.
  const getRiskBadge = () => {
    if (!home) return null;
    const { status } = home;
    if (status.state !== 'ok') {
      return {
        color: 'var(--color-error)',
        bg: 'var(--color-error-muted)',
        icon: <ExclamationCircleIcon className="w-4 h-4" />,
        text: status.badge,
      };
    }
    if (paused) {
      return {
        color: 'var(--color-warning)',
        bg: 'var(--color-warning-muted)',
        icon: <ExclamationTriangleIcon className="w-4 h-4" />,
        text: 'Paused',
      };
    }
    return {
      color: 'var(--color-success)',
      bg: 'var(--color-success-muted)',
      icon: <CheckCircleIcon className="w-4 h-4" />,
      text: status.badge,
    };
  };

  const riskBadge = getRiskBadge();
  const stats = activityData?.stats;

  // Their own arrangement of this page: move, fold and hide each section,
  // saved to them (lib/arrange.tsx).
  const hasNowPlaying = !!activityData?.nowPlaying?.[0];
  const homeArrange = usePageArrangement('home', hasNowPlaying
    ? ['nowPlaying', 'continue', 'upcoming', 'numbers', 'recent']
    : ['continue', 'upcoming', 'numbers', 'recent']);

  const syncBtn = (
    <button
      ref={checkBtnRef}
      onClick={handleCheck}
      disabled={syncing}
      className="flex items-center gap-2 px-4 py-2 rounded-full font-medium whitespace-nowrap transition-all hover:opacity-90 disabled:opacity-50"
      style={{ background: 'var(--color-primary)', color: 'white' }}
    >
      <ArrowPathIcon className={`w-5 h-5 ${syncing ? 'animate-spin' : ''}`} />
      <span>{syncing ? 'Checking...' : 'Check my setup'}</span>
    </button>
  );

  return (
    <Wrapper>
    <div className="p-4 sm:p-8">
      {/* Hello, their picture, health, group and Check my setup. */}
      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="flex flex-wrap items-center gap-4 mb-6">
        {/* Their picture; a Nuvio login with several profiles makes it the button that switches between them. */}
        <ProfileAvatar className="w-12 h-12 sm:w-14 sm:h-14 shrink-0" />
        <div className="flex-1 min-w-0">
          <h1 className="text-[22px] sm:text-[28px] font-bold leading-tight break-words" style={{ color: 'var(--color-text)' }}>
            Hello, {userInfo?.username || 'there'}
          </h1>
          <div className="flex flex-wrap items-center gap-2 mt-1">
            {riskBadge && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium" style={{ background: riskBadge.bg, color: riskBadge.color }}>
                {riskBadge.icon}
                {riskBadge.text}
              </span>
            )}
            {userInfo?.groupName && <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>Group: {userInfo.groupName}</span>}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <div className="flex items-center gap-2">
          {!isTV && <ArrangeButton arrange={homeArrange} />}
          {isTV ? <TVFocusable onEnterPress={handleCheck}>{syncBtn}</TVFocusable> : syncBtn}
          </div>
          {syncMessage && (
            <p className="text-xs text-muted">{syncMessage}</p>
          )}
        </div>
      </motion.div>

      {checkResult && (
        <SetupCheckPopup anchorRef={checkBtnRef} result={checkResult} onClose={() => setCheckResult(null)} onSignInAgain={handleSignInAgain} />
      )}

      {/* What is wrong, how to fix it, when access ends, and their notes: all plain lines. */}
      <HomeStatusBanners home={home} onSignInAgain={handleSignInAgain} onDismiss={handleDismissNote} />

      {paused && (
        <div
          role="status"
          className="mb-6 rounded-xl px-4 py-3 flex items-center gap-3 border border-warning/40"
          style={{ background: 'var(--color-warning-muted)' }}
        >
          {paused.reason === 'bedtime'
            ? <PausedMoonIcon className="w-5 h-5 shrink-0 text-warning" />
            : <PausedIcon className="w-5 h-5 shrink-0 text-warning" />}
          <p className="text-sm text-warning min-w-0">
            {paused.reason === 'bedtime'
              ? `Bedtime - streaming is back at ${paused.untilLabel}.`
              : `That's today's watching - streaming is back at ${paused.untilLabel}.`}
          </p>
        </div>
      )}

      <ArrangeBar arrange={homeArrange} />

      {/* Their sections, in their order. Now Playing first by default: the
          reason most people open this page. */}
      {homeArrange.shown.map((id) => {
        if (id === 'nowPlaying' && activityData?.nowPlaying?.[0]) {
          return (
            <ArrangePanel key={id} arrange={homeArrange} id={id} label={HOME_LABELS[id]} ownHeading={false} className="mb-1">
              <NowPlayingBanner row={activityData.nowPlaying[0]} provider={provider} profileLabel={activityData.profileLabel} />
            </ArrangePanel>
          );
        }
        if (id === 'continue') {
          // Partly-watched shows and films, theirs only; hides itself when there are none.
          return <ArrangePanel key={id} arrange={homeArrange} id={id} label={HOME_LABELS[id]} ownHeading={false}><ContinueWatchingRow view={viewMode} playingId={activityData?.nowPlaying?.[0]?.item.id ?? null} /></ArrangePanel>;
        }
        if (id === 'upcoming') {
          return <ArrangePanel key={id} arrange={homeArrange} id={id} label={HOME_LABELS[id]} ownHeading={false}><UpcomingSection view={viewMode} /></ArrangePanel>;
        }
        if (!loading && !error && stats && id === 'numbers') {
          return <ArrangePanel key={id} arrange={homeArrange} id={id} label={HOME_LABELS[id]} ownHeading={false}><HomeNumbers stats={stats} byDay={activityData?.watchTimeByDay || []} /></ArrangePanel>;
        }
        if (!loading && !error && stats && id === 'recent') {
          return (
            <ArrangePanel key={id} arrange={homeArrange} id={id} label={HOME_LABELS[id]} ownHeading={false}>
              <RecentAndMost
                recent={activityData?.recentlyWatched || []}
                most={activityData?.mostWatchedList || (activityData?.mostWatched ? [activityData.mostWatched] : [])}
                provider={provider}
              />
            </ArrangePanel>
          );
        }
        return null;
      })}
      <HiddenTray arrange={homeArrange} labelOf={(id) => HOME_LABELS[id] || id} />

      {loading && (
        <div className="flex items-center justify-center py-20">
          <div
            className="w-8 h-8 border-2 border-t-transparent rounded-full animate-spin"
            style={{ borderColor: 'var(--color-primary)', borderTopColor: 'transparent' }}
          />
        </div>
      )}

      {!loading && error && (
        <div className="rounded-2xl" style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)' }}>
          <LoadError what="your activity" error={error} />
        </div>
      )}

      {!loading && !error && !stats && (
        <div className="text-center py-20">
          <ClockIcon className="w-16 h-16 mx-auto mb-4" style={{ color: 'var(--color-text-subtle)' }} />
          <h3 className="text-lg font-semibold mb-2" style={{ color: 'var(--color-text)' }}>No activity data yet</h3>
          <p style={{ color: 'var(--color-text-muted)' }}>Start watching content on {providerLabel} to see your stats here</p>
        </div>
      )}
    </div>
    </Wrapper>
  );
}
