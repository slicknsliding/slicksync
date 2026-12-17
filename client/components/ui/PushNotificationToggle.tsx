'use client';

import { useState, useEffect, useRef } from 'react';
import { BellAlertIcon } from '@heroicons/react/24/outline';
import { Button } from '@/components/ui';
import { api } from '@/lib/api';
import { setPushHint } from '@/lib/pushHint';
import { toast } from '@/components/ui/Toast';
import { PushBlockedLine, PushTestButton, PushTestLines, usePushTest } from '@/components/ui/PushTestLines';
import { guessDeviceName } from '@/lib/pushDevices';
import { PushAlertSetupPopup, markPushAlertsAsked, pushAlertsAsked, type PushAlertSetupProps } from '@/components/ui/PushAlertSetup';

// Turns the browser's Push API subscription into a one-button toggle. Enabling
// registers the service worker, asks for notification permission, subscribes
// with the server's VAPID key, and hands the subscription to the backend so
// new-episode alerts can be delivered as native notifications even when
// SlickSync is closed. Everything degrades quietly on browsers/contexts that
// don't support push (older browsers, non-HTTPS, iOS before it's installed to
// the home screen).

// The VAPID public key arrives base64url-encoded; PushManager.subscribe needs
// it as a BufferSource. Backing the Uint8Array with an explicit ArrayBuffer
// (rather than the default ArrayBufferLike) keeps its type assignable to
// applicationServerKey under strict lib.dom.
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * `alerts`: the admin's Notifications switches. Given, the first time push is
 * turned on on this device a popup asks what it should hear about
 * (PushAlertSetup.tsx).
 */
export function PushNotificationToggle({ alerts }: { alerts?: PushAlertSetupProps } = {}) {
  const buttonRef = useRef<HTMLSpanElement>(null);
  const [askAlerts, setAskAlerts] = useState(false);
  const [supported, setSupported] = useState(false);
  const [serverEnabled, setServerEnabled] = useState<boolean | null>(null);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  // The browser has notifications blocked for this site: only its own settings can undo that.
  const [blocked, setBlocked] = useState(false);
  const test = usePushTest(async () => (await api.sendTestPush()).results);

  useEffect(() => {
    const ok = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;
    setSupported(ok);
    if (!ok) return;
    setBlocked('Notification' in window && Notification.permission === 'denied');

    // Is push available on the server (VAPID configured), and are we already
    // subscribed on this device?
    const vapid = api.getPushVapidKey();
    vapid.then((r) => setServerEnabled(r.enabled)).catch(() => setServerEnabled(false));
    navigator.serviceWorker.getRegistration()
      .then((reg) => reg?.pushManager.getSubscription())
      .then(async (sub) => {
        setSubscribed(!!sub);
        // Keep the service worker's note current for devices turned on before it existed.
        const r = await vapid.catch(() => null);
        if (sub && r?.publicKey) setPushHint({ kind: 'admin', publicKey: r.publicKey });
      })
      .catch(() => {});
  }, []);

  const enable = async () => {
    setBusy(true);
    try {
      const { enabled, publicKey } = await api.getPushVapidKey();
      if (!enabled || !publicKey) {
        toast.error('Push notifications aren’t available on this server');
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setBlocked(permission === 'denied');
        toast.error('Notification permission was denied');
        return;
      }
      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      await api.savePushSubscription(sub.toJSON(), navigator.userAgent);
      setPushHint({ kind: 'admin', publicKey });
      setSubscribed(true);
      toast.success('Phone notifications enabled on this device');
      if (alerts && !pushAlertsAsked()) {
        markPushAlertsAsked();
        setAskAlerts(true);
      }
    } catch (e: any) {
      toast.error(e?.message || 'Failed to enable notifications');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await api.removePushSubscription(sub.endpoint).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
      setPushHint(null);
      setSubscribed(false);
      toast.success('Notifications disabled on this device');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to disable notifications');
    } finally {
      setBusy(false);
    }
  };

  if (!supported) {
    return (
      <p className="text-xs text-muted">
        This browser doesn&apos;t support push notifications. On iPhone, add SlickSync to your Home Screen first.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <span ref={buttonRef} className="inline-flex">
        <Button
          variant={subscribed ? 'secondary' : 'primary'}
          size="sm"
          onClick={subscribed ? disable : enable}
          isLoading={busy}
          leftIcon={!busy ? <BellAlertIcon className="w-4 h-4" /> : undefined}
          disabled={serverEnabled === false}
        >
          {subscribed ? 'Disable on this device' : 'Enable phone notifications'}
        </Button>
        </span>
        <PushTestButton testing={test.testing} onClick={test.send} disabled={serverEnabled === false} />
        <p className="text-xs text-muted">
          {serverEnabled === false
            ? 'Push isn’t available on this server.'
            : subscribed
              ? 'New-episode alerts will buzz this device even when SlickSync is closed.'
              : 'Get new-episode alerts as native notifications on this device.'}
        </p>
      </div>
      {blocked && <PushBlockedLine />}
      {askAlerts && alerts && (
        <PushAlertSetupPopup anchorRef={buttonRef} settings={alerts.settings} saveMany={alerts.saveMany} onClose={() => setAskAlerts(false)} />
      )}
      <PushTestLines results={test.results} error={test.error} nameOf={(r) => r.label || guessDeviceName(r.userAgent)} />
    </div>
  );
}
