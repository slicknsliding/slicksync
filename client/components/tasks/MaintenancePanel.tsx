'use client';

import { useEffect, useState, type ReactNode, type InputHTMLAttributes } from 'react';
import { Button, Card, ToggleSwitch, PasswordToggleButton } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { api, BackupTargets, DataBackupSettings, DbMaintenanceSettings, UpdateCapability, type SyncSettings } from '@/lib/api';
import { TrashPanel } from './TrashPanel';
import { BackgroundJobs } from '@/components/settings/BackgroundJobs';
import { CheckCircleIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';

// Everything that keeps an instance healthy without anyone watching it:
// where backups go besides this box, what the database does to look after
// itself, and applying an update. Grouped in one panel on the Tasks page
// because they're the same job - and because none of them are things
// anyone wants a dashboard for; they're set once and then forgotten.
//
// Every destructive capability here is off by default and says plainly
// what it does. Nothing in this panel is required for SlickSync to work.

function relative(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  const days = Math.floor(diff / 86400000);
  if (days > 0) return `${days}d ago`;
  const hours = Math.floor(diff / 3600000);
  if (hours > 0) return `${hours}h ago`;
  return 'just now';
}

/** The zone the update hour is read in: "America/New_York" → "New York time", UTC → "UTC", none (the server clock) → ''. */
function zoneLabel(zone: string | null | undefined): string {
  if (!zone) return '';
  if (/^(Etc\/)?(UTC|GMT|UCT|Universal|Zulu)$/i.test(zone)) return 'UTC';
  const last = zone.split('/').pop() || zone;
  return `${last.replace(/_/g, ' ')} time`;
}

/** When the next nightly look is: "tonight at 04:00", "today at 14:00" or "tomorrow at 14:00", the hour read in that zone. */
function nextLook(hour: number, zone: string | null | undefined, now = new Date()): string {
  let current = now.getHours();
  if (zone) {
    try {
      current = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(now)) % 24;
    } catch { /* a zone this browser does not know: its own clock */ }
  }
  const at = `at ${String(hour).padStart(2, '0')}:00`;
  if (hour < 6) return `tonight ${at}`;
  if (hour > current) return `${hour >= 18 ? 'tonight' : 'today'} ${at}`;
  return `tomorrow ${at}`;
}

const isPublicInstance = (process.env.NEXT_PUBLIC_INSTANCE_TYPE || 'private') === 'public';

const inputClass = 'w-full px-3 py-2 rounded-lg text-sm border border-transparent focus:border-primary focus:outline-none';
const inputStyle = { background: 'var(--color-surface-hover)', color: 'var(--color-text)' } as const;

// A hidden field with the eye to show what is in it.
function SecretInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input {...props} type={visible ? 'text' : 'password'} className={`${inputClass} pr-10`} style={inputStyle} />
      <PasswordToggleButton visible={visible} onToggle={() => setVisible((v) => !v)} size="sm" />
    </div>
  );
}

export function MaintenancePanel() {
  // History Doctor - scan is read-only; repair re-scans server-side (see
  // utils/historyDoctor.js) rather than trusting ids from this page.
  const [historyScan, setHistoryScan] = useState<Awaited<ReturnType<typeof api.scanHistory>> | null>(null);
  const [scanningHistory, setScanningHistory] = useState(false);
  const [repairingHistory, setRepairingHistory] = useState(false);
  const runHistoryScan = async () => {
    setScanningHistory(true);
    try {
      setHistoryScan(await api.scanHistory());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'History scan failed');
    } finally {
      setScanningHistory(false);
    }
  };
  const runHistoryRepair = async () => {
    setRepairingHistory(true);
    try {
      const res = await api.repairHistory();
      toast.success(`Removed ${res.removed} bad record${res.removed === 1 ? '' : 's'}`);
      setHistoryScan(await api.scanHistory());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'History repair failed');
    } finally {
      setRepairingHistory(false);
    }
  };

  const [targets, setTargets] = useState<BackupTargets | null>(null);
  const [dataBackup, setDataBackup] = useState<DataBackupSettings | null>(null);
  const [maint, setMaint] = useState<DbMaintenanceSettings | null>(null);
  const [capability, setCapability] = useState<UpdateCapability | null>(null);
  const [autoUpdateEnabled, setAutoUpdateEnabled] = useState(false);
  const [autoUpdateHour, setAutoUpdateHour] = useState(4);
  const [autoUpdateZone, setAutoUpdateZone] = useState<string | null>(null);
  const [autoUpdateStatus, setAutoUpdateStatus] = useState<SyncSettings['autoUpdateStatus']>(null);
  const [autoRestartEnabled, setAutoRestartEnabled] = useState(true);
  const saveAutoRestart = async (enabled: boolean) => {
    setAutoRestartEnabled(enabled);
    try {
      await api.updateSyncSettings({ autoRestartEnabled: enabled });
      toast.success(enabled ? 'Restarts itself if it freezes' : 'Will not restart itself');
    } catch (e) {
      setAutoRestartEnabled(!enabled);
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    }
  };
  const saveAutoUpdate = async (enabled: boolean, hour: number) => {
    setAutoUpdateEnabled(enabled);
    setAutoUpdateHour(hour);
    try {
      await api.updateSyncSettings({ autoUpdateEnabled: enabled, autoUpdateHour: hour });
      if (enabled) toast.success('Automatic updates on', { line: `Daily at ${String(hour).padStart(2, '0')}:00.` });
      else toast.success('Automatic updates off');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    }
  };
  const [busy, setBusy] = useState<string | null>(null);
  // The freeze watchdog lives in the container's start script, so the switch
  // means something only on a private instance (public saves per account).
  const restartRow = isPublicInstance ? null : (
    <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-surface-hover">
      <div className="min-w-0">
        <p className="text-sm font-medium text-default">Restart itself if it freezes</p>
        <p className="text-xs text-muted mt-0.5">
          If the health check keeps failing for about five minutes, or the app stops, SlickSync restarts itself
          and leaves a note in the bell. It waits during updates.
        </p>
      </div>
      <ToggleSwitch
        checked={autoRestartEnabled}
        onChange={() => saveAutoRestart(!autoRestartEnabled)}
        title="Toggle restarting when frozen"
      />
    </div>
  );

  useEffect(() => {
    // A shared install shows none of the sections these fill in.
    if (isPublicInstance) return;
    const id = setTimeout(() => {
      api.getBackupTargets().then(setTargets).catch(() => setTargets(null));
      api.getDataBackup().then(setDataBackup).catch(() => setDataBackup(null));
      api.getDbMaintenance().then(setMaint).catch(() => setMaint(null));
      api.getUpdateCapability().then(setCapability).catch(() => setCapability(null));
      api.getSyncSettings().then((ss) => {
        setAutoUpdateEnabled(ss.autoUpdateEnabled === true);
        if (Number.isInteger(ss.autoUpdateHour)) setAutoUpdateHour(ss.autoUpdateHour as number);
        setAutoUpdateZone(ss.autoUpdateTimezone || null);
        setAutoUpdateStatus(ss.autoUpdateStatus || null);
        setAutoRestartEnabled(ss.autoRestartEnabled !== false);
      }).catch(() => {});
    }, 0);
    return () => clearTimeout(id);
  }, []);

  const saveTargets = async (patch: Partial<BackupTargets>) => {
    setBusy('targets');
    try {
      setTargets(await api.saveBackupTargets(patch));
      toast.success('Backup target saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setBusy(null);
    }
  };

  const saveDataBackup = async (patch: Partial<DataBackupSettings>) => {
    try {
      const next = await api.saveDataBackup(patch);
      setDataBackup((prev) => ({ ...next, snapshots: prev?.snapshots, available: prev?.available, hasPassphrase: prev?.hasPassphrase }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    }
  };

  const runDataBackup = async () => {
    setBusy('dataBackup');
    try {
      const r = await api.runDataBackup();
      const mb = (r.sizeBytes / 1048576).toFixed(1);
      const details = [`${mb}MB`, r.encrypted ? 'encrypted' : '', r.verified === true ? 'verified readable' : ''].filter(Boolean).join(', ');
      if (r.verified === false) toast.warning('Snapshot written, but it failed verification', { line: `${details}.` });
      else toast.success('Snapshot written', { line: `${details}.` });
      if (r.upload?.skipped) toast.warning('Off-site copy skipped', { line: r.upload.skipped });
      setDataBackup(await api.getDataBackup());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Snapshot failed');
    } finally {
      setBusy(null);
    }
  };

  const deleteSnapshot = async (filename: string) => {
    try {
      await api.deleteDataSnapshot(filename);
      setDataBackup(await api.getDataBackup());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Delete failed');
    }
  };

  const runAction = async (action: 'integrity' | 'vacuum' | 'prune' | 'pruneNotifications') => {
    setBusy(action);
    try {
      const result = await api.runDbMaintenance(action);
      if (action === 'integrity') {
        const ok = (result as { ok?: boolean }).ok;
        if (ok) toast.success('Database checked', { line: 'No problems found.' });
        else toast.error('Integrity check found problems', { line: 'Restore from a backup.' });
      } else if (action === 'prune') {
        const r = result as { healthHistoryDeleted?: number; automationRunsDeleted?: number };
        const pruned = (r.healthHistoryDeleted || 0) + (r.automationRunsDeleted || 0);
        toast.success('Old logs pruned', { line: `${pruned} row${pruned === 1 ? '' : 's'} removed.` });
      } else if (action === 'pruneNotifications') {
        const r = result as { notificationsDeleted?: number; days?: number };
        const cleared = r.notificationsDeleted || 0;
        toast.success('Old notifications cleared', { line: `${cleared} read notification${cleared === 1 ? '' : 's'} older than ${r.days} days.` });
      } else {
        toast.success('Database compacted');
      }
      setMaint(await api.getDbMaintenance());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  };

  const toggleMaint = async (key: 'vacuumEnabled' | 'integrityCheckEnabled' | 'pruneLogsEnabled' | 'pruneNotificationsEnabled', value: boolean) => {
    try {
      setMaint(await api.saveDbMaintenance({ [key]: value }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    }
  };

  const saveNotifDays = async (raw: string) => {
    const days = Math.round(Number(raw));
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      toast.error('Days must be between 1 and 365');
      return;
    }
    if (days === maint?.pruneNotificationsDays) return;
    try {
      setMaint(await api.saveDbMaintenance({ pruneNotificationsDays: days }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to save');
    }
  };

  return (
    <div className="space-y-5">
      {/* --- History Doctor --- */}
      <Card padding="lg">
        <h3 className="text-base font-semibold text-default mb-1">Watch history check</h3>
        <p className="text-xs text-muted mb-4">
          Looks for watch records that are provably wrong - duplicates copied between providers, or rows belonging to a user that no longer exists. Scanning never changes anything.
        </p>
        <div className="flex flex-wrap gap-2 items-center">
          <Button variant="secondary" size="sm" onClick={runHistoryScan} isLoading={scanningHistory}>
            {historyScan ? 'Scan again' : 'Scan history'}
          </Button>
          {historyScan && historyScan.counts.total > 0 && (
            <Button variant="primary" size="sm" onClick={runHistoryRepair} isLoading={repairingHistory}>
              Fix {historyScan.counts.total} issue{historyScan.counts.total === 1 ? '' : 's'}
            </Button>
          )}
        </div>

        {historyScan && (
          <div className="mt-3">
            {historyScan.counts.total === 0 ? (
              <p className="text-sm text-muted">No problems found - watch history looks clean.</p>
            ) : (
              <>
                <p className="text-sm text-default mb-2">
                  Found {historyScan.counts.total}: {historyScan.counts.cross_provider_duplicate} duplicate{historyScan.counts.cross_provider_duplicate === 1 ? '' : 's'}, {historyScan.counts.orphaned} orphaned.
                </p>
                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                  {historyScan.findings.slice(0, 50).map((f) => (
                    <div key={f.id} className="p-2.5 rounded-lg" style={{ background: 'var(--color-surface-hover)' }}>
                      <p className="text-sm text-default">{f.summary}</p>
                      <p className="text-xs text-muted mt-0.5">{f.detail}</p>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted mt-2">
                  Fixing deletes only these redundant rows. The original watch record each duplicate was copied from is kept.
                </p>
              </>
            )}
          </div>
        )}
      </Card>


      {/* --- Recently deleted --- */}
      <TrashPanel />

      {/* --- Background jobs (folded) --- */}
      <BackgroundJobs />

      {/* Database upkeep, updates and both kinds of backup are done on the
          server by whoever runs it. On a shared install that is someone else,
          and every one of these could only read "not available". */}
      {!isPublicInstance && (<>
      {/* --- Database upkeep --- */}
      <Card padding="lg">
        <h3 className="text-base font-semibold text-default mb-1">Database upkeep</h3>
        <p className="text-xs text-muted mb-4">
          Runs on its own in the background. Nothing here touches watch history, users, catalogs, or the Vault.
        </p>
        {!maint || maint.available === false ? (
          <p className="text-sm text-muted">Not applicable on this instance.</p>
        ) : (
          <div className="space-y-3">
            <MaintRow
              title="Integrity checks"
              detail={`Read-only - verifies the database file is not corrupted. Last run ${relative(maint.lastIntegrityCheckAt)}${maint.lastIntegrityOk === false ? ' and FAILED' : maint.lastIntegrityOk ? ' - healthy' : ''}.`}
              enabled={maint.integrityCheckEnabled}
              onToggle={(v) => toggleMaint('integrityCheckEnabled', v)}
              onRun={() => runAction('integrity')}
              running={busy === 'integrity'}
              status={maint.lastIntegrityOk === false ? 'bad' : maint.lastIntegrityOk ? 'good' : null}
            />
            <MaintRow
              title="Compact the database"
              detail={`Reclaims space left behind by deletions. Skipped automatically if the disk is too full to do it safely. Last run ${relative(maint.lastVacuumAt)}.`}
              enabled={maint.vacuumEnabled}
              onToggle={(v) => toggleMaint('vacuumEnabled', v)}
              onRun={() => runAction('vacuum')}
              running={busy === 'vacuum'}
            />
            <MaintRow
              title="Trim old logs"
              detail={`Caps addon health-check history and automation run history, which otherwise grow forever. Only those two - never anything a feature reads by date. Last run ${relative(maint.lastPruneAt)}.`}
              enabled={maint.pruneLogsEnabled}
              onToggle={(v) => toggleMaint('pruneLogsEnabled', v)}
              onRun={() => runAction('prune')}
              running={busy === 'prune'}
            />
            <MaintRow
              title="Clear old read notifications"
              detail={`Bell notifications you've already read are cleared once they're older than the cutoff. Unread ones are never touched, no matter how old. Last run ${relative(maint.lastNotificationsPruneAt)}.`}
              enabled={maint.pruneNotificationsEnabled}
              onToggle={(v) => toggleMaint('pruneNotificationsEnabled', v)}
              onRun={() => runAction('pruneNotifications')}
              running={busy === 'pruneNotifications'}
              extra={
                <label className="flex items-center gap-1.5 text-xs text-muted mt-1.5">
                  Older than
                  <input
                    type="number"
                    min={1}
                    max={365}
                    defaultValue={maint.pruneNotificationsDays}
                    onBlur={(e) => saveNotifDays(e.target.value)}
                    className="w-14 px-1.5 py-0.5 rounded text-xs text-center"
                    style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                  />
                  days
                </label>
              }
            />
          </div>
        )}
      </Card>

      {/* --- Updates --- */}
      <Card padding="lg">
        <h3 className="text-base font-semibold text-default mb-1">Applying updates</h3>
        {!capability ? (
          <p className="text-sm text-muted">Checking…</p>
        ) : capability.canSelfUpdate ? (
          <div className="space-y-3">
            <p className="text-xs text-muted">
              This instance can update itself: it backs up first, downloads the new image, then restarts into it.
              A watchdog stays behind for the switch - if the new version fails its health check within two
              minutes, the previous image is restored automatically. The restart takes a few seconds and
              everyone is briefly disconnected.
            </p>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy === 'update'}
              onClick={async () => {
                setBusy('update');
                try {
                  const r = await api.applyUpdate();
                  toast.success(r.note || 'Update started');
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : 'Update failed');
                } finally { setBusy(null); }
              }}
            >
              {busy === 'update' ? 'Updating…' : 'Back up and update now'}
            </Button>
            <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-surface-hover">
              <div className="min-w-0">
                <p className="text-sm font-medium text-default">Update automatically</p>
                <p className="text-xs text-muted mt-0.5">
                  Checks once a day at{' '}
                  <select
                    value={autoUpdateHour}
                    onChange={(e) => saveAutoUpdate(autoUpdateEnabled, Number(e.target.value))}
                    className="inline-block px-1 py-0.5 rounded text-xs"
                    style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                  >
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>
                    ))}
                  </select>
                  {zoneLabel(autoUpdateZone) && <span className="text-default"> {zoneLabel(autoUpdateZone)}</span>}
                  {' '}and applies new releases on its own - backup first, watchdog rollback if the new version fails its health check.
                </p>
              </div>
              <ToggleSwitch
                checked={autoUpdateEnabled}
                onChange={() => saveAutoUpdate(!autoUpdateEnabled, autoUpdateHour)}
                title="Toggle automatic updates"
              />
            </div>
            {(autoUpdateStatus?.line || autoUpdateEnabled) && (
              <p className="text-xs text-muted flex items-center gap-1.5 -mt-1 px-3">
                {autoUpdateStatus?.line && (
                  <span
                    aria-hidden
                    className="w-[7px] h-[7px] rounded-full shrink-0"
                    style={{ background: autoUpdateStatus.kind === 'updated' || autoUpdateStatus.kind === 'upToDate' ? 'var(--color-success, #22c55e)' : 'var(--color-warning, #f59e0b)' }}
                  />
                )}
                <span>
                  {autoUpdateStatus?.line && <span className="text-default">{autoUpdateStatus.line}</span>}
                  {autoUpdateStatus?.kind === 'held' && autoUpdateStatus.heldNights > 0 && ` (${autoUpdateStatus.heldNights} of 3 nights)`}
                  {autoUpdateEnabled && (autoUpdateStatus?.line ? ` · next look ${nextLook(autoUpdateHour, autoUpdateZone)}` : `First look ${nextLook(autoUpdateHour, autoUpdateZone)}`)}
                </span>
              </p>
            )}
            {restartRow}
            <Button
              variant="ghost"
              size="sm"
              disabled={busy === 'rollback'}
              onClick={async () => {
                setBusy('rollback');
                try {
                  const r = await api.rollbackUpdate();
                  toast.success(r.note || 'Rollback started');
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : 'Rollback failed');
                } finally { setBusy(null); }
              }}
            >
              {busy === 'rollback' ? 'Rolling back…' : 'Roll back to the previous version'}
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-muted">{capability.reason || 'Updating from here is not available.'}</p>
            <p className="text-xs text-muted">Update from the host instead:</p>
            <code className="block text-xs font-mono px-3 py-2 rounded-lg" style={{ background: 'var(--color-surface-hover)', color: 'var(--color-text)' }}>
              docker compose pull &amp;&amp; docker compose up -d
            </code>
            <p className="text-[11px] text-subtle">
              Updating in place needs the Docker socket mounted into this container, which grants it full control
              of the host&apos;s Docker - a deliberate trade, so it is never enabled for you.
            </p>
            {restartRow && <div className="pt-1">{restartRow}</div>}
          </div>
        )}
      </Card>
      {/* --- Off-site backups --- */}
      <Card padding="lg">
        <h3 className="text-base font-semibold text-default mb-1">Off-site backups</h3>
        <p className="text-xs text-muted mb-4">
          Scheduled backups are written next to the database they protect. Sending a copy somewhere else is what
          covers losing the whole machine.
        </p>
        {!targets ? (
          <p className="text-sm text-muted">Not available on this instance.</p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-muted mb-1">Destination</label>
                <select
                  value={targets.type}
                  onChange={(e) => saveTargets({ type: e.target.value as BackupTargets['type'] })}
                  className={inputClass}
                  style={inputStyle}
                >
                  <option value="none">Local only</option>
                  <option value="s3">S3 (AWS, B2, R2, MinIO…)</option>
                  <option value="webdav">WebDAV (Nextcloud, rsync.net…)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-muted mb-1">
                  Keep locally <span className="text-subtle">(0 = keep all)</span>
                </label>
                <input
                  type="number"
                  min={0}
                  max={1000}
                  defaultValue={targets.keepLocal}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (n !== targets.keepLocal) saveTargets({ keepLocal: n });
                  }}
                  className={inputClass}
                  style={inputStyle}
                />
              </div>
            </div>

            {targets.type === 's3' && (
              <div className="grid grid-cols-2 gap-3">
                {([
                  ['bucket', 'Bucket'], ['region', 'Region'],
                  ['endpoint', 'Endpoint (blank for AWS)'], ['prefix', 'Path prefix'],
                  ['accessKeyId', 'Access key ID'], ['secretAccessKey', 'Secret access key'],
                ] as Array<[keyof BackupTargets['s3'], string]>).map(([key, label]) => (
                  <div key={key}>
                    <label className="block text-xs font-medium text-muted mb-1">{label}</label>
                    {key === 'secretAccessKey' ? (
                      <SecretInput
                        defaultValue={targets.s3[key]}
                        onBlur={(e) => { if (e.target.value !== targets.s3[key]) saveTargets({ s3: { ...targets.s3, [key]: e.target.value } }); }}
                        spellCheck={false}
                      />
                    ) : (
                      <input
                        type="text"
                        defaultValue={targets.s3[key]}
                        onBlur={(e) => { if (e.target.value !== targets.s3[key]) saveTargets({ s3: { ...targets.s3, [key]: e.target.value } }); }}
                        spellCheck={false}
                        className={inputClass}
                        style={inputStyle}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}

            {targets.type === 'webdav' && (
              <div className="grid grid-cols-2 gap-3">
                {([['url', 'Folder URL'], ['username', 'Username'], ['password', 'Password']] as Array<[keyof BackupTargets['webdav'], string]>).map(([key, label]) => (
                  <div key={key}>
                    <label className="block text-xs font-medium text-muted mb-1">{label}</label>
                    {key === 'password' ? (
                      <SecretInput
                        defaultValue={targets.webdav[key]}
                        onBlur={(e) => { if (e.target.value !== targets.webdav[key]) saveTargets({ webdav: { ...targets.webdav, [key]: e.target.value } }); }}
                        spellCheck={false}
                      />
                    ) : (
                      <input
                        type="text"
                        defaultValue={targets.webdav[key]}
                        onBlur={(e) => { if (e.target.value !== targets.webdav[key]) saveTargets({ webdav: { ...targets.webdav, [key]: e.target.value } }); }}
                        spellCheck={false}
                        className={inputClass}
                        style={inputStyle}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}

            {targets.type !== 'none' && (
              <div>
                <label className="block text-xs font-medium text-muted mb-1">
                  Encryption passphrase <span className="text-subtle">(optional)</span>
                </label>
                <SecretInput
                  defaultValue={targets.encryptPassphrase || ''}
                  placeholder="Leave empty to upload plain JSON"
                  onBlur={(e) => { if (e.target.value !== (targets.encryptPassphrase || '')) saveTargets({ encryptPassphrase: e.target.value }); }}
                  spellCheck={false}
                />
                <p className="text-[11px] text-subtle mt-1">
                  With a passphrase set, uploads are encrypted (.enc) so a leaked bucket leaks nothing - backups
                  carry addon URLs, which often embed API keys. Local backups stay unencrypted, so restores from
                  this box work exactly as before; an .enc file imports through the normal Import with its
                  passphrase. If the passphrase is lost, the remote copies cannot be read - keep it somewhere safe.
                </p>
              </div>
            )}

            {targets.type !== 'none' && (
              <div className="flex items-center justify-between gap-3 pt-1">
                <p className="text-[11px] text-subtle">
                  A failed upload never fails the backup - the local copy is already written, and you get a
                  notification rather than silence.
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy === 'test'}
                  onClick={async () => {
                    setBusy('test');
                    try {
                      const r = await api.testBackupTarget();
                      if (r.ok) toast.success('Target reachable', { line: 'A test file was uploaded.' });
                      else toast.error(r.error || 'Target test failed');
                    } finally { setBusy(null); }
                  }}
                >
                  {busy === 'test' ? 'Testing…' : 'Test target'}
                </Button>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* --- Full-data backups --- */}
      <Card padding="lg">
        <h3 className="text-base font-semibold text-default mb-1">Backups: your data (watch history)</h3>
        <p className="text-xs text-muted mb-4">
          The config backups above deliberately carry no watch history - so every episode anyone has ever watched
          lives in exactly one place: the database file. This lane snapshots that database. Same destination as
          above, different contents: config restores your setup, this restores what everyone actually watched.
        </p>
        {!dataBackup || dataBackup.available === false ? (
          <p className="text-sm text-muted">Not applicable on this instance.</p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-3 p-3 rounded-xl" style={{ background: 'var(--color-surface-hover)' }}>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-default flex items-center gap-1.5">
                  Scheduled snapshots
                  {dataBackup.lastError
                    ? <ExclamationTriangleIcon className="w-4 h-4" style={{ color: 'var(--color-error)' }} />
                    : dataBackup.lastOkAt ? <CheckCircleIcon className="w-4 h-4" style={{ color: 'var(--color-success)' }} /> : null}
                </p>
                <p className="text-xs text-muted mt-0.5">
                  {dataBackup.lastError
                    ? `Last attempt failed: ${dataBackup.lastError}`
                    : `Last snapshot ${relative(dataBackup.lastOkAt)}${dataBackup.lastSizeBytes ? ` (${(dataBackup.lastSizeBytes / 1048576).toFixed(1)}MB)` : ''}${dataBackup.lastVerified === true ? ', verified readable' : ''}.`}
                </p>
                <div className="flex items-center gap-3 mt-2 flex-wrap">
                  <label className="flex items-center gap-1.5 text-xs text-muted">
                    Every
                    <input
                      type="number" min={1} max={30}
                      defaultValue={dataBackup.frequencyDays}
                      onBlur={(e) => { const n = Number(e.target.value); if (n !== dataBackup.frequencyDays) saveDataBackup({ frequencyDays: n }); }}
                      className="w-14 px-1.5 py-0.5 rounded text-xs text-center"
                      style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                    />
                    day(s)
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-muted">
                    Keep
                    <input
                      type="number" min={1} max={100}
                      defaultValue={dataBackup.keepLocal}
                      onBlur={(e) => { const n = Number(e.target.value); if (n !== dataBackup.keepLocal) saveDataBackup({ keepLocal: n }); }}
                      className="w-14 px-1.5 py-0.5 rounded text-xs text-center"
                      style={{ background: 'var(--color-surface)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                    />
                    locally
                  </label>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button variant="ghost" size="sm" onClick={runDataBackup} disabled={busy === 'dataBackup'}>
                  {busy === 'dataBackup' ? 'Working…' : 'Snapshot now'}
                </Button>
                <ToggleSwitch checked={dataBackup.enabled} onChange={() => saveDataBackup({ enabled: !dataBackup.enabled })} />
              </div>
            </div>

            <div className="flex items-start justify-between gap-3 p-3 rounded-xl" style={{ background: 'var(--color-surface-hover)' }}>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-default">Send snapshots off-site too</p>
                <p className="text-xs text-muted mt-0.5">
                  Uses the same S3/WebDAV target as config backups. A snapshot is the whole database, so it only
                  ever leaves this box encrypted:{' '}
                  {dataBackup.hasPassphrase
                    ? 'your encryption passphrase is set, so uploads are allowed.'
                    : 'set an encryption passphrase above first, or uploads are skipped and only local copies are kept.'}
                </p>
              </div>
              <ToggleSwitch checked={dataBackup.offsite} onChange={() => saveDataBackup({ offsite: !dataBackup.offsite })} />
            </div>

            {(dataBackup.snapshots?.length ?? 0) > 0 && (
              <div className="space-y-1.5">
                {dataBackup.snapshots!.slice(0, 6).map((s) => (
                  <div key={s.filename} className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs" style={{ background: 'var(--color-surface-hover)' }}>
                    <span className="min-w-0 truncate text-default">
                      {s.filename}
                      <span className="text-muted"> · {(s.sizeBytes / 1048576).toFixed(1)}MB{s.encrypted ? ' · encrypted' : ''}</span>
                    </span>
                    <span className="flex items-center gap-1 shrink-0">
                      <Button variant="ghost" size="sm" onClick={() => api.downloadDataSnapshot(s.filename).catch(() => toast.error('Download failed'))}>Download</Button>
                      <Button variant="ghost" size="sm" onClick={() => deleteSnapshot(s.filename)}>Delete</Button>
                    </span>
                  </div>
                ))}
              </div>
            )}

            <p className="text-[11px] text-subtle">
              Restoring is deliberately not a button here: swapping the database while the app is holding it open
              is how a restore goes wrong. Download a snapshot, stop the container, and run{' '}
              <code style={{ color: 'var(--color-text)' }}>node scripts/restore-data-snapshot.js &lt;file&gt;</code>{' '}
              (add <code style={{ color: 'var(--color-text)' }}>--passphrase</code> for an encrypted one). It moves
              your current database aside rather than deleting it, so even the restore is reversible.
            </p>
          </div>
        )}
      </Card>
      </>)}

    </div>
  );
}

function MaintRow({ title, detail, enabled, onToggle, onRun, running, status, extra }: {
  title: string;
  detail: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onRun: () => void;
  running: boolean;
  status?: 'good' | 'bad' | null;
  extra?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 p-3 rounded-xl" style={{ background: 'var(--color-surface-hover)' }}>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-default flex items-center gap-1.5">
          {title}
          {status === 'good' && <CheckCircleIcon className="w-4 h-4" style={{ color: 'var(--color-success)' }} />}
          {status === 'bad' && <ExclamationTriangleIcon className="w-4 h-4" style={{ color: 'var(--color-error)' }} />}
        </p>
        <p className="text-xs text-muted mt-0.5">{detail}</p>
        {extra}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <Button variant="ghost" size="sm" onClick={onRun} disabled={running}>
          {running ? 'Running…' : 'Run now'}
        </Button>
        {/* ToggleSwitch's onChange takes no argument - it just signals a
            flip, so the new value is derived here. */}
        <ToggleSwitch checked={enabled} onChange={() => onToggle(!enabled)} />
      </div>
    </div>
  );
}
