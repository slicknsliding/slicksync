'use client';

import { useBackCloses } from '@/lib/hooks/useBackCloses';
import { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Dialog, DialogPanel } from '@headlessui/react';
import { Button, SlickSyncLogo, PasswordToggleButton } from '@/components/ui';
import { toast } from '@/components/ui/Toast';
import { api, type InStepApp } from '@/lib/api';
import { APPS } from '@/lib/appNames';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVModalContext, useTVModal } from '@/components/tv/useTVModal';
import { usePageDesign } from '@/lib/arrange';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { AddPersonHead, AppTiles, MethodTile, SignInQuestion, type AddPersonApp } from '@/components/v2/AddPersonV2';
import JellyfinSignIn, { type JellyfinCredentials, type JellyfinServerInfo, type JellyfinSignInApi } from '@/components/jellyfin/JellyfinSignIn';
import {
  UsersIcon,
  ArrowPathIcon,
  ClockIcon,
  CheckIcon,
  ClipboardIcon,
  LinkIcon,
  UserIcon,
  KeyIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import { copyToClipboard } from '@/lib/clipboard';
import { FieldNeed, useFieldNeed } from '@/components/ui/FieldNeed';

// Create User Modal - Redesigned with premium aesthetic
// Can also be used for reconnecting existing users
export function CreateUserModal({
  isOpen,
  onClose,
  mode = 'create',
  userId,
  userName,
  onReconnectSuccess,
  providerType,
  app,
  onAdded,
}: {
  isOpen: boolean;
  onClose: () => void;
  mode?: 'create' | 'reconnect';
  userId?: string;
  userName?: string;
  onReconnectSuccess?: () => void;
  /** The provider of the user being reconnected; a Jellyfin login reconnects through its own sign-in. */
  providerType?: string;
  /** Sign in to this app, with nothing else to choose (Keep my apps in step). */
  app?: InStepApp;
  /** What happens once they're added, instead of opening their page. */
  onAdded?: () => void;
}) {
  const isReconnect = mode === 'reconnect';
  const isJellyfinReconnect = isReconnect && providerType === 'jellyfin';
  // A Nuvio person signs in to Nuvio again - never offered Stremio's options.
  const isNuvioReconnect = isReconnect && providerType === 'nuvio';
  const isTV = useIsTV();
  // v2 (Themes → Page design): the app as four tiles, then the sign-in ways as
  // whole tiles. Adding a person only; signing in again keeps its own look.
  const { design } = usePageDesign();
  const v2 = (design === 'v2' || !!app) && !isTV && !isReconnect;
  const whose = app ? 'your' : 'their';
  const isNarrow = useIsMobile(640);
  // AIOStreams and AIOMetadata sign in through the same server flow as Jellyfin;
  // the tile only says which one was picked.
  const [aioPicked, setAioPicked] = useState(false);
  const [step, setStep] = useState<'tabs' | 'oauth' | 'success' | 'nuvio-oauth'>('tabs');
  const [picked, setProvider] = useState<'stremio' | 'nuvio' | 'jellyfin'>('stremio');
  const provider = !app ? picked : app === 'stremio' || app === 'nuvio' ? app : 'jellyfin';
  // Jellyfin: the name the person gets here (their server name if left
  // empty), and the server last used, so a household can be added one
  // person after another without retyping the address.
  const [jellyfinDisplayName, setJellyfinDisplayName] = useState('');
  const [jellyfinServer, setJellyfinServer] = useState<JellyfinServerInfo | null>(null);
  const [jellyfinAdded, setJellyfinAdded] = useState<{ id: string; username: string; household: { name: string; status: string }[] }[]>([]);
  const [jellyfinFormKey, setJellyfinFormKey] = useState(0);
  const [authMethod, setAuthMethod] = useState<'credentials' | 'authKey' | 'oauth'>('oauth');

  // Shared identity fields
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');

  // Auth key field
  const [authKey, setAuthKey] = useState('');
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [authKeyVisible, setAuthKeyVisible] = useState(false);

  // Credentials only - register new Stremio account
  const [registerNew, setRegisterNew] = useState(false);

  // OAuth flow state
  const [oauthCode, setOauthCode] = useState<string | null>(null);
  const [oauthLink, setOauthLink] = useState<string | null>(null);
  const [oauthExpiresAt, setOauthExpiresAt] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<'idle' | 'connecting' | 'waiting' | 'completed' | 'error'>('idle');
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState<number>(0);

  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);

  // --- Nuvio-specific state (kept separate from Stremio fields above) ---
  const [nuvioAuthMethod, setNuvioAuthMethod] = useState<'credentials' | 'oauth'>('oauth');
  const [nuvioEmail, setNuvioEmail] = useState('');
  // Pages and cards → Go to the field that needs fixing: an empty box gets the cursor and the message.
  const need = useFieldNeed<'email' | 'password' | 'authKey' | 'nuvioEmail' | 'nuvioPassword'>();
  // Pages and cards → Back closes the open window.
  useBackCloses(isOpen, onClose);
  // TV: the remote stays inside while it is open, as in every other window
  // (see useTVModal). Without it the arrows moved around the page behind, OK
  // pressed nothing in here and the remote's Back left the page.
  const tvPanel = useRef<HTMLDivElement | null>(null);
  useTVModal(isTV && isOpen, tvPanel, onClose);
  const [nuvioPassword, setNuvioPassword] = useState('');
  const [nuvioPasswordVisible, setNuvioPasswordVisible] = useState(false);
  const [nuvioOauthStatus, setNuvioOauthStatus] = useState<'idle' | 'connecting' | 'waiting' | 'completed' | 'error'>('idle');
  const [nuvioOauthError, setNuvioOauthError] = useState<string | null>(null);
  const [nuvioWebUrl, setNuvioWebUrl] = useState<string | null>(null);
  const [nuvioCode, setNuvioCode] = useState<string | null>(null);
  const [nuvioDeviceNonce, setNuvioDeviceNonce] = useState<string | null>(null);
  const [nuvioAnonToken, setNuvioAnonToken] = useState<string | null>(null);
  const [nuvioExpiresAt, setNuvioExpiresAt] = useState<string | null>(null);
  const [nuvioCountdown, setNuvioCountdown] = useState<number>(0);
  const nuvioPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const nuvioCountdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Reset state when modal closes
  useEffect(() => {
    if (!isOpen) {
      setTimeout(() => {
        setStep('tabs');
        setProvider('stremio');
        setAioPicked(false);
        setAuthMethod('oauth');
        setUsername('');
        setEmail('');
        setAuthKey('');
        setPassword('');
        setRegisterNew(false);
        setOauthCode(null);
        setOauthLink(null);
        setOauthExpiresAt(null);
        setOauthStatus('idle');
        setOauthError(null);
        setCountdown(0);
        stopPolling();
        if (countdownRef.current) clearInterval(countdownRef.current);
        // Jellyfin reset
        setJellyfinDisplayName('');
        setJellyfinServer(null);
        setJellyfinAdded([]);
        // Nuvio reset
        setNuvioAuthMethod('oauth');
        setNuvioEmail('');
        setNuvioPassword('');
        setNuvioOauthStatus('idle');
        setNuvioOauthError(null);
        setNuvioWebUrl(null);
        setNuvioCode(null);
        setNuvioDeviceNonce(null);
        setNuvioAnonToken(null);
        setNuvioExpiresAt(null);
        setNuvioCountdown(0);
        if (nuvioPollRef.current) clearInterval(nuvioPollRef.current);
        if (nuvioCountdownRef.current) clearInterval(nuvioCountdownRef.current);
      }, 300);
    }
  }, [isOpen]);

  // Clean up polling on unmount
  useEffect(() => {
    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
      if (nuvioPollRef.current) clearInterval(nuvioPollRef.current);
      if (nuvioCountdownRef.current) clearInterval(nuvioCountdownRef.current);
    };
  }, []);

  // Every way of adding someone ends here: a moment on the success step,
  // then their page.
  const finishAdding = (created: any) => {
    setStep('success');
    setTimeout(() => {
      onClose();
      if (onAdded) {
        onAdded();
      } else if (created?.id) {
        window.location.href = `/users/${created.id}`;
      } else {
        window.location.reload();
      }
    }, 800);
  };

  const stopPolling = () => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  };

  const startCountdown = (expiresAt: string) => {
    if (countdownRef.current) clearInterval(countdownRef.current);

    const updateCountdown = () => {
      const remaining = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      setCountdown(remaining);
      if (remaining <= 0 && countdownRef.current) {
        clearInterval(countdownRef.current);
      }
    };

    updateCountdown();
    countdownRef.current = setInterval(updateCountdown, 1000);
  };

  const startPolling = (code: string, expiresAt?: string | null) => {
    stopPolling();
    setOauthStatus('waiting');

    const expiryTime = expiresAt ? new Date(expiresAt).getTime() : null;

    pollIntervalRef.current = setInterval(async () => {
      try {
        if (expiryTime && Date.now() > expiryTime) {
          stopPolling();
          setOauthStatus('error');
          setOauthError('Link expired. Please try again.');
          return;
        }

        const result = await api.pollStremioOAuth(code);
        if (!result.success || !result.authKey) return;

        stopPolling();
        setOauthStatus('completed');
        setOauthError(null);

        if (isReconnect && userId) {
          // Auto-reconnect when OAuth completes
          try {
            await api.connectUserStremioWithAuthKey(userId, result.authKey);
            toast.success('Reconnected successfully');
            if (onReconnectSuccess) {
              onReconnectSuccess();
            }
          } catch (err: any) {
            console.error('Failed to reconnect:', err);
            setOauthStatus('error');
            setOauthError(err.message || 'Failed to reconnect');
          }
        } else {
          // Added straight away: the server names them after their Stremio
          // account (a number on the end if someone here has it already),
          // and the name can be changed later on their page.
          try {
            finishAdding(await api.createUserWithStremio({ authKey: result.authKey, username: '', email: '' }));
          } catch (err: any) {
            setOauthStatus('error');
            setOauthError(err.message || 'Could not add them');
          }
        }
      } catch (err: any) {
        console.error('Error while polling Stremio OAuth:', err);
        stopPolling();
        setOauthStatus('error');
        setOauthError(err.message || 'Connection failed');
      }
    }, 2500);
  };

  const handleStartOAuth = async () => {
    setOauthStatus('connecting');
    setOauthError(null);
    // Open the tab synchronously, in the same tick as the click, before any
    // await - Safari (especially iOS) only treats window.open as part of the
    // original tap if there's no async gap first; once you await an API
    // call before calling it, Safari silently opens/leaves a blank tab
    // instead of navigating it. Point this pre-opened tab at the real link
    // once the API call resolves instead of opening a fresh one then.
    //
    // Deliberately WITHOUT 'noopener' here: per spec, window.open() returns
    // null whenever noopener is set, so passing it meant this always got a
    // null reference - the blank tab opened and then nothing ever navigated
    // it, and the post-await fallback below fired outside the user gesture
    // where the browser blocks it. That is exactly the reported "first click
    // opens a blank page with no URL, second click works". The opener is
    // severed manually below instead, which keeps the reverse-tabnabbing
    // protection noopener was there for.
    const preOpenedTab = typeof window !== 'undefined' ? window.open('', '_blank') : null;
    if (preOpenedTab) {
      // Sever the back-reference while the tab is still blank/same-origin,
      // before the external OAuth page loads into it.
      try { preOpenedTab.opener = null; } catch { /* cross-origin guard */ }
    }
    try {
      const data = await api.generateStremioOAuth();
      if (!data?.code || !data?.link) throw new Error('Failed to generate link');

      setOauthCode(data.code);
      setOauthLink(data.link);
      setOauthExpiresAt(data.expiresAt || null);

      if (data.expiresAt) startCountdown(data.expiresAt);

      if (preOpenedTab) {
        preOpenedTab.location.href = data.link;
      } else if (typeof window !== 'undefined') {
        window.open(data.link, '_blank', 'noopener,noreferrer');
      }

      startPolling(data.code, data.expiresAt || null);
    } catch (err: any) {
      console.error('Failed to start Stremio OAuth:', err);
      setOauthStatus('error');
      setOauthError(err.message || 'Failed to connect');
      preOpenedTab?.close();
    }
  };

  const handleSubmit = async () => {
    if (isReconnect) {
      // Reconnect mode - manual entry
      if (!email || !password) {
        if (!need.point(!email ? 'email' : 'password', !email ? 'Email is needed' : 'Password is needed')) toast.error('Email and password are required');
        return;
      }
      setIsSubmitting(true);
      try {
        await api.connectUserStremio(userId!, {
          email: email.trim(),
          password: password,
        });
        toast.success('Reconnected successfully');
        if (onReconnectSuccess) {
          onReconnectSuccess();
        }
      } catch (err: any) {
        toast.error(err.message || 'Failed to reconnect');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    // Create mode. An empty name is fine: the server takes the account's own.
    setIsSubmitting(true);
    try {
      let created: any;
      if (authMethod === 'authKey') {
        // Auth Key method
        if (!authKey.trim()) {
          if (!need.point('authKey', 'Auth key is needed')) toast.error('Auth key is required');
          setIsSubmitting(false);
          return;
        }
        created = await api.createUserWithStremio({
          authKey: authKey.trim(),
          username: username.trim(),
          email: (email || '').trim(),
        });
      } else if (authMethod === 'credentials') {
        // Credentials method (email/password)
        if (!email.trim() || !password) {
          if (!need.point(!email.trim() ? 'email' : 'password', !email.trim() ? 'Email is needed' : 'Password is needed')) toast.error('Email and password are required');
          setIsSubmitting(false);
          return;
        }
        created = await api.createUserWithCredentials({
          email: email.trim(),
          password: password,
          username: username.trim(),
          registerNew: registerNew,
        });
      }
      finishAdding(created);
    } catch (err: any) {
      toast.error(err.message || 'Failed to create user');
    } finally {
      setIsSubmitting(false);
    }
  };

  const formatCountdown = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  // --- Nuvio handlers ---

  const stopNuvioPolling = () => {
    if (nuvioPollRef.current) {
      clearInterval(nuvioPollRef.current);
      nuvioPollRef.current = null;
    }
  };

  const startNuvioCountdown = (expiresAt: string) => {
    if (nuvioCountdownRef.current) clearInterval(nuvioCountdownRef.current);
    const update = () => {
      const remaining = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      setNuvioCountdown(remaining);
      if (remaining <= 0 && nuvioCountdownRef.current) {
        clearInterval(nuvioCountdownRef.current);
        nuvioCountdownRef.current = null;
      }
    };
    update();
    nuvioCountdownRef.current = setInterval(update, 1000);
  };

  const handleStartNuvioOAuth = async () => {
    setStep('nuvio-oauth');
    setNuvioOauthStatus('connecting');
    setNuvioOauthError(null);
    try {
      const result = await api.startNuvioOAuth();
      setNuvioCode(result.code);
      setNuvioWebUrl(result.webUrl);
      setNuvioExpiresAt(result.expiresAt);
      setNuvioDeviceNonce(result.deviceNonce);
      setNuvioAnonToken(result.anonToken);
      setNuvioOauthStatus('waiting');
      startNuvioCountdown(result.expiresAt);

      const intervalMs = Math.max(2, result.pollIntervalSeconds || 3) * 1000;
      nuvioPollRef.current = setInterval(async () => {
        try {
          const poll = await api.pollNuvioOAuth({
            code: result.code,
            deviceNonce: result.deviceNonce,
            anonToken: result.anonToken,
          });
          // Status is opaque (passed through from Nuvio's own session state) —
          // 'pending' means keep waiting; anything else, attempt the exchange.
          if (poll.status === 'pending') return;

          stopNuvioPolling();
          if (nuvioCountdownRef.current) clearInterval(nuvioCountdownRef.current);

          const exchanged = await api.exchangeNuvioOAuth({
            code: result.code,
            deviceNonce: result.deviceNonce,
            anonToken: result.anonToken,
          });
          setNuvioOauthStatus('completed');
          if (isNuvioReconnect && userId) {
            await api.reconnectUserNuvio(userId, { providerUserId: exchanged.user.id, refreshToken: exchanged.refreshToken, email: exchanged.user.email });
            toast.success(`${userName || 'They'} is connected again`);
            onReconnectSuccess?.();
            return;
          }
          // Added straight away, named after the start of their email.
          finishAdding(await api.createUserWithNuvioOAuth({
            providerUserId: exchanged.user.id,
            refreshToken: exchanged.refreshToken,
            username: '',
            email: exchanged.user.email,
          }));
        } catch (err: any) {
          stopNuvioPolling();
          if (nuvioCountdownRef.current) clearInterval(nuvioCountdownRef.current);
          setNuvioOauthStatus('error');
          setNuvioOauthError(err.message || 'Nuvio approval failed or expired');
        }
      }, intervalMs);
    } catch (err: any) {
      setNuvioOauthStatus('error');
      setNuvioOauthError(err.message || 'Failed to start Nuvio login');
    }
  };

  // Email and password; the approval-code sign-in adds them as soon as it is
  // approved. An empty name is fine: the server takes the start of the email.
  const handleNuvioSubmit = async () => {
    if (!nuvioEmail.trim() || !nuvioPassword) {
      if (!need.point(!nuvioEmail.trim() ? 'nuvioEmail' : 'nuvioPassword', !nuvioEmail.trim() ? 'Email is needed' : 'Password is needed')) toast.error('Email and password are required');
      return;
    }
    setIsSubmitting(true);
    try {
      finishAdding(await api.createUserWithNuvioCredentials({
        email: nuvioEmail.trim(),
        password: nuvioPassword,
        username: username.trim(),
      }));
    } catch (err: any) {
      toast.error(err.message || 'Failed to create Nuvio user');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Reconnect by email and password: the same account (the server refuses another).
  const handleNuvioReconnect = async () => {
    if (!userId) return;
    if (!nuvioEmail.trim() || !nuvioPassword) {
      if (!need.point(!nuvioEmail.trim() ? 'nuvioEmail' : 'nuvioPassword', !nuvioEmail.trim() ? 'Email is needed' : 'Password is needed')) toast.error('Email and password are required');
      return;
    }
    setIsSubmitting(true);
    try {
      await api.reconnectUserNuvio(userId, { email: nuvioEmail.trim(), password: nuvioPassword });
      toast.success(`${userName || 'They'} is connected again`);
      onReconnectSuccess?.();
    } catch (err) {
      toast.error((err as Error)?.message || 'Could not reconnect them');
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Jellyfin handlers ---
  const jellyfinApi: JellyfinSignInApi = {
    probe: (serverUrl) => api.jellyfinProbe(serverUrl),
    startQuickConnect: (serverUrl) => api.jellyfinStartQuickConnect(serverUrl),
    quickConnectStatus: (params) => api.jellyfinQuickConnectStatus(params),
  };

  const handleJellyfinSubmit = async (credentials: JellyfinCredentials) => {
    if (isJellyfinReconnect) {
      await api.connectUserWithJellyfin({ ...credentials, userId });
      toast.success(`${userName || 'User'} is connected again`);
      onReconnectSuccess?.();
      return;
    }
    const created = await api.connectUserWithJellyfin({
      ...credentials,
      ...(jellyfinDisplayName.trim() ? { username: jellyfinDisplayName.trim() } : {}),
    });
    if (onAdded) {
      finishAdding(created);
      return;
    }
    toast.success(`${created?.username || 'User'} added`);
    setJellyfinAdded((list) => [...list, { id: (created as any)?.id, username: (created as any)?.username, household: created?.household || [] }]);
    setJellyfinDisplayName('');
    // A fresh form on the same server, for the next person in the household.
    setJellyfinFormKey((k) => k + 1);
  };

  return (
    // On a TV what is inside is moved through as ordinary controls (useTVModal).
    <TVModalContext.Provider value={isTV}>
    <AnimatePresence>
      {isOpen && (
        <Dialog open={isOpen} onClose={onClose} className="relative z-50">
          {/* Backdrop with blur */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0"
            style={{
              background: 'radial-gradient(ellipse at center, rgba(0,0,0,0.6) 0%, rgba(0,0,0,0.85) 100%)',
              backdropFilter: 'blur(8px)'
            }}
          />

          <div className={v2 ? 'fixed inset-0 flex items-end sm:items-center justify-center p-0 sm:p-4' : 'fixed inset-0 flex items-center justify-center p-4'}>
            <motion.div
              className={v2 ? 'w-full flex justify-center' : undefined}
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            >
            <DialogPanel
              ref={tvPanel}
              data-tv-modal={isTV ? '' : undefined}
              className="relative w-full overflow-hidden flex flex-col max-h-[85vh]"
              style={{
                background: 'var(--color-surface)',
                borderRadius: v2 ? (isNarrow ? '24px 24px 0 0' : '22px') : '24px',
                border: '1px solid var(--color-surface-border)',
                boxShadow: '0 0 0 1px rgba(255,255,255,0.05), 0 40px 80px -20px rgba(0,0,0,0.5)',
                maxWidth: v2 ? '600px' : '512px'
              }}
            >
              {v2 && (
                <button type="button" onClick={onClose} aria-label="Close" className="absolute top-3 right-3 z-10 w-10 h-10 rounded-full flex items-center justify-center text-muted hover:text-default hover:bg-surface-hover transition-colors">
                  <XMarkIcon className="w-5 h-5" />
                </button>
              )}
              {/* Decorative header gradient */}
              {!v2 && <div
                className="h-1.5 w-full shrink-0"
                style={{
                  background: 'linear-gradient(90deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 60%, var(--color-secondary)) 50%, var(--color-secondary) 100%)'
                }}
              />}

              {/* Content */}
              <div className={v2 ? 'p-5 sm:p-6 overflow-y-auto' : 'p-8 overflow-y-auto'}>
                <AnimatePresence mode="wait">
                  {/* Step: Select Method - 3 Tabs */}
                  {step === 'tabs' && (
                    <motion.div
                      key="tabs"
                      initial={{ opacity: 0, x: -20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: 20 }}
                      transition={{ duration: 0.2 }}
                    >
                      {app && (
                        <div className="flex items-center gap-3 mb-4 pr-8">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={APPS[app].logo} alt="" className="w-9 h-9 rounded-[10px] object-contain" />
                          <h2 className="text-xl font-bold" style={{ color: 'var(--color-text)' }}>Sign in to {APPS[app].name}</h2>
                        </div>
                      )}
                      {v2 && !app && (
                        <AddPersonHead step2={provider === 'stremio' ? authMethod !== 'oauth' : provider === 'nuvio' ? nuvioAuthMethod === 'credentials' : !!jellyfinServer} />
                      )}
                      {!v2 && <div className="text-center mb-6">
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          transition={{ type: 'spring', delay: 0.1 }}
                          className="w-16 h-16 mx-auto mb-4 rounded-2xl flex items-center justify-center"
                          style={{
                            background: 'linear-gradient(135deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 70%, var(--color-secondary)) 100%)',
                            boxShadow: '0 8px 32px -8px var(--color-primary)'
                          }}
                        >
                          {isReconnect ? (
                            <ArrowPathIcon className="w-8 h-8 text-white" />
                          ) : (
                            <UsersIcon className="w-8 h-8 text-white" />
                          )}
                        </motion.div>
                        <h2 className="text-2xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                          {isJellyfinReconnect ? 'Reconnect Server Sign-in' : isNuvioReconnect ? 'Reconnect Nuvio Account' : isReconnect ? 'Reconnect Stremio Account' : 'Add New User'}
                        </h2>
                        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                          {isJellyfinReconnect
                            ? `Sign ${userName} in to their server again`
                            : isNuvioReconnect
                            ? `Sign ${userName} in to Nuvio again`
                            : isReconnect
                            ? `Choose how you'd like to reconnect ${userName}'s Stremio account`
                            : "Choose how you'd like to add this user"}
                        </p>
                        {/* Without their password: signing in on their own page renews
                            the sign-in SlickSync holds (server/routes/publicLibrary.js). */}
                        {isReconnect && (
                          <button
                            type="button"
                            onClick={() => {
                              const app = providerType === 'nuvio' ? 'nuvio' : providerType === 'jellyfin' ? 'jellyfin' : 'stremio';
                              copyToClipboard(`${window.location.origin}/login?app=${app}`);
                              toast.success(`Link copied - when ${userName} signs in there, they're reconnected`);
                            }}
                            className="mt-3 inline-flex items-center gap-1.5 text-xs text-primary hover:underline"
                          >
                            <ClipboardIcon className="w-3.5 h-3.5" />
                            Or copy a link for {userName} to sign in themselves
                          </button>
                        )}
                      </div>}

                      {/* The selected tab's colour is a class, never an inline style:
                          a page-recolouring browser extension (Dark Reader and the
                          like) freezes inline backgrounds it has already rewritten,
                          which left every tab clicked lit up at once in Firefox. */}
                      {v2 && !app && (
                        <AppTiles
                          value={provider === 'jellyfin' && aioPicked ? 'aiostreams' : provider}
                          onPick={(a: AddPersonApp) => {
                            setAioPicked(a === 'aiostreams');
                            setProvider(a === 'aiostreams' ? 'jellyfin' : a);
                          }}
                        />
                      )}
                      {v2 && !app && <SignInQuestion app={provider === 'jellyfin' && aioPicked ? 'aiostreams' : provider} />}
                      {/* Opened for one app (on a TV, where this look is kept), the row had
                          nothing to choose: its buttons did nothing. */}
                      {!isReconnect && !v2 && !app && (
                        <div className="flex gap-2 mb-5 p-1 rounded-xl" style={{ background: 'var(--color-subtle)' }}>
                          <button
                            type="button"
                            onClick={() => setProvider('stremio')}
                            aria-pressed={provider === 'stremio'}
                            className={`flex-1 py-2 text-sm font-semibold rounded-lg transition-colors ${provider === 'stremio' ? 'bg-primary-solid text-white' : 'bg-transparent text-muted hover:text-default'}`}
                          >
                            Stremio
                          </button>
                          <button
                            type="button"
                            onClick={() => setProvider('nuvio')}
                            aria-pressed={provider === 'nuvio'}
                            className={`flex-1 py-2 text-sm font-semibold rounded-lg transition-colors ${provider === 'nuvio' ? 'bg-primary-solid text-white' : 'bg-transparent text-muted hover:text-default'}`}
                          >
                            Nuvio
                          </button>
                          <button
                            type="button"
                            onClick={() => setProvider('jellyfin')}
                            aria-pressed={provider === 'jellyfin'}
                            className={`flex-1 py-2 text-sm font-semibold rounded-lg transition-colors ${provider === 'jellyfin' ? 'bg-primary-solid text-white' : 'bg-transparent text-muted hover:text-default'}`}
                          >
                            Jellyfin
                          </button>
                        </div>
                      )}
                      {!isReconnect && !v2 && !app && <p className="text-xs text-center -mt-3 mb-4" style={{ color: 'var(--color-text-subtle)' }}>Also for AIOStreams and AIOMetadata</p>}

                      {(provider === 'jellyfin' || isJellyfinReconnect) && (
                        <div className="space-y-4">
                          {!isJellyfinReconnect && !app && (
                            <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                              For anyone who watches through a Jellyfin app - a Jellyfin server, or the media server AIOStreams and AIOMetadata run for Infuse, Swiftfin, Findroid and their own apps.
                            </p>
                          )}
                          {jellyfinAdded.length > 0 && (() => {
                            const household = jellyfinAdded.flatMap((u) => u.household.map((h) => ({ ...h, owner: u.username })));
                            const tracked = household.filter((h) => h.status === 'tracked').map((h) => h.name);
                            const waiting = household.filter((h) => h.status === 'needs-pin' || h.status === 'needs-sign-in').map((h) => h.name);
                            return (
                              <div className="p-3 rounded-xl text-sm space-y-1" style={{ background: 'color-mix(in srgb, var(--color-secondary) 15%, transparent)', color: 'var(--color-text)' }}>
                                <p>
                                  Added {jellyfinAdded.map((u) => u.username).join(', ')}
                                  {tracked.length > 0 ? `, with ${tracked.join(', ')} as ${tracked.length === 1 ? 'a profile' : 'profiles'}` : ''}.
                                </p>
                                {waiting.length > 0 && (
                                  <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                    {waiting.join(', ')} {waiting.length === 1 ? 'needs' : 'need'} a PIN or the password - finish {waiting.length === 1 ? 'it' : 'them'} from the profiles card on the Users page.
                                  </p>
                                )}
                                <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                  Add someone else from {jellyfinServer?.serverName || 'this server'}, or close when you are done.
                                </p>
                              </div>
                            );
                          })()}
                          {!isJellyfinReconnect && !app && jellyfinServer && (
                            <div>
                              <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text)' }}>
                                Name in SlickSync
                              </label>
                              <input
                                type="text"
                                value={jellyfinDisplayName}
                                onChange={(e) => setJellyfinDisplayName(e.target.value)}
                                placeholder="Their name on the server, if left empty"
                                className="w-full px-4 py-3 rounded-xl text-sm"
                                style={{ background: 'var(--color-bg)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                              />
                            </div>
                          )}
                          <JellyfinSignIn
                            key={jellyfinFormKey}
                            api={jellyfinApi}
                            onSubmit={handleJellyfinSubmit}
                            submitLabel={isJellyfinReconnect ? 'Reconnect' : app ? 'Sign in' : 'Add user'}
                            initialServerUrl={jellyfinServer?.serverUrl || ''}
                            onServerChange={(info) => { if (info) setJellyfinServer(info); }}
                            compact
                          />
                          {jellyfinAdded.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                const last = jellyfinAdded[jellyfinAdded.length - 1];
                                if (jellyfinAdded.length === 1 && last?.id) window.location.href = `/users/${last.id}`;
                                else window.location.reload();
                              }}
                              className="w-full py-3 text-sm font-medium rounded-xl"
                              style={{ background: 'var(--color-subtle)', color: 'var(--color-text)' }}
                            >
                              Done
                            </button>
                          )}
                        </div>
                      )}

                      {provider === 'stremio' && !isJellyfinReconnect && !isNuvioReconnect && (
                      <>
                      {/* 3 Tab Options */}
                      {v2 && (
                        <div>
                          <MethodTile
                            icon={<LinkIcon className="w-[18px] h-[18px]" />}
                            title="Approve in Stremio"
                            line={`Link ${whose} account securely. No password shared.`}
                            easiest
                            onClick={() => {
                              setAuthMethod('oauth');
                              setStep('oauth');
                              handleStartOAuth();
                            }}
                          />
                          <MethodTile
                            icon={<UserIcon className="w-[18px] h-[18px]" />}
                            title="Email and password"
                            line={`Type ${whose} Stremio sign-in here`}
                            selected={authMethod === 'credentials'}
                            onClick={() => setAuthMethod('credentials')}
                          />
                          <MethodTile
                            icon={<KeyIcon className="w-[18px] h-[18px]" />}
                            title="Auth key"
                            line="Paste it from Stremio’s settings"
                            selected={authMethod === 'authKey'}
                            onClick={() => setAuthMethod('authKey')}
                          />
                        </div>
                      )}
                      {!v2 && <div className="space-y-3">
                        {/* Credentials Option (Email/Password) */}
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.02, y: -2 }}
                          whileTap={{ scale: 0.98 }}
                          onClick={() => setAuthMethod('credentials')}
                          className={`w-full p-4 rounded-2xl text-left transition-all group relative overflow-hidden ${authMethod === 'credentials' ? 'auth-opt-on' : 'auth-opt-off'}`}
                          style={{ opacity: authMethod === 'credentials' ? 1 : 0.85 }}
                        >
                          <div className="relative flex items-center gap-4">
                            <div
                              className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ao-icon"
                            >
                              <svg className="w-5 h-5 ao-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9" />
                              </svg>
                            </div>
                            <div className="flex-1 min-w-0">
                              <span className="font-semibold ao-title">
                                Credentials
                              </span>
                              <p className="text-sm mt-0.5 ao-sub">
                                Email and password
                              </p>
                            </div>
                          </div>
                        </motion.button>

                        {/* Auth Key Option */}
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.02, y: -2 }}
                          whileTap={{ scale: 0.98 }}
                          onClick={() => setAuthMethod('authKey')}
                          className={`w-full p-4 rounded-2xl text-left transition-all group relative overflow-hidden ${authMethod === 'authKey' ? 'auth-opt-on' : 'auth-opt-off'}`}
                          style={{ opacity: authMethod === 'authKey' ? 1 : 0.85 }}
                        >
                          <div className="relative flex items-center gap-4">
                            <div
                              className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ao-icon"
                            >
                              <svg className="w-5 h-5 ao-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                              </svg>
                            </div>
                            <div className="flex-1 min-w-0">
                              <span className="font-semibold ao-title">
                                Auth Key
                              </span>
                              <p className="text-sm mt-0.5 ao-sub">
                                Paste from Stremio settings
                              </p>
                            </div>
                          </div>
                        </motion.button>

                        {/* Stremio OAuth Option */}
                        <motion.button
                          type="button"
                          whileHover={{ scale: 1.02, y: -2 }}
                          whileTap={{ scale: 0.98 }}
                          onClick={() => {
                            setAuthMethod('oauth');
                            setStep('oauth');
                            handleStartOAuth();
                          }}
                          className={`w-full p-4 rounded-2xl text-left transition-all group relative overflow-hidden ${authMethod === 'oauth' ? 'auth-opt-on' : 'auth-opt-off'}`}
                          style={{ opacity: authMethod === 'oauth' ? 1 : 0.85 }}
                        >
                          <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity"
                            style={{
                              background: 'linear-gradient(135deg, color-mix(in srgb, var(--color-primary) 10%, transparent) 0%, transparent 50%)'
                            }}
                          />
                          <div className="relative flex items-center gap-4">
                            <div
                              className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ao-icon-grad"
                            >
                              <svg className="w-5 h-5 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25" />
                              </svg>
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold ao-title">
                                  Stremio OAuth
                                </span>
                                <span
                                  className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full ao-badge"
                                >
                                  Recommended
                                </span>
                              </div>
                              <p className="text-sm mt-0.5 ao-sub">
                                Securely link via OAuth
                              </p>
                            </div>
                          </div>
                        </motion.button>
                      </div>}

                      {/* Show form based on selected auth method (except OAuth which goes to separate step) */}
                      {authMethod !== 'oauth' && (
                        <div className="mt-6 p-4 rounded-xl" style={{ background: 'var(--color-subtle)' }}>
                          <div className="space-y-4">
                            {!isReconnect && !app && (
                              <div>
                                <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                  Name in SlickSync
                                </label>
                                <input
                                  type="text"
                                  placeholder="The start of their email, if left empty"
                                  value={username}
                                  onChange={(e) => setUsername(e.target.value)}
                                  className="w-full px-4 py-3 rounded-xl transition-all duration-200 focus:outline-none"
                                  style={{
                                    background: 'var(--color-surface-hover)',
                                    border: '1px solid var(--color-surface-border)',
                                    color: 'var(--color-text)'
                                  }}
                                />
                              </div>
                            )}

                            {authMethod === 'credentials' && (
                              <>
                                <div>
                                  <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                    Email <span style={{ color: 'var(--color-error)' }}>*</span>
                                  </label>
                                  <input
                                    ref={need.bind('email')}
                                    type="email"
                                    placeholder={isReconnect ? "Enter Stremio email" : "Enter Stremio account email"}
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    className="w-full px-4 py-3 rounded-xl transition-all duration-200 focus:outline-none"
                                    style={{
                                      background: 'var(--color-surface-hover)',
                                      border: '1px solid var(--color-surface-border)',
                                      color: 'var(--color-text)'
                                    }}
                                  />
                                  <FieldNeed need={need} at="email" />
                                </div>

                                <div>
                                  <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                    Password <span style={{ color: 'var(--color-error)' }}>*</span>
                                  </label>
                                  <div className="relative">
                                    <input
                                      ref={need.bind('password')}
                                      type={passwordVisible ? 'text' : 'password'}
                                      placeholder={isReconnect ? "Enter Stremio password" : "Enter password"}
                                      value={password}
                                      onChange={(e) => setPassword(e.target.value)}
                                      className="w-full pl-4 pr-12 py-3 rounded-xl transition-all duration-200 focus:outline-none"
                                      style={{
                                        background: 'var(--color-surface-hover)',
                                        border: '1px solid var(--color-surface-border)',
                                        color: 'var(--color-text)'
                                      }}
                                    />
                                    <PasswordToggleButton visible={passwordVisible} onToggle={() => setPasswordVisible((v) => !v)} />
                                  </div>
                                  <FieldNeed need={need} at="password" />
                                </div>

                                {!isReconnect && !app && (
                                  <div className="flex items-center gap-2">
                                    <input
                                      id="register-new"
                                      type="checkbox"
                                      checked={registerNew}
                                      onChange={(e) => setRegisterNew(e.target.checked)}
                                      className="w-4 h-4 rounded"
                                    />
                                    <label htmlFor="register-new" className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                                      Register new Stremio account
                                    </label>
                                  </div>
                                )}
                              </>
                            )}

                            {authMethod === 'authKey' && (
                              <div>
                                <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                  Stremio Auth Key
                                </label>
                                <div className="relative">
                                  <input
                                    ref={need.bind('authKey')}
                                    type={authKeyVisible ? 'text' : 'password'}
                                    placeholder="Paste from Stremio settings"
                                    value={authKey}
                                    onChange={(e) => setAuthKey(e.target.value)}
                                    className="w-full pl-4 pr-12 py-3 rounded-xl transition-all duration-200 focus:outline-none"
                                    style={{
                                      background: 'var(--color-surface-hover)',
                                      border: '1px solid var(--color-surface-border)',
                                      color: 'var(--color-text)'
                                    }}
                                  />
                                  <PasswordToggleButton visible={authKeyVisible} onToggle={() => setAuthKeyVisible((v) => !v)} />
                                </div>
                                <FieldNeed need={need} at="authKey" />
                                <p className="mt-2 text-xs" style={{ color: 'var(--color-text-subtle)' }}>
                                  Find this in Stremio → Settings → Account
                                </p>
                              </div>
                            )}
                          </div>

                          <div className="flex gap-3 mt-6">
                            <button
                              type="button"
                              onClick={onClose}
                              className="flex-1 py-3 text-sm font-medium rounded-xl transition-colors"
                              style={{
                                background: 'var(--color-surface-hover)',
                                color: 'var(--color-text)'
                              }}
                            >
                              Cancel
                            </button>
                            <Button
                              variant="primary"
                              className="flex-1"
                              onClick={handleSubmit}
                              isLoading={isSubmitting}
                            >
                              {isReconnect ? 'Reconnect' : app ? 'Sign in' : 'Add User'}
                            </Button>
                          </div>
                        </div>
                      )}
                      </>
                      )}

                      {(provider === 'nuvio' || isNuvioReconnect) && (
                      <>
                        {v2 && !isNuvioReconnect && (
                          <div>
                            <MethodTile
                              icon={<LinkIcon className="w-[18px] h-[18px]" />}
                              title="Approve in Nuvio"
                              line="Approve on your device. No password shared."
                              easiest
                              onClick={() => {
                                setNuvioAuthMethod('oauth');
                                handleStartNuvioOAuth();
                              }}
                            />
                            <MethodTile
                              icon={<UserIcon className="w-[18px] h-[18px]" />}
                              title="Email and password"
                              line={`Type ${whose} Nuvio sign-in here`}
                              selected={nuvioAuthMethod === 'credentials'}
                              onClick={() => setNuvioAuthMethod('credentials')}
                            />
                          </div>
                        )}
                        {!(v2 && !isNuvioReconnect) && <div className="space-y-3">
                          {/* Nuvio Credentials Option */}
                          <button
                            type="button"
                            onClick={() => setNuvioAuthMethod('credentials')}
                            className={`w-full p-4 rounded-2xl text-left transition-all ${nuvioAuthMethod === 'credentials' ? 'auth-opt-on' : 'auth-opt-off'}`}
                          >
                            <span className="font-semibold ao-title">
                              Credentials
                            </span>
                            <p className="text-sm mt-0.5 ao-sub">
                              Email and password
                            </p>
                          </button>

                          {/* Nuvio OAuth Option */}
                          <button
                            type="button"
                            onClick={() => {
                              setNuvioAuthMethod('oauth');
                              handleStartNuvioOAuth();
                            }}
                            className={`w-full p-4 rounded-2xl text-left transition-all ${nuvioAuthMethod === 'oauth' ? 'auth-opt-on' : 'auth-opt-off'}`}
                          >
                            <div className="flex items-center gap-2">
                              <span className="font-semibold ao-title">
                                Nuvio OAuth
                              </span>
                              <span
                                className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-full ao-badge"
                              >
                                Recommended
                              </span>
                            </div>
                            <p className="text-sm mt-0.5 ao-sub">
                              Approve on your device — no password shared
                            </p>
                          </button>
                        </div>}

                        {nuvioAuthMethod === 'credentials' && (
                          <div className="mt-6 p-4 rounded-xl" style={{ background: 'var(--color-subtle)' }}>
                            <div className="space-y-4">
                              {!isNuvioReconnect && !app && (
                              <div>
                                <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                  Name in SlickSync
                                </label>
                                <input
                                  type="text"
                                  placeholder="The start of their email, if left empty"
                                  value={username}
                                  onChange={(e) => setUsername(e.target.value)}
                                  className="w-full px-4 py-3 rounded-xl focus:outline-none"
                                  style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                                />
                              </div>
                              )}
                              <div>
                                <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                  Email <span style={{ color: 'var(--color-error)' }}>*</span>
                                </label>
                                <input
                                  ref={need.bind('nuvioEmail')}
                                  type="email"
                                  placeholder="Enter Nuvio account email"
                                  value={nuvioEmail}
                                  onChange={(e) => setNuvioEmail(e.target.value)}
                                  className="w-full px-4 py-3 rounded-xl focus:outline-none"
                                  style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                                />
                                <FieldNeed need={need} at="nuvioEmail" />
                              </div>
                              <div>
                                <label className="block text-sm font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>
                                  Password <span style={{ color: 'var(--color-error)' }}>*</span>
                                </label>
                                <div className="relative">
                                  <input
                                    ref={need.bind('nuvioPassword')}
                                    type={nuvioPasswordVisible ? 'text' : 'password'}
                                    placeholder="Enter password"
                                    value={nuvioPassword}
                                    onChange={(e) => setNuvioPassword(e.target.value)}
                                    className="w-full pl-4 pr-12 py-3 rounded-xl focus:outline-none"
                                    style={{ background: 'var(--color-surface-hover)', border: '1px solid var(--color-surface-border)', color: 'var(--color-text)' }}
                                  />
                                  <PasswordToggleButton visible={nuvioPasswordVisible} onToggle={() => setNuvioPasswordVisible((v) => !v)} />
                                </div>
                                <FieldNeed need={need} at="nuvioPassword" />
                              </div>
                            </div>
                            <div className="flex gap-3 mt-6">
                              <button
                                type="button"
                                onClick={onClose}
                                className="flex-1 py-3 text-sm font-medium rounded-xl transition-colors"
                                style={{ background: 'var(--color-surface-hover)', color: 'var(--color-text)' }}
                              >
                                Cancel
                              </button>
                              <Button variant="primary" className="flex-1" onClick={isNuvioReconnect ? handleNuvioReconnect : handleNuvioSubmit} isLoading={isSubmitting}>
                                {isNuvioReconnect ? 'Reconnect' : app ? 'Sign in' : 'Add User'}
                              </Button>
                            </div>
                          </div>
                        )}
                      </>
                      )}
                    </motion.div>
                  )}

                  {/* Step: OAuth Flow */}
                  {step === 'oauth' && (
                    <motion.div
                      key="oauth"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.2 }}
                      className="text-center"
                    >
                      {/* Animated connection visual with SlickSync + Stremio logos */}
                      <div className="relative h-40 flex items-center justify-center mb-6">
                        {/* Left orb - SlickSync */}
                        <motion.div
                          animate={{
                            x: oauthStatus === 'completed' ? 20 : 0,
                            scale: oauthStatus === 'completed' ? 1.1 : 1
                          }}
                          transition={{ type: 'spring', damping: 20 }}
                          className="w-16 h-16 rounded-2xl flex items-center justify-center z-10 overflow-hidden"
                          style={{
                            background: 'linear-gradient(135deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 70%, var(--color-secondary)) 100%)',
                            boxShadow: '0 8px 32px -8px var(--color-primary)'
                          }}
                        >
                          <SlickSyncLogo className="w-10 h-10" />
                        </motion.div>

                        {/* Connection line */}
                        <div className="absolute left-1/2 -translate-x-1/2 w-24 h-0.5 overflow-hidden">
                          <motion.div
                            animate={{
                              x: oauthStatus === 'waiting' ? ['0%', '100%'] : oauthStatus === 'completed' ? '0%' : '-100%',
                              opacity: oauthStatus === 'completed' ? 1 : oauthStatus === 'error' ? 0.3 : 1
                            }}
                            transition={{
                              x: oauthStatus === 'waiting' ? { duration: 1, repeat: Infinity, ease: 'linear' } : { duration: 0.3 },
                            }}
                            className={`h-full w-full ${oauthStatus === 'completed' ? 'oauth-bar-done' : oauthStatus === 'error' ? 'bg-error' : 'oauth-bar-wait'}`}
                          />
                        </div>

                        {/* Right orb - Stremio */}
                        <motion.div
                          animate={{
                            x: oauthStatus === 'completed' ? -20 : 0,
                            scale: oauthStatus === 'completed' ? 1.1 : 1
                          }}
                          transition={{ type: 'spring', damping: 20 }}
                          className="w-16 h-16 rounded-2xl flex items-center justify-center z-10 ml-16"
                          style={{
                            background: 'linear-gradient(135deg, #6C4ECF 0%, #8B5CF6 100%)',
                            border: '1px solid color-mix(in srgb, #8B5CF6 50%, transparent)'
                          }}
                        >
                          <img
                            src="/stremio-logo.svg"
                            alt="Stremio"
                            className="w-10 h-10 object-contain"
                          />
                        </motion.div>

                        {/* Success burst */}
                        {oauthStatus === 'completed' && (
                          <motion.div
                            initial={{ scale: 0, opacity: 0 }}
                            animate={{ scale: 1.5, opacity: 0 }}
                            transition={{ duration: 0.6 }}
                            className="absolute inset-0 flex items-center justify-center"
                          >
                            <div className="w-32 h-32 rounded-full" style={{ background: 'var(--color-primary)' }} />
                          </motion.div>
                        )}
                      </div>

                      {/* Status text */}
                      <motion.div layout className="mb-6">
                        <h3 className="text-xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                          {oauthStatus === 'connecting' && 'Connecting...'}
                          {oauthStatus === 'waiting' && 'Waiting for Stremio'}
                          {oauthStatus === 'completed' && (isReconnect ? 'Reconnected!' : 'Connected!')}
                          {oauthStatus === 'error' && 'Connection Failed'}
                        </h3>
                        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                          {oauthStatus === 'connecting' && 'Opening Stremio...'}
                          {oauthStatus === 'waiting' && 'Complete the authorization in the Stremio tab'}
                          {oauthStatus === 'completed' && (isReconnect ? 'Stremio account reconnected successfully' : app ? 'One moment...' : 'Adding them to SlickSync...')}
                          {oauthStatus === 'error' && (oauthError || 'Please try again')}
                        </p>
                      </motion.div>

                      {/* TV only: a phone camera fixes the worst part of this
                          flow - fighting a D-pad remote with window.open() in
                          a TV WebView browser, or copy/pasting a link with no
                          keyboard. Scans straight to the same oauthLink a
                          PC/mobile user would just click. */}
                      {isTV && oauthLink && oauthStatus === 'waiting' && (
                        <div className="mb-6 flex flex-col items-center gap-2">
                          <div className="p-3 rounded-xl bg-white">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={`/api/qr?data=${encodeURIComponent(oauthLink)}`}
                              alt="Scan with your phone to complete Stremio authorization"
                              width={160}
                              height={160}
                            />
                          </div>
                          <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                            Scan with your phone to continue
                          </p>
                        </div>
                      )}

                      {/* Countdown timer */}
                      {(oauthStatus === 'waiting' || oauthStatus === 'connecting') && countdown > 0 && (
                        <div className="mb-6">
                          <div
                            className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm"
                            style={{ background: 'var(--color-subtle)' }}
                          >
                            <ClockIcon className="w-4 h-4" style={{ color: 'var(--color-text-muted)' }} />
                            <span style={{ color: 'var(--color-text-muted)' }}>
                              Link expires in <span className="font-mono font-medium" style={{ color: 'var(--color-text)' }}>{formatCountdown(countdown)}</span>
                            </span>
                          </div>
                        </div>
                      )}

                      {/* Actions */}
                      <div className="flex gap-3">
                        <button
                          type="button"
                          onClick={() => setStep('tabs')}
                          className="flex-1 py-3 text-sm font-medium rounded-xl transition-colors"
                          style={{
                            background: 'var(--color-subtle)',
                            color: 'var(--color-text)'
                          }}
                        >
                          Back
                        </button>
                        {oauthStatus === 'error' && (
                          <Button
                            variant="primary"
                            className="flex-1"
                            onClick={handleStartOAuth}
                          >
                            Try Again
                          </Button>
                        )}
                        {oauthLink && oauthStatus === 'waiting' && (
                          <Button
                            variant="secondary"
                            className="flex-1"
                            onClick={() => window.open(oauthLink, '_blank')}
                          >
                            Open Stremio Again
                          </Button>
                        )}
                      </div>
                    </motion.div>
                  )}

                  {/* Step: Nuvio OAuth Flow */}
                  {step === 'nuvio-oauth' && (
                    <motion.div
                      key="nuvio-oauth"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.2 }}
                      className="text-center"
                    >
                      <div className="w-16 h-16 mx-auto mb-6 rounded-2xl flex items-center justify-center" style={{
                        background: 'linear-gradient(135deg, var(--color-primary) 0%, color-mix(in srgb, var(--color-primary) 70%, var(--color-secondary)) 100%)',
                        boxShadow: '0 8px 32px -8px var(--color-primary)'
                      }}>
                        <SlickSyncLogo className="w-10 h-10" />
                      </div>

                      <div className="mb-6">
                        <h3 className="text-xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                          {nuvioOauthStatus === 'connecting' && 'Connecting...'}
                          {nuvioOauthStatus === 'waiting' && 'Waiting for Nuvio'}
                          {nuvioOauthStatus === 'completed' && 'Connected!'}
                          {nuvioOauthStatus === 'error' && 'Connection Failed'}
                        </h3>
                        <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                          {nuvioOauthStatus === 'connecting' && 'Starting Nuvio login...'}
                          {nuvioOauthStatus === 'waiting' && 'Open the link below and approve this login on your device'}
                          {nuvioOauthStatus === 'completed' && (app ? 'One moment...' : 'Adding them to SlickSync...')}
                          {nuvioOauthStatus === 'error' && (nuvioOauthError || 'Please try again')}
                        </p>
                      </div>

                      {nuvioOauthStatus === 'waiting' && nuvioCode && (
                        <div className="mb-6 p-4 rounded-xl" style={{ background: 'var(--color-subtle)' }}>
                          {/* TV only: scan straight to the approval page
                              instead of typing this code somewhere else with
                              a D-pad remote. */}
                          {isTV && nuvioWebUrl && (
                            <div className="mb-4 flex flex-col items-center gap-2">
                              <div className="p-3 rounded-xl bg-white">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={`/api/qr?data=${encodeURIComponent(nuvioWebUrl)}`}
                                  alt="Scan with your phone to approve Nuvio"
                                  width={160}
                                  height={160}
                                />
                              </div>
                              <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                                Scan with your phone to continue
                              </p>
                            </div>
                          )}
                          <p className="text-xs mb-2" style={{ color: 'var(--color-text-muted)' }}>Approval code</p>
                          <p className="text-2xl font-mono font-bold tracking-widest mb-4" style={{ color: 'var(--color-text)' }}>{nuvioCode}</p>
                          {nuvioWebUrl && (
                            <Button variant="secondary" className="w-full" onClick={() => window.open(nuvioWebUrl, '_blank')}>
                              Open Nuvio Approval Page
                            </Button>
                          )}
                        </div>
                      )}

                      {(nuvioOauthStatus === 'waiting' || nuvioOauthStatus === 'connecting') && nuvioCountdown > 0 && (
                        <div className="mb-6">
                          <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm" style={{ background: 'var(--color-subtle)' }}>
                            <ClockIcon className="w-4 h-4" style={{ color: 'var(--color-text-muted)' }} />
                            <span style={{ color: 'var(--color-text-muted)' }}>
                              Expires in <span className="font-mono font-medium" style={{ color: 'var(--color-text)' }}>{formatCountdown(nuvioCountdown)}</span>
                            </span>
                          </div>
                        </div>
                      )}

                      <div className="flex gap-3">
                        <button
                          type="button"
                          onClick={() => { stopNuvioPolling(); setStep('tabs'); }}
                          className="flex-1 py-3 text-sm font-medium rounded-xl transition-colors"
                          style={{ background: 'var(--color-subtle)', color: 'var(--color-text)' }}
                        >
                          Back
                        </button>
                        {nuvioOauthStatus === 'error' && (
                          <Button variant="primary" className="flex-1" onClick={handleStartNuvioOAuth}>
                            Try Again
                          </Button>
                        )}
                      </div>
                    </motion.div>
                  )}

                  {/* Step: Success - only for create mode */}
                  {!isReconnect && step === 'success' && (
                    <motion.div
                      key="success"
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ type: 'spring', damping: 20 }}
                      className="text-center py-8"
                    >
                      <motion.div
                        initial={{ scale: 0 }}
                        animate={{ scale: 1 }}
                        transition={{ type: 'spring', delay: 0.1, damping: 10 }}
                        className="w-20 h-20 mx-auto mb-6 rounded-full flex items-center justify-center"
                        style={{
                          background: 'linear-gradient(135deg, var(--color-secondary) 0%, color-mix(in srgb, var(--color-secondary) 80%, var(--color-primary)) 100%)',
                          boxShadow: '0 12px 40px -8px var(--color-secondary)'
                        }}
                      >
                        <motion.div
                          initial={{ pathLength: 0 }}
                          animate={{ pathLength: 1 }}
                          transition={{ duration: 0.4, delay: 0.3 }}
                        >
                          <CheckIcon className="w-10 h-10 text-white" />
                        </motion.div>
                      </motion.div>
                      <h3 className="text-2xl font-bold mb-2" style={{ color: 'var(--color-text)' }}>
                        {app ? 'Signed in' : 'User Created!'}
                      </h3>
                      {!app && <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>
                        {username} has been added successfully
                      </p>}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </DialogPanel>
            </motion.div>
          </div>
        </Dialog>
      )}
    </AnimatePresence>
    </TVModalContext.Provider>
  );
}
