'use client';

import { useParams } from 'next/navigation';
import { useState, useEffect, useCallback, useRef, Fragment } from 'react';
import { InviteLayout } from '@/components/invite/InviteLayout';
import { StatusCards, type JoinedApp } from '@/components/invite/StatusCard';
import { StremioOAuthCard } from '@/components/invite/StremioOAuthCard';
import { NuvioOAuthCard } from '@/components/invite/NuvioOAuthCard';
import JellyfinSignIn, { type JellyfinCredentials } from '@/components/jellyfin/JellyfinSignIn';
import { NewJellyfinAccountForm } from '@/components/jellyfin/NewJellyfinAccountForm';
import { inviteApi, InviteApiError } from '@/lib/invite-api';
import { motion } from 'framer-motion';
import { formatDistanceToNow } from 'date-fns';
import { PubCard, PubField, PubButton, PubSeg } from '@/components/v2/PublicV2';
import { useIsTV } from '@/lib/hooks/useIsTV';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { TVFocusable } from '@/components/tv/TVFocusable';

/**
 * Invite state machine states
 */
type InviteState =
  | 'loading'           // Initial load, checking invitation
  | 'not-found'         // Invitation doesn't exist
  | 'disabled'          // Invitation is disabled/expired/maxed
  | 'form'              // Show request form (username + Stremio OAuth)
  | 'pending'           // Request submitted, waiting for admin approval
  | 'rejected'          // Request was rejected
  | 'completed'         // Successfully joined (admin accepted, user auto-created)
  | 'already';          // Signed in with an account that is already one of the household's

/**
 * Public invite request page - Simplified flow
 * 
 * Step 1: User enters username + does Stremio OAuth (single step)
 * Step 2: Admin accepts → user auto-created
 */
// The app joining put addons in, from a status or submit reply, or null.
function addonsInOf(reply?: { addonsIn?: unknown } | null): 'stremio' | 'nuvio' | null {
  const app = reply?.addonsIn;
  return app === 'stremio' || app === 'nuvio' ? app : null;
}

// Once in: the app they joined with and the invitation's welcome line.
function joinedOf(reply?: { joinedWith?: unknown; welcomeLine?: unknown } | null): { app: JoinedApp | null; welcome: string | null } {
  const app = reply?.joinedWith;
  return {
    app: app === 'stremio' || app === 'nuvio' || app === 'jellyfin' || app === 'aiostreams' ? app : null,
    welcome: typeof reply?.welcomeLine === 'string' && reply.welcomeLine.trim() ? reply.welcomeLine : null,
  };
}

// The server's answer when the account signed in with is already one of the household's.
const isAlreadyIn = (error: unknown) => error instanceof InviteApiError && (error.code === 'EMAIL_EXISTS' || error.code === 'EMAIL_AND_USERNAME_EXIST');

export default function InviteRequestPage() {
  const params = useParams();
  const inviteCode = params?.inviteCode as string;

  // TV remote: the page has no top bar, so the name field is where focus
  // lands. OK on it opens the TV keyboard; OK on a button does what a click does.
  const isTV = useIsTV();
  const Wrapper = isTV ? TVPageProvider : Fragment;

  // Core state
  const [state, setState] = useState<InviteState>('loading');
  const [username, setUsername] = useState('');
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Which provider the person is joining with. Invites could only ever
  // create Stremio users before, so that stays the default.
  const [joinProvider, setJoinProvider] = useState<'stremio' | 'nuvio' | 'jellyfin'>('stremio');
  const [groupName, setGroupName] = useState<string | undefined>();
  // Where joining put addons ('stremio' | 'nuvio'), or null when none were sent.
  const [addonsIn, setAddonsIn] = useState<'stremio' | 'nuvio' | null>(null);
  const [joined, setJoined] = useState<{ app: JoinedApp | null; welcome: string | null }>({ app: null, welcome: null });
  // An invitation that makes Jellyfin accounts, and whether this person wants one.
  const [jellyfinOffer, setJellyfinOffer] = useState<{ server: string } | null>(null);
  const [jellyfinMode, setJellyfinMode] = useState<'new' | 'existing'>('new');
  const [submitError, setSubmitError] = useState<string | null>(null);
  // What the invitation itself says: how many uses and when it ends.
  const [inviteInfo, setInviteInfo] = useState<{ maxUses: number | null; currentUses: number; expiresAt: string | null; autoApprove: boolean } | null>(null);

  // Track if Stremio OAuth is ready (username entered)
  const [usernameConfirmed, setUsernameConfirmed] = useState(false);

  // LocalStorage key for persistence
  const storageKey = `invite_request_${inviteCode}`;

  // Polling ref
  const statusPollRef = useRef<number | null>(null);

  // Load saved state from localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const saved = localStorage.getItem(storageKey);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed.username) setUsername(parsed.username);
        if (parsed.email) setEmail(parsed.email);
      } catch {
        // Ignore parse errors
      }
    }
  }, [storageKey]);

  // Save state to localStorage
  const saveToStorage = useCallback((data: Partial<{
    username: string;
    email: string;
  }>) => {
    if (typeof window === 'undefined') return;

    const existing = localStorage.getItem(storageKey);
    let current = {};
    if (existing) {
      try {
        current = JSON.parse(existing);
      } catch {
        // Ignore
      }
    }
    localStorage.setItem(storageKey, JSON.stringify({ ...current, ...data }));
  }, [storageKey]);

  // Clear localStorage
  const clearStorage = useCallback(() => {
    if (typeof window === 'undefined') return;
    localStorage.removeItem(storageKey);
  }, [storageKey]);

  useEffect(() => {
    if (!inviteCode) {
      setState('not-found');
      return;
    }
    document.title = 'SlickSync - Invitation';
  }, [inviteCode]);

  useEffect(() => {
    if (groupName) {
      document.title = `SlickSync - Join ${groupName}`;
    }
  }, [groupName]);

  // Check invitation validity on mount
  useEffect(() => {
    if (!inviteCode) {
      setState('not-found');
      return;
    }

    const checkInvitation = async () => {
      try {
        const data = await inviteApi.checkInvitation(inviteCode);

        if (data.groupName) {
          setGroupName(data.groupName);
        }
        if (data.jellyfinNewAccount) setJellyfinOffer(data.jellyfinNewAccount);
        setInviteInfo({ maxUses: data.maxUses ?? null, currentUses: data.currentUses ?? 0, expiresAt: data.expiresAt ?? null, autoApprove: data.autoApprove === true });

        // If we have saved username+email, check their status FIRST
        const saved = localStorage.getItem(storageKey);
        if (saved) {
          try {
            const parsed = JSON.parse(saved);
            if (parsed.email && parsed.username) {
              const status = await inviteApi.checkStatus(inviteCode, parsed.email, parsed.username);
              if (status.groupName) setGroupName(status.groupName);
              if (status.status === 'pending') {
                setEmail(parsed.email);
                setUsername(parsed.username);
                setState('pending');
                return;
              }
              if (status.status === 'completed') {
                setAddonsIn(addonsInOf(status)); setJoined(joinedOf(status));
                setState('completed');
                return;
              }
              if (status.status === 'rejected') {
                setState('rejected');
                return;
              }
              // For 'accepted' in legacy flow, also treat as pending (will become completed soon)
              if (status.status === 'accepted') {
                setEmail(parsed.email);
                setUsername(parsed.username);
                setState('pending');
                return;
              }
            }
          } catch {
            // Fall through to validation check
          }
        }

        // Check if invitation is usable for NEW requests
        const isMaxUsesReached = data.maxUses != null && data.maxUses > 0 && data.currentUses >= data.maxUses;
        const isExpired = data.expiresAt && new Date(data.expiresAt) < new Date();

        if (!data.isActive || isMaxUsesReached || isExpired) {
          setState('disabled');
          return;
        }

        setState('form');
      } catch (error) {
        if (error instanceof InviteApiError && error.status === 404) {
          setState('not-found');
        } else {
          setState('form');
        }
      }
    };

    checkInvitation();
  }, [inviteCode, storageKey]);

  // Poll for status updates (pending state only)
  useEffect(() => {
    if (state !== 'pending') {
      if (statusPollRef.current) {
        window.clearInterval(statusPollRef.current);
        statusPollRef.current = null;
      }
      return;
    }

    if (!email || !username) return;

    const poll = async () => {
      try {
        const status = await inviteApi.checkStatus(inviteCode, email, username);
        if (status.status === 'completed') {
          setAddonsIn(addonsInOf(status)); setJoined(joinedOf(status));
          setState('completed');
          clearStorage();
        } else if (status.status === 'rejected') {
          setState('rejected');
        }
        // 'pending' or 'accepted' — keep polling
      } catch {
        // Silently handle polling errors
      }
    };

    statusPollRef.current = window.setInterval(poll, 3000);

    return () => {
      if (statusPollRef.current) {
        window.clearInterval(statusPollRef.current);
        statusPollRef.current = null;
      }
    };
  }, [state, email, username, inviteCode, clearStorage]);

  // Where a person lands once their request is stored: an invitation that lets
  // people in right away has already approved it, so they are in.
  const showAfterSubmit = (result: { [key: string]: any } | undefined) => {
    if (result?.status === 'completed') {
      clearStorage();
      setAddonsIn(addonsInOf(result)); setJoined(joinedOf(result));
      setState('completed');
    } else {
      setState('pending');
    }
  };

  // Handle Stremio OAuth completion — submit the invite request
  // The Nuvio half of handleAuthKey below. What the card hands back is the
  // device code, not a credential - the server exchanged that already.
  const handleNuvioApproved = async (nuvioCode: string) => {
    if (!username.trim()) {
      setUsernameError('Username is required');
      return;
    }
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const result = await inviteApi.submitNuvioRequest(inviteCode, username.trim(), nuvioCode);
      const requestEmail = result?.email || '';
      saveToStorage({ username: username.trim(), email: requestEmail });
      setEmail(requestEmail);
      showAfterSubmit(result);
    } catch (error) {
      if (isAlreadyIn(error)) setState('already');
      else setSubmitError(error instanceof Error ? error.message : 'Could not complete the request');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Joining with a Jellyfin-compatible server. Errors are thrown back so the
  // sign-in form can show them where the person typed (a wrong password, a
  // missing PIN).
  // A new account the invitation makes: the same request, with a password instead of a sign-in.
  const handleNewJellyfinAccount = async (password: string) => {
    if (!username.trim()) {
      setUsernameError('Username is required');
      throw new Error('Pick a username first');
    }
    setSubmitError(null);
    try {
      const result = await inviteApi.submitNewJellyfinAccountRequest(inviteCode, username.trim(), password);
      const requestEmail = result?.email || '';
      saveToStorage({ username: username.trim(), email: requestEmail });
      setEmail(requestEmail);
      showAfterSubmit(result);
    } catch (error) {
      if (error instanceof InviteApiError && error.code === 'USERNAME_EXISTS') {
        setUsernameError('This username is already taken');
        setUsernameConfirmed(false);
      }
      throw error;
    }
  };

  const handleJellyfinCredentials = async (credentials: JellyfinCredentials) => {
    if (!username.trim()) {
      setUsernameError('Username is required');
      throw new Error('Pick a username first');
    }
    setSubmitError(null);
    try {
      const result = await inviteApi.submitJellyfinRequest(inviteCode, username.trim(), credentials as unknown as Record<string, string>);
      const requestEmail = result?.email || '';
      saveToStorage({ username: username.trim(), email: requestEmail });
      setEmail(requestEmail);
      showAfterSubmit(result);
    } catch (error) {
      if (error instanceof InviteApiError) {
        if (error.code === 'USERNAME_EXISTS') {
          setUsernameError('This username is already taken');
          setUsernameConfirmed(false);
        }
        if (isAlreadyIn(error)) {
          setState('already');
          return;
        }
      }
      throw error;
    }
  };

  const handleAuthKey = async (authKey: string) => {
    if (!username.trim()) {
      setUsernameError('Username is required');
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const result = await inviteApi.submitRequest(inviteCode, username.trim(), authKey);

      // The server returns the request with email derived from Stremio
      const requestEmail = result?.email || '';

      // Save to localStorage
      saveToStorage({ username: username.trim(), email: requestEmail });
      setEmail(requestEmail);

      // Waiting for a yes - or, on an invitation that lets people in right away, already in
      showAfterSubmit(result);
    } catch (error) {
      if (error instanceof InviteApiError) {
        const code = error.code;

        if (code === 'EMAIL_EXISTS' || code === 'EMAIL_AND_USERNAME_EXIST') {
          setState('already');
        } else if (code === 'USERNAME_EXISTS') {
          setUsernameError('This username is already taken');
          setUsernameConfirmed(false); // Let them change the username
        } else if (error.message?.toLowerCase().includes('request already exists') || error.status === 409) {
          // Request already exists — recover by checking status
          saveToStorage({ username: username.trim() });
          try {
            // We need email to check status — try to get it from the error or from the stored state
            const savedData = localStorage.getItem(storageKey);
            const parsedEmail = savedData ? JSON.parse(savedData).email : null;
            if (parsedEmail) {
              const status = await inviteApi.checkStatus(inviteCode, parsedEmail, username.trim());
              setEmail(parsedEmail);
              if (status.status === 'completed') {
                setAddonsIn(addonsInOf(status)); setJoined(joinedOf(status));
                setState('completed');
              } else if (status.status === 'rejected') {
                setState('rejected');
              } else {
                setState('pending');
              }
            } else {
              setState('pending');
            }
          } catch {
            setState('pending');
          }
          return;
        } else if (error.message?.toLowerCase().includes('not active') || error.status === 400) {
          setState('disabled');
        } else {
          setSubmitError(error.message || 'Failed to submit request');
        }
      } else {
        setSubmitError('An unexpected error occurred');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle confirming the username before OAuth
  const handleConfirmUsername = () => {
    setUsernameError(null);
    if (!username.trim()) {
      setUsernameError('Username is required');
      return;
    }
    if (username.trim().length < 2) {
      setUsernameError('Username must be at least 2 characters');
      return;
    }
    setUsernameConfirmed(true);
  };

  // Handle new request (reset everything)
  const handleNewRequest = () => {
    clearStorage();
    setUsername('');
    setEmail('');
    setUsernameError(null);
    setSubmitError(null);
    setUsernameConfirmed(false);
    setState('form');
  };

  // Determine if we should show the "New Request" button
  const showNewRequestButton =
    state !== 'loading' &&
    state !== 'form' &&
    state !== 'not-found';

  // Render content based on state
  const renderContent = () => {
    switch (state) {
      case 'loading':
        return (
          <div className="animate-pulse space-y-4">
            <div
              className="h-20 rounded-2xl"
              style={{ backgroundColor: 'var(--color-surface)' }}
            />
            <div
              className="h-40 rounded-2xl"
              style={{ backgroundColor: 'var(--color-surface)' }}
            />
          </div>
        );

      case 'not-found':
        return <StatusCards.NotFound />;

      case 'disabled':
        return <StatusCards.Disabled />;

      case 'form': {
        const stepNow = usernameConfirmed ? 2 : 1;
        const steps = ['Pick a name', 'Sign in with your app', inviteInfo?.autoApprove ? 'You’re in right away' : 'The person who runs it says yes'];
        const facts: string[] = [];
        if (inviteInfo?.maxUses && inviteInfo.maxUses > 0) facts.push(`${inviteInfo.currentUses} of ${inviteInfo.maxUses} used`);
        if (inviteInfo) {
          facts.push(inviteInfo.expiresAt ? `ends ${formatDistanceToNow(new Date(inviteInfo.expiresAt), { addSuffix: true })}` : 'never ends');
        }
        return (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.3 }}
          >
            <PubCard>
              {/* Who invited you, and to what */}
              <div className="flex gap-3 items-center mb-3">
                <span className="flex-none w-3 rounded-[5px]" style={{ height: 44, background: 'var(--color-primary)' }} />
                <div className="min-w-0">
                  <h2 className="font-bold text-lg" style={{ color: 'var(--color-text)' }}>
                    You&rsquo;re invited to {groupName || 'SlickSync'}
                  </h2>
                  {facts.length > 0 && (
                    <p className="text-[13px]" style={{ color: 'var(--color-text-muted)' }}>{facts.join(' · ')}</p>
                  )}
                </div>
              </div>

              {/* The three steps, the one you are on lit */}
              <ol className="mb-3">
                {steps.map((t, i) => (
                  <li
                    key={t}
                    className="flex gap-3 items-center py-2.5"
                    style={i === 0 ? undefined : { borderTop: '1px solid var(--color-surface-border)' }}
                  >
                    <span
                      className="w-[26px] h-[26px] rounded-full flex items-center justify-center font-bold text-[13px] flex-none"
                      style={i + 1 <= stepNow
                        ? { background: 'var(--color-primary-solid)', color: 'var(--color-on-primary-solid, #fff)' }
                        : { background: 'var(--color-bg)', color: 'var(--color-text-muted)', border: '1px solid var(--color-surface-border)' }}
                    >
                      {i + 1}
                    </span>
                    <span className="text-sm" style={{ color: i + 1 <= stepNow ? 'var(--color-text)' : 'var(--color-text-muted)' }}>{t}</span>
                  </li>
                ))}
              </ol>

              {/* Step 1: your name */}
              <div className="space-y-4">
                <PubField label="Your name" htmlFor="invite-username">
                  {(() => {
                    const nameField = (
                  <input
                    id="invite-username"
                    type="text"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      setUsernameError(null);
                      if (usernameConfirmed) setUsernameConfirmed(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirmUsername();
                      }
                    }}
                    placeholder="How you’ll appear to the others"
                    required
                    disabled={isSubmitting}
                    className={`slicksync-input w-full px-4 py-3 rounded-xl transition-all duration-200 focus:outline-none ${usernameError ? 'bd-err' : 'bd-ok'}`}
                    style={{
                      backgroundColor: 'var(--color-bg)',
                      color: 'var(--color-text)',
                    }}
                  />
                    );
                    return isTV ? <TVFocusable onEnterPress={() => document.getElementById('invite-username')?.focus()}>{nameField}</TVFocusable> : nameField;
                  })()}
                  {usernameError && (
                    <motion.p
                      className="mt-2 text-sm"
                      style={{ color: 'var(--color-error)' }}
                      initial={{ opacity: 0, y: -5 }}
                      animate={{ opacity: 1, y: 0 }}
                    >
                      {usernameError}
                    </motion.p>
                  )}
                </PubField>

                {/* Step 2: sign in with your app (shown after the name is confirmed) */}
                {!usernameConfirmed ? (
                  (() => {
                    const continueButton = (
                      <PubButton primary onClick={handleConfirmUsername} disabled={!username.trim() || isSubmitting}>
                        Continue
                      </PubButton>
                    );
                    return isTV ? <TVFocusable onEnterPress={() => { if (username.trim() && !isSubmitting) handleConfirmUsername(); }}>{continueButton}</TVFocusable> : continueButton;
                  })()
                ) : (
                  <motion.div
                    className="space-y-4"
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3 }}
                  >
                    {submitError && (
                      <p
                        className="text-sm text-center px-4 py-3 rounded-xl"
                        role="alert"
                        style={{
                          color: 'var(--color-error)',
                          backgroundColor: 'var(--color-error-muted, rgba(239, 68, 68, 0.1))',
                        }}
                      >
                        {submitError}
                      </p>
                    )}
                    {/* Either provider can join, and the one picked here
                        decides what kind of user the invite creates. */}
                    {(() => {
                      const providers = ['stremio', 'nuvio', 'jellyfin'] as const;
                      const providerSeg = (
                        <PubSeg
                          value={joinProvider}
                          onChange={setJoinProvider}
                          options={[{ value: 'stremio', label: 'Stremio' }, { value: 'nuvio', label: 'Nuvio' }, { value: 'jellyfin', label: 'Jellyfin' }]}
                        />
                      );
                      // One stop on the remote: OK moves to the next app.
                      return isTV
                        ? <TVFocusable onEnterPress={() => setJoinProvider(providers[(providers.indexOf(joinProvider) + 1) % providers.length])}>{providerSeg}</TVFocusable>
                        : providerSeg;
                    })()}
                    <p className="text-xs text-center -mt-2" style={{ color: 'var(--color-text-subtle)' }}>Jellyfin also covers AIOStreams and AIOMetadata.</p>

                    {joinProvider === 'jellyfin' ? (
                      <div className="space-y-3">
                        {jellyfinOffer && (
                          (() => {
                            const modeSeg = (
                              <PubSeg
                                value={jellyfinMode}
                                onChange={setJellyfinMode}
                                options={[{ value: 'new', label: 'Make me an account' }, { value: 'existing', label: 'I already have one' }]}
                              />
                            );
                            return isTV ? <TVFocusable onEnterPress={() => setJellyfinMode(jellyfinMode === 'new' ? 'existing' : 'new')}>{modeSeg}</TVFocusable> : modeSeg;
                          })()
                        )}
                        {jellyfinOffer && jellyfinMode === 'new' ? (
                          <NewJellyfinAccountForm server={jellyfinOffer.server} username={username.trim()} onSubmit={handleNewJellyfinAccount} />
                        ) : (
                          <>
                            <p className="text-sm text-center" style={{ color: 'var(--color-text-muted)' }}>
                              Sign in with the server you watch on - Jellyfin, or the media server AIOStreams or AIOMetadata runs for your apps.
                            </p>
                            <JellyfinSignIn
                              api={inviteApi.jellyfinSignIn(inviteCode)}
                              onSubmit={handleJellyfinCredentials}
                              submitLabel="Request access"
                              compact
                            />
                          </>
                        )}
                      </div>
                    ) : joinProvider === 'stremio' ? (
                      <StremioOAuthCard
                        onAuthKey={handleAuthKey}
                        onError={(msg) => setSubmitError(msg)}
                        isCompleting={isSubmitting}
                        title="Sign in with Stremio"
                        description="Connect your Stremio account to complete your request."
                      />
                    ) : (
                      <NuvioOAuthCard
                        inviteCode={inviteCode}
                        onApproved={handleNuvioApproved}
                        onError={(msg) => setSubmitError(msg)}
                        isCompleting={isSubmitting}
                      />
                    )}
                  </motion.div>
                )}
              </div>

              {/* Info text */}
              <p className="mt-5 text-xs text-center" style={{ color: 'var(--color-text-subtle)' }}>
                {inviteInfo?.autoApprove
                  ? 'You’re in as soon as you sign in.'
                  : 'Your request will be reviewed by the person who runs this.'}
              </p>
            </PubCard>
          </motion.div>
        );
      }

      case 'pending':
        return <StatusCards.Pending />;

      case 'rejected':
        return <StatusCards.Rejected />;

      case 'completed':
        return <StatusCards.Completed addonsIn={addonsIn} app={joined.app} welcome={joined.welcome} />;

      case 'already':
        return <StatusCards.AlreadySetUp />;

      default:
        return null;
    }
  };

  return (
    <Wrapper>
      <InviteLayout
        showNewRequestButton={showNewRequestButton}
        onNewRequest={handleNewRequest}
      >
        {renderContent()}
      </InviteLayout>
    </Wrapper>
  );
}