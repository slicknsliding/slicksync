'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { Card, Button, Input, Badge, SlickSyncLogo, SelectionCheckbox, SelectAllCheckbox, ConfirmModal, ToggleSwitch } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { XMarkIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import { PubFrame, PubLogo, PubCard, PubHeading } from '@/components/v2/PublicV2';
import { V2DetailHead, V2Numbers, V2MoreMenu, type V2MenuItem } from '@/components/v2/V2Detail';
import { V2Button, V2Status, type V2Tone } from '@/components/v2/V2Bits';
import { AlertsSection, DbUpdateWarning, PanelSigninsSection, useDbUpdateNote, formatDay } from './PanelSections';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || '/api';

// An account counts as "abandoned" once it's been sitting empty (nothing set
// up) and unused (nobody came back after the day it signed up) for a while - long enough that it's very unlikely someone's
// still mid-setup. Not "email" - that field isn't fetched at all anymore
// (see the server route's own comment on why).
const ABANDONED_AGE_MS = 24 * 60 * 60 * 1000;

interface SuperAdminAccount {
  id: string;
  uuid: string | null;
  createdAt: string;
  // The last day (YYYY-MM-DD, the server's day) it was used after the day it
  // signed up - a day only, never a time. null = never used.
  lastActiveDay: string | null;
  disabled: boolean;
  userCount: number;
  groupCount: number;
  addonCount: number;
  catalogCount: number;
  vaultCount: number;
  // The account's setup added up (users, groups, addons, catalogs, Vault
  // entries) - what the quota measures. Watch history isn't counted.
  resourceRowCount: number;
  // Self-service nickname the account holder set themselves in their own
  // Settings - read-only here, purely so accounts are easier to tell apart
  // than by raw UUID prefix. Superadmin never sets or edits this.
  displayName: string | null;
}

interface AuditLogEntry {
  id: string;
  action: 'disable' | 'enable' | 'delete';
  targetAccountId: string;
  targetAccountUuid: string | null;
  bulk: boolean;
  createdAt: string;
}

type SortKey = 'createdAt' | 'lastActiveDay' | 'resourceRowCount';

interface MaintenanceState {
  supported: boolean;
  settings?: {
    vacuumEnabled: boolean;
    lastVacuumAt: string | null;
  };
}

function isAbandoned(a: SuperAdminAccount): boolean {
  if (a.lastActiveDay) return false;
  if (a.resourceRowCount > 0) return false;
  return Date.now() - new Date(a.createdAt).getTime() > ABANDONED_AGE_MS;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// "today", "yesterday", "3 days ago" or the date, from two YYYY-MM-DD days.
function lastUsedWords(day: string, today: string | null): string {
  const utc = (d: string) => { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd); };
  const now = new Date();
  const ref = today || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const diff = Math.round((utc(ref) - utc(day)) / 86400000);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff < 7) return `${diff} days ago`;
  return formatDay(day);
}

const NEW_ACCOUNT_AGE_MS = 48 * 60 * 60 * 1000;
function isRecentlyRegistered(a: SuperAdminAccount): boolean {
  return Date.now() - new Date(a.createdAt).getTime() < NEW_ACCOUNT_AGE_MS;
}

// Resource quota alerting - flags an account whose resourceRowCount (the
// same usage proxy the "Heaviest usage first" sort already uses) crosses a
// superadmin-set threshold. There's no AppAccount for superadmin itself to
// store a setting on (it's a single shared password, not a tenant), and no
// push-notification identity to deliver an alert to either - so this lives
// as a live-computed, in-panel indicator (mirroring the existing
// "abandoned" pattern exactly: a summary count + quick-select). Alerts that
// do reach the operator (push to this browser, Discord) are in the Alerts
// section (PanelSections.tsx).
const QUOTA_THRESHOLD_STORAGE_KEY = 'slicksync:superadmin:quotaThreshold';
const DEFAULT_QUOTA_THRESHOLD = 500;
function isOverQuota(a: SuperAdminAccount, threshold: number): boolean {
  return threshold > 0 && a.resourceRowCount >= threshold;
}

// Cumulative registrations by day, straight from each account's own
// createdAt - no new tracking/table needed, this is real data already on
// every row fetched for the list above it. Aggregate-only (a count per day),
// same privacy boundary as the rest of this page.
function buildGrowthSeries(accounts: SuperAdminAccount[], days: number): { date: string; count: number }[] {
  const now = new Date();
  const buckets: { date: string; day: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    d.setHours(0, 0, 0, 0);
    buckets.push({ date: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), day: d.getTime() });
  }
  const dayMs = 24 * 60 * 60 * 1000;
  return buckets.map((b) => ({
    date: b.date,
    count: accounts.filter((a) => new Date(a.createdAt).getTime() < b.day + dayMs).length,
  }));
}

function GrowthSparkline({ series }: { series: { date: string; count: number }[] }) {
  if (series.length < 2) return null;
  const width = 100;
  const height = 32;
  const max = Math.max(...series.map((s) => s.count), 1);
  const min = Math.min(...series.map((s) => s.count));
  const range = Math.max(max - min, 1);
  const points = series.map((s, i) => {
    const x = (i / (series.length - 1)) * width;
    const y = height - ((s.count - min) / range) * (height - 4) - 2;
    return `${x},${y}`;
  });
  const last = series[series.length - 1];
  const first = series[0];
  const delta = last.count - first.count;
  return (
    <div className="flex items-center gap-3">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-24 h-8 overflow-visible" preserveAspectRatio="none">
        <polyline
          points={points.join(' ')}
          fill="none"
          stroke="var(--color-primary)"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
        <circle
          cx={width}
          cy={height - ((last.count - min) / range) * (height - 4) - 2}
          r="2.5"
          fill="var(--color-primary)"
        />
      </svg>
      <div>
        <p className="text-sm font-semibold text-default">{last.count} <span className="text-xs font-normal text-muted">total</span></p>
        <p className="text-xs text-subtle">{delta >= 0 ? '+' : ''}{delta} in {series.length}d</p>
      </div>
    </div>
  );
}

// Operator-only cross-account panel for public multi-tenant mode. Deliberately
// its own route with its own auth (a separate sfm_superadmin cookie, never an
// account login) - see server/routes/superadmin.js for the full reasoning.
// This page never requests or displays anything from inside a tenant's own
// data (their addons, Vault, watch history) - only whether the account
// exists, when it registered, the last day it was used, and coarse counts.
export default function SuperAdminPage() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [password, setPassword] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [accounts, setAccounts] = useState<SuperAdminAccount[]>([]);
  // The server's own day, so "today" / "yesterday" match how it records them.
  const [serverToday, setServerToday] = useState<string | null>(null);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SuperAdminAccount | null>(null);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [auditLog, setAuditLog] = useState<AuditLogEntry[]>([]);
  const [showAuditLog, setShowAuditLog] = useState(false);
  const [loadingAuditLog, setLoadingAuditLog] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('createdAt');
  // Lazy-init from localStorage (client-only, safe here since this whole
  // page is 'use client' and this runs during render on first mount, not SSR).
  const [quotaThreshold, setQuotaThreshold] = useState<number>(() => {
    if (typeof window === 'undefined') return DEFAULT_QUOTA_THRESHOLD;
    const stored = Number(window.localStorage.getItem(QUOTA_THRESHOLD_STORAGE_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_QUOTA_THRESHOLD;
  });
  const updateQuotaThreshold = (value: number) => {
    setQuotaThreshold(value);
    if (typeof window !== 'undefined') window.localStorage.setItem(QUOTA_THRESHOLD_STORAGE_KEY, String(value));
  };

  const filteredAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const base = !q
      ? accounts
      : accounts.filter((a) => (a.uuid || a.id).toLowerCase().includes(q) || (a.displayName || '').toLowerCase().includes(q));
    const sorted = [...base];
    if (sortBy === 'resourceRowCount') {
      sorted.sort((a, b) => b.resourceRowCount - a.resourceRowCount);
    } else if (sortBy === 'lastActiveDay') {
      // Never-used accounts sort last, not first - "most recently active" is
      // the useful ordering here, and "never" isn't recent.
      sorted.sort((a, b) => {
        if (!a.lastActiveDay && !b.lastActiveDay) return 0;
        if (!a.lastActiveDay) return 1;
        if (!b.lastActiveDay) return -1;
        return b.lastActiveDay.localeCompare(a.lastActiveDay);
      });
    } else {
      sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }
    return sorted;
  }, [accounts, search, sortBy]);

  const growthSeries = useMemo(() => buildGrowthSeries(accounts, 30), [accounts]);
  const recentCount = useMemo(() => accounts.filter(isRecentlyRegistered).length, [accounts]);

  // Health summary - counts over ALL accounts, not just the filtered view,
  // so it reads as a stable overview regardless of what's currently searched.
  const summary = useMemo(() => ({
    active: accounts.filter((a) => !a.disabled).length,
    disabled: accounts.filter((a) => a.disabled).length,
    neverUsed: accounts.filter((a) => !a.lastActiveDay).length,
    abandoned: accounts.filter(isAbandoned).length,
    overQuota: accounts.filter((a) => isOverQuota(a, quotaThreshold)).length,
  }), [accounts, quotaThreshold]);

  const loadAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/accounts`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to load accounts');
      const data = await res.json();
      setAccounts(data.accounts || []);
      setServerToday(typeof data.today === 'string' ? data.today : null);
    } catch {
      toast.error('Failed to load accounts');
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  const [maintenance, setMaintenance] = useState<MaintenanceState | null>(null);
  const [loadingMaintenance, setLoadingMaintenance] = useState(true);
  const [vacuumBusy, setVacuumBusy] = useState(false);
  const [savingMaintenanceSetting, setSavingMaintenanceSetting] = useState(false);

  const loadMaintenance = useCallback(async () => {
    setLoadingMaintenance(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/db-maintenance`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      setMaintenance(data);
    } catch {
      // Best-effort - the card just renders nothing (see !maintenance?.supported below)
    } finally {
      setLoadingMaintenance(false);
    }
  }, []);

  const updateMaintenanceSetting = async (patch: { vacuumEnabled?: boolean }) => {
    setSavingMaintenanceSetting(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/db-maintenance`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.message || 'Failed to save');
      await loadMaintenance();
    } catch (e: any) {
      toast.error(e?.message || 'Failed to save setting');
    } finally {
      setSavingMaintenanceSetting(false);
    }
  };

  const handleRunVacuum = async () => {
    setVacuumBusy(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/db-maintenance/vacuum`, { method: 'POST', credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.message || 'VACUUM failed');
      toast.success('Database compacted', { line: 'Disk space reclaimed.' });
      await loadMaintenance();
    } catch (e: any) {
      toast.error(e?.message || 'VACUUM failed');
    } finally {
      setVacuumBusy(false);
    }
  };

  useEffect(() => {
    fetch(`${API_BASE}/superadmin/session`, { credentials: 'include' })
      .then((res) => {
        setSignedIn(res.ok);
        if (res.ok) { loadAccounts(); loadMaintenance(); }
      })
      .catch(() => setSignedIn(false));
  }, [loadAccounts, loadMaintenance]);

  // Lazy-loaded on first expand, not on page load - this is a secondary,
  // occasionally-checked view, no reason to pay for it on every visit.
  const loadAuditLog = useCallback(async () => {
    setLoadingAuditLog(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/audit-log`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to load audit log');
      const data = await res.json();
      setAuditLog(data.entries || []);
    } catch {
      toast.error('Failed to load audit log');
    } finally {
      setLoadingAuditLog(false);
    }
  }, []);

  const toggleAuditLog = () => {
    const next = !showAuditLog;
    setShowAuditLog(next);
    if (next && auditLog.length === 0) loadAuditLog();
  };

  const handleLogin = async () => {
    if (!password.trim()) return;
    setSigningIn(true);
    try {
      const res = await fetch(`${API_BASE}/superadmin/login`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || 'Login failed');
      }
      setSignedIn(true);
      setPassword('');
      loadAccounts();
    } catch (e: any) {
      toast.error(e.message || 'Login failed');
    } finally {
      setSigningIn(false);
    }
  };

  const handleLogout = async () => {
    await fetch(`${API_BASE}/superadmin/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
    setSignedIn(false);
    setAccounts([]);
  };

  const handleToggleDisabled = async (account: SuperAdminAccount, confirmed = false) => {
    setBusyId(account.id);
    try {
      const url = `${API_BASE}/superadmin/accounts/${account.id}/${account.disabled ? 'enable' : 'disable'}${confirmed ? '?confirm=true' : ''}`;
      const res = await fetch(url, { method: 'POST', credentials: 'include' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.requiresConfirmation) {
          if (window.confirm(data.message || 'This is the last enabled account. Disable it anyway?')) {
            return await handleToggleDisabled(account, true);
          }
          return;
        }
        throw new Error(data.message || 'Failed');
      }
      setAccounts((prev) => prev.map((a) => (a.id === account.id ? { ...a, disabled: !a.disabled } : a)));
      toast.success(account.disabled ? 'Account re-enabled' : 'Account disabled');
    } catch (e: any) {
      toast.error(e.message || 'Failed to update account');
    } finally {
      setBusyId(null);
    }
  };

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const selectAbandoned = () => {
    setSelectedIds(new Set(filteredAccounts.filter(isAbandoned).map((a) => a.id)));
  };

  const selectOverQuota = () => {
    setSelectedIds(new Set(filteredAccounts.filter((a) => isOverQuota(a, quotaThreshold)).map((a) => a.id)));
  };

  const handleBulkToggleDisabled = async (disable: boolean, confirmed = false) => {
    if (selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      const ids = Array.from(selectedIds);
      const url = `${API_BASE}/superadmin/accounts/bulk-${disable ? 'disable' : 'enable'}${confirmed ? '?confirm=true' : ''}`;
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.requiresConfirmation) {
          if (window.confirm(data.message || 'This would disable every enabled account. Proceed anyway?')) {
            return await handleBulkToggleDisabled(disable, true);
          }
          return;
        }
        throw new Error(data.message || 'Failed');
      }
      setAccounts((prev) => prev.map((a) => (selectedIds.has(a.id) ? { ...a, disabled: disable } : a)));
      toast.success(`${ids.length} account${ids.length !== 1 ? 's' : ''} ${disable ? 'disabled' : 're-enabled'}`);
      setSelectedIds(new Set());
    } catch (e: any) {
      toast.error(e.message || 'Bulk update failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkDelete = async () => {
    if (selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      const ids = Array.from(selectedIds);
      const res = await fetch(`${API_BASE}/superadmin/accounts/bulk-delete`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      setAccounts((prev) => prev.filter((a) => !selectedIds.has(a.id) || data.failed?.includes(a.id)));
      const failedCount = data.failed?.length || 0;
      if (failedCount > 0 && data.deleted > 0) {
        toast.warning(`Deleted ${data.deleted} of ${data.deleted + failedCount} accounts`, { line: `${failedCount} couldn’t be deleted.` });
      } else if (failedCount > 0) {
        toast.error(`${failedCount} account${failedCount !== 1 ? 's' : ''} couldn’t be deleted`);
      } else if (data.deleted > 0) {
        toast.success(`${data.deleted} account${data.deleted !== 1 ? 's' : ''} deleted`);
      }
      setSelectedIds(new Set());
      setConfirmBulkDelete(false);
    } catch {
      toast.error('Bulk delete failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const dbNote = useDbUpdateNote(signedIn === true);
  const [showBroadcast, setShowBroadcast] = useState(false);
  const [broadcastTitle, setBroadcastTitle] = useState('');
  const [broadcastBody, setBroadcastBody] = useState('');
  const [broadcastTarget, setBroadcastTarget] = useState<'all' | 'selected'>('all');
  const [broadcasting, setBroadcasting] = useState(false);

  const handleBroadcast = async () => {
    const title = broadcastTitle.trim();
    if (!title || broadcasting) return;
    setBroadcasting(true);
    try {
      const body: { title: string; body: string; all?: boolean; ids?: string[] } = { title, body: broadcastBody.trim() };
      if (broadcastTarget === 'selected' && selectedIds.size > 0) {
        body.ids = Array.from(selectedIds);
      } else {
        body.all = true;
      }
      const res = await fetch(`${API_BASE}/superadmin/accounts/broadcast`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.message || 'Failed to send');
      toast.success(`Notified ${data.notified} account${data.notified !== 1 ? 's' : ''}`);
      setShowBroadcast(false);
      setBroadcastTitle('');
      setBroadcastBody('');
    } catch (e: any) {
      toast.error(e?.message || 'Broadcast failed');
    } finally {
      setBroadcasting(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setBusyId(confirmDelete.id);
    try {
      const res = await fetch(`${API_BASE}/superadmin/accounts/${confirmDelete.id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed');
      setAccounts((prev) => prev.filter((a) => a.id !== confirmDelete.id));
      toast.success('Account deleted');
      setConfirmDelete(null);
    } catch {
      toast.error('Failed to delete account');
    } finally {
      setBusyId(null);
    }
  };

  if (signedIn === null) {
    return <div className="min-h-screen flex items-center justify-center text-sm text-muted">Loading…</div>;
  }

  if (!signedIn) {
    return (
      <PubFrame>
        <PubLogo sub="Operator access only — not a tenant account login." />
        <PubCard>
          <PubHeading title="Superadmin" />
          <div className="space-y-3">
            <Input
              type="password"
              placeholder="Operator password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleLogin(); }}
              autoFocus
            />
            <Button variant="primary" className="w-full" onClick={handleLogin} isLoading={signingIn}>
              Sign in
            </Button>
          </div>
        </PubCard>
      </PubFrame>
    );
  }

  // The one status an account shows, in words.
  const accountStatus = (a: SuperAdminAccount): { tone: V2Tone; words: string } => {
    if (a.disabled) return { tone: 'off', words: 'Switched off' };
    if (isOverQuota(a, quotaThreshold)) return { tone: 'bad', words: 'Over quota' };
    if (isAbandoned(a)) return { tone: 'warn', words: 'Empty, never used' };
    if (isRecentlyRegistered(a)) return { tone: 'live', words: 'New' };
    if (!a.lastActiveDay) return { tone: 'warn', words: 'Never used' };
    return { tone: 'live', words: 'Active' };
  };

  const headMore: V2MenuItem[] = [
    { label: 'Refresh', onClick: loadAccounts, disabled: loadingAccounts },
    ...(summary.abandoned > 0 ? [{ label: `Select ${summary.abandoned} abandoned`, onClick: selectAbandoned }] : []),
    ...(summary.overQuota > 0 ? [{ label: `Select ${summary.overQuota} over quota`, onClick: selectOverQuota }] : []),
  ];

  const headFacts = [
    `${accounts.length} registered account${accounts.length !== 1 ? 's' : ''}`,
    recentCount > 0 ? `${recentCount} new in 48 h` : null,
    summary.overQuota > 0 ? `${summary.overQuota} over the ${quotaThreshold}-record quota` : null,
  ].filter(Boolean).join(' · ');

  return (
    <PubFrame wide>
      <div>
        <V2DetailHead
          lead={(
            <span className="w-12 h-12 rounded-2xl flex items-center justify-center" style={{ background: 'var(--color-primary)' }}>
              <SlickSyncLogo className="w-8 h-8" />
            </span>
          )}
          title="Superadmin"
          facts={headFacts}
          actions={(
            <>
              {accounts.length > 0 && (
                <V2Button
                  primary
                  onClick={() => { setBroadcastTarget(selectedIds.size > 0 ? 'selected' : 'all'); setShowBroadcast(true); }}
                >
                  Broadcast
                </V2Button>
              )}
              <V2Button onClick={handleLogout}>Sign out</V2Button>
            </>
          )}
          more={headMore}
          notice={dbNote ? <DbUpdateWarning note={dbNote} /> : undefined}
        />

        {/* Counts only, same privacy boundary as everything else on this
            page (nothing from inside a tenant's own data). */}
        {accounts.length > 0 && (
          <V2Numbers
            items={[
              { label: 'Growth (30 days)', value: <GrowthSparkline series={growthSeries} /> },
              { label: 'Active', value: summary.active },
              { label: 'New (48 h)', value: recentCount },
              { label: 'Switched off', value: summary.disabled },
              { label: 'Never used', value: summary.neverUsed },
            ]}
          />
        )}

        <div className="flex items-center gap-3 mt-4 mb-3 flex-wrap">
          {accounts.length > 0 && (
            <SelectAllCheckbox
              totalCount={filteredAccounts.length}
              selectedCount={selectedIds.size}
              onSelectAll={() => setSelectedIds(new Set(filteredAccounts.map((a) => a.id)))}
              onDeselectAll={() => setSelectedIds(new Set())}
            />
          )}
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <MagnifyingGlassIcon className="w-4 h-4 text-subtle absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Find an account"
              aria-label="Find an account"
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-surface-hover text-default text-sm border border-transparent focus:border-primary focus:outline-none"
            />
          </div>
          {search && (
            <span className="text-xs text-subtle">{filteredAccounts.length} of {accounts.length}</span>
          )}
          <div className="flex items-center gap-1.5 text-xs text-muted" title="An account at or above this many records (users, groups, addons, catalogs, Vault entries - watch history isn't counted) is flagged as over quota - saved on this device only">
            <span>Quota</span>
            <input
              type="number"
              min={0}
              step={50}
              value={quotaThreshold}
              onChange={(e) => updateQuotaThreshold(Math.max(0, parseInt(e.target.value, 10) || 0))}
              className="w-20 py-1.5 px-2 rounded-lg bg-surface-hover text-default text-xs border border-transparent focus:border-primary focus:outline-none"
            />
          </div>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortKey)}
            aria-label="Sort accounts"
            className="py-2 px-3 rounded-xl bg-surface-hover text-default text-sm border border-transparent focus:border-primary focus:outline-none"
          >
            <option value="createdAt">Newest first</option>
            <option value="lastActiveDay">Most recently active</option>
            <option value="resourceRowCount">Heaviest usage first</option>
          </select>
        </div>

        <div className="v2-list">
          {accounts.length === 0 && !loadingAccounts ? (
            <p className="text-sm text-muted p-6 text-center">No accounts registered yet.</p>
          ) : filteredAccounts.length === 0 ? (
            <p className="text-sm text-muted p-6 text-center">No accounts match &quot;{search}&quot;.</p>
          ) : (
            filteredAccounts.map((a) => {
              const st = accountStatus(a);
              return (
                <div
                  key={a.id}
                  className="v2-row"
                  style={selectedIds.has(a.id) ? { background: 'var(--color-primary-muted)' } : undefined}
                >
                  <SelectionCheckbox checked={selectedIds.has(a.id)} onChange={() => toggleSelect(a.id)} visible={selectedIds.has(a.id)} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {a.displayName ? (
                        <>
                          <span className="text-sm font-semibold text-default truncate" title="Set by the account holder in their own Settings">{a.displayName}</span>
                          <span className="text-xs text-subtle font-mono truncate">{a.uuid || a.id}</span>
                        </>
                      ) : (
                        <span className="text-sm font-mono font-semibold text-default truncate">{a.uuid || a.id}</span>
                      )}
                    </div>
                    <p className="text-xs text-muted mt-0.5">
                      {plural(a.userCount, 'user', 'users')} · {plural(a.groupCount, 'group', 'groups')} · {plural(a.addonCount, 'addon', 'addons')} · {plural(a.catalogCount, 'catalog', 'catalogs')} · {plural(a.vaultCount, 'Vault entry', 'Vault entries')}
                      <span className="text-subtle" title="Users, groups, addons, catalogs and Vault entries added up - what the quota measures. Watch history isn't counted."> · {plural(a.resourceRowCount, 'record', 'records')}</span>
                    </p>
                    <p className="text-xs text-subtle mt-0.5">
                      Registered {new Date(a.createdAt).toLocaleDateString()} · {a.lastActiveDay ? `Last used ${lastUsedWords(a.lastActiveDay, serverToday)}` : 'Never used'}
                    </p>
                    {/* Phones: the status goes under the text, so the text has the row's width. */}
                    <div className="sm:hidden mt-1"><V2Status tone={st.tone}>{st.words}</V2Status></div>
                  </div>
                  <span className="hidden sm:inline-flex"><V2Status tone={st.tone}>{st.words}</V2Status></span>
                  <V2MoreMenu
                    label="Account actions"
                    items={[
                      { label: 'Notify', onClick: () => { setSelectedIds(new Set([a.id])); setBroadcastTarget('selected'); setShowBroadcast(true); } },
                      { label: a.disabled ? 'Switch on' : 'Switch off', onClick: () => handleToggleDisabled(a), disabled: busyId === a.id },
                      { label: 'Delete', danger: true, onClick: () => setConfirmDelete(a) },
                    ]}
                  />
                </div>
              );
            })
          )}
        </div>

        {!loadingMaintenance && maintenance?.supported && maintenance.settings && (
          <div className="mt-6">
            <h2 className="text-[15px] font-semibold mb-0.5" style={{ color: 'var(--color-text)' }}>Database</h2>
            <p className="text-xs text-muted mb-2.5">One shared file for every account.</p>
            <div className="v2-list">
              <div className="v2-row">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-default">Weekly clean-up</p>
                  <p className="text-xs text-muted">
                    Shrinks the database once a week; no data is touched. Off by default.
                    {maintenance.settings.lastVacuumAt && ` Last ran ${new Date(maintenance.settings.lastVacuumAt).toLocaleString()}.`}
                  </p>
                </div>
                <ToggleSwitch
                  checked={maintenance.settings.vacuumEnabled}
                  onChange={() => updateMaintenanceSetting({ vacuumEnabled: !maintenance!.settings!.vacuumEnabled })}
                  disabled={savingMaintenanceSetting}
                />
              </div>
              <div className="v2-row">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-default">Clean up now</p>
                  <p className="text-xs text-muted">Takes a minute; nothing is lost.</p>
                </div>
                <Button variant="ghost" size="sm" onClick={handleRunVacuum} isLoading={vacuumBusy}>Run now</Button>
              </div>
            </div>
          </div>
        )}

        <AlertsSection />
        <PanelSigninsSection />

        {/* Operator action trail - who got disabled/enabled/deleted and
            when. Collapsed by default and lazy-loaded, same reasoning as
            above. Never shows anything from inside a tenant's own data. */}
        <div className="mt-6">
          <button
            type="button"
            onClick={toggleAuditLog}
            className="text-sm font-medium text-muted hover:text-default transition-colors"
          >
            {showAuditLog ? '▾' : '▸'} Audit log
          </button>
          {showAuditLog && (
            <Card padding="none" className="mt-2">
              {loadingAuditLog ? (
                <p className="text-sm text-muted p-6 text-center">Loading...</p>
              ) : auditLog.length === 0 ? (
                <p className="text-sm text-muted p-6 text-center">No operator actions recorded yet.</p>
              ) : (
                <div className="divide-y divide-default">
                  {auditLog.map((e) => (
                    <div key={e.id} className="flex items-center justify-between gap-4 p-3 text-sm">
                      <div className="min-w-0">
                        <span className="font-mono text-default truncate">{e.targetAccountUuid || e.targetAccountId}</span>
                        <span className="text-muted"> — {e.action}</span>
                        {e.bulk && <Badge variant="muted" size="sm" className="ml-2">Bulk</Badge>}
                      </div>
                      <span className="text-xs text-subtle shrink-0">{new Date(e.createdAt).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>
      </div>

      {/* Floating bulk-action bar - same pattern used across the rest of the
          app's own bulk-select flows. */}
      {selectedIds.size > 0 && (
        <div className="fixed bottom-8 left-1/2 -translate-x-1/2 z-50">
          <div className="flex items-center gap-4 px-6 py-4 rounded-2xl shadow-2xl bg-surface border border-default backdrop-blur-xl">
            <div className="flex items-center gap-2 pr-4 border-r border-default">
              <div className="w-8 h-8 rounded-lg bg-primary-muted flex items-center justify-center">
                <span className="text-sm font-bold text-primary">{selectedIds.size}</span>
              </div>
              <span className="text-sm text-muted">selected</span>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => { setBroadcastTarget('selected'); setShowBroadcast(true); }}>
                Notify
              </Button>
              <Button variant="secondary" size="sm" onClick={() => handleBulkToggleDisabled(true)} isLoading={bulkBusy}>
                Disable
              </Button>
              <Button variant="secondary" size="sm" onClick={() => handleBulkToggleDisabled(false)} isLoading={bulkBusy}>
                Enable
              </Button>
              <Button variant="danger" size="sm" onClick={() => setConfirmBulkDelete(true)} isLoading={bulkBusy}>
                Delete
              </Button>
            </div>
            <button onClick={() => setSelectedIds(new Set())} className="p-2 rounded-lg text-muted hover:bg-surface-hover transition-colors">
              <XMarkIcon className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <Card padding="lg" className="w-full max-w-sm">
            <h3 className="text-base font-semibold text-default mb-2">Delete this account?</h3>
            <p className="text-sm text-muted mb-4">
              Permanently deletes <span className="font-mono text-default">{confirmDelete.uuid || confirmDelete.id}</span> and everything in it — users, groups, addons, watch history, Vault entries. This cannot be undone.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button variant="danger" size="sm" onClick={handleDelete} isLoading={busyId === confirmDelete.id}>Delete permanently</Button>
            </div>
          </Card>
        </div>
      )}

      {showBroadcast && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <Card padding="lg" className="w-full max-w-md">
            <h3 className="text-base font-semibold text-default mb-1">Broadcast announcement</h3>
            <p className="text-xs text-muted mb-4">
              Sends a bell notification, plus a push alert to any subscribed device, to the targeted accounts - the same delivery pipeline every other notification here uses.
            </p>
            {selectedIds.size > 0 && (
              <div className="flex items-center gap-2 mb-3 p-1 rounded-lg bg-surface-hover">
                <button
                  type="button"
                  onClick={() => setBroadcastTarget('all')}
                  className={`flex-1 py-1.5 rounded-md text-xs font-medium transition-colors ${broadcastTarget === 'all' ? 'bg-primary-solid text-white' : 'text-muted'}`}
                >
                  All accounts ({accounts.filter((a) => !a.disabled).length})
                </button>
                <button
                  type="button"
                  onClick={() => setBroadcastTarget('selected')}
                  className={`flex-1 py-1.5 rounded-md text-xs font-medium transition-colors ${broadcastTarget === 'selected' ? 'bg-primary-solid text-white' : 'text-muted'}`}
                >
                  Selected only ({selectedIds.size})
                </button>
              </div>
            )}
            <div className="space-y-3">
              <Input
                placeholder="Title (e.g. Maintenance window tonight)"
                value={broadcastTitle}
                onChange={(e) => setBroadcastTitle(e.target.value.slice(0, 120))}
                autoFocus
              />
              <textarea
                placeholder="Message (optional)"
                value={broadcastBody}
                onChange={(e) => setBroadcastBody(e.target.value.slice(0, 500))}
                rows={4}
                className="w-full px-3 py-2 rounded-lg bg-surface-hover text-default text-sm border border-transparent focus:border-primary focus:outline-none resize-none"
              />
            </div>
            <div className="flex justify-end gap-2 mt-4">
              <Button variant="ghost" size="sm" onClick={() => setShowBroadcast(false)}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={handleBroadcast} isLoading={broadcasting} disabled={!broadcastTitle.trim()}>
                Send
              </Button>
            </div>
          </Card>
        </div>
      )}

      <ConfirmModal
        isOpen={confirmBulkDelete}
        onClose={() => setConfirmBulkDelete(false)}
        onConfirm={handleBulkDelete}
        title="Delete accounts"
        description={`Permanently delete ${selectedIds.size} account${selectedIds.size !== 1 ? 's' : ''} and everything in them — users, groups, addons, watch history, Vault entries. This cannot be undone.`}
        confirmText={bulkBusy ? 'Deleting...' : 'Delete permanently'}
        variant="danger"
        isLoading={bulkBusy}
      />

    </PubFrame>
  );
}
