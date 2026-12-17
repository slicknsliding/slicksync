'use client';

// The first time push is turned on on a device, a popup under the button asks
// what this device should hear about. Each choice turns a set of the switches
// on the Notifications tab on - the same switches set by hand - and never
// turns one off. The toast says how many it turned on; Undo puts them back.
// "Not now" (or the X, or Back) changes nothing. Asked once per device.

import { useRef } from 'react';
import { AnchoredPopup } from '@/components/user/AnchoredPopup';
import { toast } from '@/components/ui/Toast';

/** The Notifications switches, and which ones count as on when never set. */
const DEFAULT_ON = new Set(['notifyOnConnectionHealth', 'notifyOnCatalogProblems', 'notifyOnCrashReports', 'notifyOnMembership', 'notifyOnYearInReview']);

const BREAKS = [
  'notifyOnConnectionHealth', 'notifyOnAddonHealth', 'notifyOnProxyHealth', 'notifyOnBackup', 'notifyOnVault',
  'notifyOnRecoveryKitStale', 'notifyOnUpdateAvailable', 'notifyOnCatalogProblems', 'notifyOnCrashReports',
] as const;
const WATCHING = [...BREAKS, 'notifyOnActivity', 'notifyOnNewDevice', 'notifyOnInvite', 'notifyOnMembership'] as const;
const EVERYTHING = [...WATCHING, 'notifyOnSync', 'notifyOnMosaic', 'notifyOnYearInReview'] as const;

export type AlertKey = (typeof EVERYTHING)[number];

const SETS: Array<{ id: string; title: string; line: string; toastName: string; keys: readonly AlertKey[]; suggested?: boolean }> = [
  { id: 'breaks', title: 'When something breaks', line: 'Sign-ins, addons, the proxy, backups, the Vault, updates and crash reports.', toastName: 'when something breaks', keys: BREAKS, suggested: true },
  { id: 'watching', title: 'That, plus what people watch', line: 'Also when someone starts watching, a new device signs in, an invite is used or a membership ends.', toastName: 'that, plus what people watch', keys: WATCHING },
  { id: 'everything', title: 'Everything', line: 'Also each sync, the monthly poster mosaic and Year in Review.', toastName: 'everything', keys: EVERYTHING },
];

const ASKED_KEY = 'slicksync-push-alerts-asked';

/** Whether this device was already asked (once per device). */
export function pushAlertsAsked(): boolean {
  try { return localStorage.getItem(ASKED_KEY) === '1'; } catch { return true; }
}
export function markPushAlertsAsked() {
  try { localStorage.setItem(ASKED_KEY, '1'); } catch { /* not remembered: asked again next time */ }
}

const isOn = (settings: Record<string, unknown>, key: AlertKey) => (DEFAULT_ON.has(key) ? settings[key] !== false : settings[key] === true);

/** The switches a set would turn on, given what is on now. Exported for the tests. */
export function switchesToTurnOn(settings: Record<string, unknown>, setId: string): AlertKey[] {
  const set = SETS.find((s) => s.id === setId);
  return set ? set.keys.filter((k) => !isOn(settings, k)) : [];
}

export type PushAlertSetupProps = {
  /** The Notifications settings as they are now. */
  settings: Record<string, unknown>;
  /** Saves several switches at once. */
  saveMany: (patch: Partial<Record<AlertKey, boolean>>) => Promise<void>;
};

export function PushAlertSetupPopup({ anchorRef, settings, saveMany, onClose }: PushAlertSetupProps & {
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const firstRef = useRef<HTMLButtonElement>(null);

  const pick = async (setId: string) => {
    const set = SETS.find((s) => s.id === setId);
    if (!set) return;
    const turnOn = switchesToTurnOn(settings, setId);
    onClose();
    if (turnOn.length === 0) {
      toast.success(`Alerts set: ${set.toastName}`, { line: 'They were already on. None were turned off.' });
      return;
    }
    const on: Partial<Record<AlertKey, boolean>> = Object.fromEntries(turnOn.map((k) => [k, true]));
    const back: Partial<Record<AlertKey, boolean>> = Object.fromEntries(turnOn.map((k) => [k, false]));
    try {
      await saveMany(on);
    } catch {
      return; // the save shows its own error
    }
    toast.success(`Alerts set: ${set.toastName}`, {
      line: `${turnOn.length} more ${turnOn.length === 1 ? 'switch' : 'switches'} turned on below. None were turned off.`,
      actions: [{ label: 'Undo', onClick: () => { saveMany(back).catch(() => {}); } }],
    });
  };

  return (
    <AnchoredPopup anchorRef={anchorRef} onClose={onClose} title="What should this phone hear about?" width={360} remote initialFocusRef={firstRef}>
      <div className="space-y-2">
        {SETS.map((s, i) => (
          <button
            key={s.id}
            ref={i === 0 ? firstRef : undefined}
            type="button"
            onClick={() => pick(s.id)}
            className={`w-full text-left p-3 rounded-xl border transition-colors ${s.suggested ? 'sync-chip-on' : 'sync-chip-off'}`}
          >
            <span className="flex items-center gap-2">
              <span className="text-sm font-semibold text-default">{s.title}</span>
              {s.suggested && (
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-full" style={{ background: 'var(--color-primary-muted, rgba(139,92,246,.18))', color: 'var(--color-primary)' }}>Suggested</span>
              )}
            </span>
            <span className="block text-xs text-muted mt-[3px]">{s.line}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-3 mt-3">
        <span className="text-xs text-muted">Change any of these below at any time.</span>
        <button type="button" onClick={onClose} className="text-sm font-medium text-muted hover:text-default px-2.5 py-1.5 rounded-lg">Not now</button>
      </div>
    </AnchoredPopup>
  );
}
