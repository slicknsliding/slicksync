'use client';

import { useState } from 'react';
import { CheckIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { Button } from '@/components/ui/Button';
import type { PushTestResult } from '@/lib/pushDevices';

// "Send a test" for a notifications row: the button, and under the row one
// line per device - a check and "Arrived just now" when the push service took
// it, a cross and the reason when it did not. Shared by the admin's row
// (PushNotificationToggle) and a person's own (PersonPushRow); each passes the
// call that reaches only its own devices, and the name its Devices list shows.

/** Sends a test through `run` and keeps what came back. */
export function usePushTest(run: () => Promise<PushTestResult[]>) {
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<PushTestResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setTesting(true);
    setError(null);
    try {
      setResults(await run());
    } catch (e) {
      setResults(null);
      setError((e as Error)?.message || 'Could not send the test');
    } finally {
      setTesting(false);
    }
  };
  return { testing, results, error, send };
}

export function PushTestButton({ testing, onClick, disabled }: { testing: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <Button variant="secondary" size="sm" onClick={onClick} isLoading={testing} disabled={disabled}>
      Send a test
    </Button>
  );
}

export function PushTestLines({ results, error, nameOf }: {
  results: PushTestResult[] | null;
  error: string | null;
  nameOf: (r: PushTestResult) => string;
}) {
  if (error) return <p role="status" className="text-xs text-muted">{error}.</p>;
  if (!results) return null;
  if (results.length === 0) {
    return <p role="status" className="text-xs text-muted">No device has notifications on yet. Turn them on first, then send a test.</p>;
  }
  return (
    <ul role="status" className="space-y-2">
      {results.map((r) => (
        <li key={r.id} className="flex items-start gap-2.5">
          {r.ok
            ? <CheckIcon className="w-4 h-4 mt-0.5 shrink-0 text-success" aria-label="Arrived" />
            : <XMarkIcon className="w-4 h-4 mt-0.5 shrink-0 text-red-400" aria-label="Did not arrive" />}
          <span className="min-w-0">
            <span className="block text-sm font-medium text-default">{nameOf(r)}</span>
            <span className="block text-xs text-muted">{r.ok ? 'Arrived just now' : r.reason}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** True on a phone or tablet, where the browser's notification switch lives in the device's Settings. */
export function onPhone(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPhone|iPad|iPod|Android/.test(navigator.userAgent);
}

/** What to do when this browser has notifications blocked. */
export function PushBlockedLine() {
  return (
    <p className="text-xs text-muted">
      <span className="font-semibold text-default">Notifications are blocked in this browser.</span>{' '}
      {onPhone()
        ? 'Open your phone’s Settings, find this browser or SlickSync, and allow notifications. Then come back here.'
        : 'Click the icon left of the address, set Notifications to Allow, then come back here.'}
    </p>
  );
}
