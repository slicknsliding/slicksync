'use client';

// "Notifications on this device", on a person's own Settings page. Off until
// they turn it on; then this device is told when their sign-in stops working
// (with a tap straight to signing in again), ten minutes before a daily limit
// or bedtime pauses their streaming, and when it does. Their devices only -
// the admin's push is separate (server: PersonPushSubscription), so turning
// this off removes this person's registration and never unsubscribes the
// browser itself, which the admin may also be using on this device.

import { useEffect, useState } from 'react';
import { ToggleSwitch } from '@/components/ui';
import { setPushHint } from '@/lib/pushHint';
import { toast } from '@/components/ui/Toast';
import { userPush } from '@/lib/user-api';
import { urlBase64ToUint8Array } from '@/components/ui/PushNotificationToggle';
import { PersonPushDevices, nameOf } from '@/components/user/PersonPushDevices';
import { PushBlockedLine, PushTestButton, PushTestLines, usePushTest } from '@/components/ui/PushTestLines';

/** Fired when this device's notifications are turned on from somewhere else on the page. */
const CHANGED = 'slicksync:person-push-changed';

/**
 * Whether this device already gets their notifications (permission granted
 * and registered with the server).
 */
export async function personPushIsOn(userId: string, authKey: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return false;
  const status = await userPush.status(userId, authKey, sub.endpoint);
  return status.subscribed;
}

/**
 * Turns their notifications on for this device: asks the browser for
 * permission and registers the device. Throws a message fit for a toast.
 */
export async function turnOnPersonPush(userId: string, authKey: string): Promise<void> {
  const status = await userPush.status(userId, authKey);
  if (!status.enabled || !status.publicKey) throw new Error('Notifications aren’t available on this server');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw Object.assign(new Error('Notifications are blocked for this site in your browser'), { blocked: permission === 'denied' });
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription())
    || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(status.publicKey) });
  await userPush.subscribe(userId, authKey, sub.toJSON());
  setPushHint({ kind: 'person', publicKey: status.publicKey, userId, authKey });
  window.dispatchEvent(new Event(CHANGED));
}

export function PersonPushRow({ userId, authKey }: { userId: string | null; authKey: string | null }) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  // The browser has notifications blocked for this site: only its own settings can undo that.
  const [blocked, setBlocked] = useState(false);
  const test = usePushTest(async () => (await userPush.test(userId as string, authKey as string)).results);
  // Turning this device on or off changes the list of devices below it.
  const [devicesVersion, setDevicesVersion] = useState(0);

  // What the server will actually send to this device. Read on load and again
  // after a device is removed below, so the switch never says On for a device
  // the server has dropped.
  const [statusVersion, setStatusVersion] = useState(0);
  useEffect(() => {
    const ok = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    setSupported(ok);
    setBlocked(ok && Notification.permission === 'denied');
    if (!ok || !userId || !authKey) return;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        const status = await userPush.status(userId, authKey, sub?.endpoint);
        setAvailable(status.enabled && !!status.publicKey);
        setOn(status.subscribed && Notification.permission === 'granted');
        // Keep the service worker's note current for devices turned on before it existed.
        if (status.subscribed && status.publicKey) setPushHint({ kind: 'person', publicKey: status.publicKey, userId, authKey });
      } catch {
        setAvailable(false);
      }
    })();
  }, [userId, authKey, statusVersion]);

  // Turned on from the "New episodes" row: show it here too.
  useEffect(() => {
    const changed = () => { setStatusVersion((v) => v + 1); setDevicesVersion((v) => v + 1); };
    window.addEventListener(CHANGED, changed);
    return () => window.removeEventListener(CHANGED, changed);
  }, []);

  const turnOn = async () => {
    if (!userId || !authKey) return;
    setBusy(true);
    try {
      await turnOnPersonPush(userId, authKey);
      setBlocked(false);
      setOn(true);
      setDevicesVersion((v) => v + 1);
      toast.success('Notifications are on for this device');
    } catch (e) {
      if ((e as { blocked?: boolean })?.blocked) setBlocked(true);
      toast.error((e as Error)?.message || 'Could not turn notifications on');
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    if (!userId || !authKey) return;
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) await userPush.unsubscribe(userId, authKey, sub.endpoint);
      setPushHint(null);
      setOn(false);
      setDevicesVersion((v) => v + 1);
      toast.success('Notifications are off for this device');
    } catch (e) {
      toast.error((e as Error)?.message || 'Could not turn notifications off');
    } finally {
      setBusy(false);
    }
  };

  // Nothing to offer: say so only when the browser is the reason.
  if (supported === null || (supported && available === false)) return null;

  return (
    <>
    <div className="flex items-center justify-between gap-4 p-4 rounded-lg mb-4" style={{ background: 'var(--color-surface-elevated)' }}>
      <div className="flex-1 min-w-0">
        <h3 className="font-medium mb-1" style={{ color: 'var(--color-text)' }}>
          Notifications on this device
        </h3>
        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
          {supported
            ? 'If your sign-in stops working, and ten minutes before a daily limit or bedtime pauses your streaming.'
            : 'This browser can’t show notifications. On an iPhone, add SlickSync to your Home Screen first.'}
        </p>
        {supported && (
          <div className="mt-3 space-y-3">
            <PushTestButton testing={test.testing} onClick={test.send} disabled={!userId || !authKey || available !== true} />
            {blocked && <PushBlockedLine />}
            <PushTestLines results={test.results} error={test.error} nameOf={nameOf} />
          </div>
        )}
      </div>
      {supported && (
        <div className="flex items-center gap-3 shrink-0">
          <span className={`text-sm font-medium ${on ? 'text-success' : 'text-muted'}`}>
            {on ? 'On' : 'Off'}
          </span>
          <ToggleSwitch checked={on} onChange={() => (on ? turnOff() : turnOn())} disabled={busy || available !== true} />
        </div>
      )}
    </div>
    {/* Their other devices, folded away until opened. */}
    <PersonPushDevices userId={userId} authKey={authKey} refreshKey={devicesVersion} onRemoved={() => setStatusVersion((v) => v + 1)} />
    </>
  );
}
