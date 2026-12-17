'use client';

import { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { userAuth, userPush, UserInfo, UserApiError } from '@/lib/user-api';
import { getPushHint, setPushHint } from '@/lib/pushHint';

const STORAGE_KEY = 'slicksync-user-auth';

// Signing out stops this device getting the person's notifications, and drops
// the copy of their session the service worker kept (lib/pushHint.ts) - on a
// shared device the next person would otherwise get them. Best effort.
async function forgetPersonPush(userId: string | null, authKey: string | null) {
  try {
    const hint = await getPushHint();
    if (hint?.kind !== 'person' || !userId || hint.userId !== userId) return;
    await setPushHint(null);
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub && authKey) await userPush.unsubscribe(userId, authKey, sub.endpoint);
  } catch {
    // a session that already ran out can't remove it; the hint is gone either way
  }
}

type Provider = 'stremio' | 'nuvio' | 'jellyfin';

// authKey holds the caller's own bearer credential for whichever provider:
// for Stremio, the real Stremio authKey; for Nuvio, a SlickSync-issued
// session token (never the raw Nuvio refresh token, which stays server-side
// only) obtained at login/validate. Previously Nuvio held nothing here at
// all - only userId + provider were needed to re-validate via
// /validate-nuvio, which meant a bare userId (visible to any other
// household member, or an admin) was sufficient to "restore" a session as
// literally anyone. Fixed to require real proof of possession, matching
// Stremio's existing model.
interface StoredAuth {
  userId: string;
  provider: Provider;
  authKey?: string;
  userInfo: UserInfo;
}

interface UserAuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  userId: string | null;
  provider: Provider | null;
  authKey: string | null;
  userInfo: UserInfo | null;
  error: string | null;
  errorCode: string | null;
  login: (authKey: string) => Promise<{ success: boolean; error?: string }>;
  loginNuvio: (code: string, deviceNonce: string, anonToken: string) => Promise<{ success: boolean; error?: string }>;
  loginJellyfin: (credentials: Record<string, string>) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  refreshUserInfo: () => Promise<void>;
  /** Changes what the page knows about the person right away (their new picture), and keeps it for the next load. */
  applyUserInfo: (patch: Partial<UserInfo>) => void;
  /** Becomes another of the person's own Nuvio profiles: the session token the server handed out for it. */
  switchNuvioProfile: (userId: string, sessionToken: string, user: Partial<UserInfo>) => Promise<void>;
  deleteAccount: () => Promise<{ success: boolean; error?: string }>;
}

const UserAuthContext = createContext<UserAuthContextType | null>(null);

interface UserAuthProviderProps {
  children: ReactNode;
}

export function UserAuthProvider({ children }: UserAuthProviderProps) {
  const [isLoading, setIsLoading] = useState(true);
  const [userId, setUserId] = useState<string | null>(null);
  const [provider, setProvider] = useState<Provider | null>(null);
  const [authKey, setAuthKey] = useState<string | null>(null);
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  // Load stored auth on mount
  useEffect(() => {
    const loadStoredAuth = async () => {
      if (typeof window === 'undefined') {
        setIsLoading(false);
        return;
      }

      const stored = localStorage.getItem(STORAGE_KEY);
      if (!stored) {
        setIsLoading(false);
        return;
      }

      try {
        const data: StoredAuth = JSON.parse(stored);
        // Older sessions predate the provider field - treat as Stremio,
        // same as the server's own `providerType || 'stremio'` default.
        const dataProvider: Provider = data.provider || 'stremio';
        // Both providers now require a real caller-held credential to
        // restore a session - a pre-fix Nuvio session with no stored token
        // can no longer be silently trusted, so it's dropped here same as
        // any other invalid stored session (falls through to a fresh login).
        if (!data.userId || !data.authKey) {
          localStorage.removeItem(STORAGE_KEY);
          setIsLoading(false);
          return;
        }

        // Validate the stored session
        const result = dataProvider === 'nuvio'
          ? await userAuth.validateNuvio(data.userId, data.authKey)
          : dataProvider === 'jellyfin'
          ? await userAuth.validateJellyfin(data.userId, data.authKey)
          : await userAuth.validate(data.authKey, data.userId);

        if (result.valid) {
          // Nuvio reissues a fresh session token on every successful
          // validate (sliding expiry) - use that going forward, not the
          // one that was just spent.
          // Every provider now hands back a fresh session token; a Stremio
          // sign-in from before that still holds the Stremio key itself, and
          // swaps it for the token here.
          const currentAuthKey = ('sessionToken' in result && result.sessionToken) ? result.sessionToken : data.authKey;
          setUserId(data.userId);
          setProvider(dataProvider);
          setAuthKey(currentAuthKey || null);
          setUserInfo(data.userInfo);

          // Refresh user info in background
          try {
            const freshInfo = await userAuth.getUserInfo(data.userId, currentAuthKey);
            setUserInfo(freshInfo);
            // Update storage with fresh info
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
              userId: data.userId,
              provider: dataProvider,
              authKey: currentAuthKey,
              userInfo: freshInfo,
            }));
          } catch {
            // Use cached info if refresh fails
          }
        } else {
          // Invalid session - clear storage
          localStorage.removeItem(STORAGE_KEY);
          setError(result.error || 'Session expired');
          setErrorCode(result.errorCode || null);
        }
      } catch (err) {
        // Only the server saying no (401/403/404) ends a session. A dropped
        // connection, a rate limit or a server hiccup keeps it: the saved
        // sign-in is used as it is, and every request it makes is still
        // checked by the server.
        const rejected = err instanceof UserApiError && [401, 403, 404].includes(err.status);
        let stored: StoredAuth | null = null;
        try { stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { /* unreadable: start over */ }
        if (!rejected && stored?.userId && stored.authKey) {
          setUserId(stored.userId);
          setProvider(stored.provider || 'stremio');
          setAuthKey(stored.authKey);
          setUserInfo(stored.userInfo);
        } else {
          localStorage.removeItem(STORAGE_KEY);
          if (err instanceof UserApiError) {
            setError(err.message);
          }
        }
      } finally {
        setIsLoading(false);
      }
    };

    loadStoredAuth();
  }, []);

  // The sign-in answers carry only the basics, so right after one the saved
  // info has no Gravatar choice yet and the person's own avatar would show
  // initials until the next page load. Fetch the full info once, quietly.
  const fillInfoAfterSignIn = useCallback(async (signedInId: string, signedInProvider: Provider, key: string) => {
    try {
      const freshInfo = await userAuth.getUserInfo(signedInId, key);
      setUserInfo(freshInfo);
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        userId: signedInId,
        provider: signedInProvider,
        authKey: key,
        userInfo: freshInfo,
      }));
    } catch {
      // Keep the basics from the sign-in; the next load fills the rest.
    }
  }, []);

  // Login with Stremio auth key
  const login =useCallback(async (newAuthKey: string): Promise<{ success: boolean; error?: string }> => {
    setIsLoading(true);
    setError(null);
    setErrorCode(null);

    try {
      const result = await userAuth.authenticate(newAuthKey);

      if (result.success && result.userId && result.userInfo) {
        // The Stremio key stays on the server; this browser keeps a SlickSync
        // session token instead (an older server sends none: keep the key).
        const sessionKey = result.sessionToken || newAuthKey;
        setUserId(result.userId);
        setProvider('stremio');
        setAuthKey(sessionKey);
        setUserInfo(result.userInfo);

        // Store in localStorage
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          userId: result.userId,
          provider: 'stremio',
          authKey: sessionKey,
          userInfo: result.userInfo,
        }));
        void fillInfoAfterSignIn(result.userId, 'stremio', sessionKey);

        return { success: true };
      } else {
        const errorMsg = result.error || 'Authentication failed';
        setError(errorMsg);
        setErrorCode(result.errorCode || null);
        return { success: false, error: errorMsg };
      }
    } catch (err) {
      let errorMsg = 'Authentication failed';
      if (err instanceof UserApiError) {
        errorMsg = err.message;
        setError(errorMsg);
      } else {
        setError(errorMsg);
      }
      return { success: false, error: errorMsg };
    } finally {
      setIsLoading(false);
    }
  }, [fillInfoAfterSignIn]);

  // Login with a completed Nuvio device-code exchange. The exchange result
  // proves identity to the SERVER, which issues a SlickSync session token
  // in response - that token (not the raw Nuvio refresh token, which never
  // leaves the server) is what's held client-side from here on, the same
  // role Stremio's authKey plays.
  const loginNuvio = useCallback(async (code: string, deviceNonce: string, anonToken: string): Promise<{ success: boolean; error?: string }> => {
    setIsLoading(true);
    setError(null);
    setErrorCode(null);

    try {
      const result = await userAuth.authenticateNuvio(code, deviceNonce, anonToken);

      if (result.success && result.userId && result.userInfo && result.sessionToken) {
        setUserId(result.userId);
        setProvider('nuvio');
        setAuthKey(result.sessionToken);
        setUserInfo(result.userInfo);

        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          userId: result.userId,
          provider: 'nuvio',
          authKey: result.sessionToken,
          userInfo: result.userInfo,
        }));
        void fillInfoAfterSignIn(result.userId, 'nuvio', result.sessionToken);

        return { success: true };
      } else {
        const errorMsg = result.error || 'Authentication failed';
        setError(errorMsg);
        setErrorCode(result.errorCode || null);
        return { success: false, error: errorMsg };
      }
    } catch (err) {
      let errorMsg = 'Authentication failed';
      if (err instanceof UserApiError) {
        errorMsg = err.message;
        setError(errorMsg);
      } else {
        setError(errorMsg);
      }
      return { success: false, error: errorMsg };
    } finally {
      setIsLoading(false);
    }
  }, [fillInfoAfterSignIn]);

  // Login through a Jellyfin-compatible server. Same session model as
  // Nuvio: the server signs in, and the browser keeps only the SlickSync
  // session token it issues.
  const loginJellyfin = useCallback(async (credentials: Record<string, string>): Promise<{ success: boolean; error?: string }> => {
    setError(null);
    setErrorCode(null);
    try {
      const result = await userAuth.authenticateJellyfin(credentials);
      if (result.success && result.userId && result.userInfo && result.sessionToken) {
        setUserId(result.userId);
        setProvider('jellyfin');
        setAuthKey(result.sessionToken);
        setUserInfo(result.userInfo);
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          userId: result.userId,
          provider: 'jellyfin',
          authKey: result.sessionToken,
          userInfo: result.userInfo,
        }));
        void fillInfoAfterSignIn(result.userId, 'jellyfin', result.sessionToken);
        return { success: true };
      }
      const errorMsg = result.error || 'Authentication failed';
      setErrorCode(result.errorCode || null);
      return { success: false, error: errorMsg };
    } catch (err) {
      const errorMsg = err instanceof UserApiError ? err.message : 'Authentication failed';
      return { success: false, error: errorMsg };
    }
  }, [fillInfoAfterSignIn]);

  // Logout
  const logout = useCallback(() => {
    void forgetPersonPush(userId, authKey);
    setUserId(null);
    setProvider(null);
    setAuthKey(null);
    setUserInfo(null);
    setError(null);
    setErrorCode(null);
    localStorage.removeItem(STORAGE_KEY);
  }, [userId, authKey]);

  // Refresh user info
  const refreshUserInfo = useCallback(async () => {
    if (!userId) return;

    try {
      const freshInfo = await userAuth.getUserInfo(userId, authKey || undefined);
      setUserInfo(freshInfo);

      // Update storage
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        userId,
        provider: provider || 'stremio',
        authKey,
        userInfo: freshInfo,
      }));
    } catch (err) {
      console.error('Failed to refresh user info:', err);
    }
  }, [userId, provider, authKey]);

  const applyUserInfo = useCallback((patch: Partial<UserInfo>) => {
    setUserInfo((current) => {
      if (!current) return current;
      const next = { ...current, ...patch };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ userId: current.id, provider: provider || 'stremio', authKey, userInfo: next }));
      } catch { /* the change shows now; the next load reads it from the server */ }
      return next;
    });
  }, [provider, authKey]);

  // Moving to another profile of the same Nuvio login. The server issued a
  // session for that profile only; from here on every call is theirs.
  const switchNuvioProfile = useCallback(async (newUserId: string, sessionToken: string, user: Partial<UserInfo>) => {
    setUserId(newUserId);
    setProvider('nuvio');
    setAuthKey(sessionToken);
    setUserInfo((current) => {
      const next = { ...(current || {}), ...user, id: newUserId } as UserInfo;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ userId: newUserId, provider: 'nuvio', authKey: sessionToken, userInfo: next }));
      } catch { /* kept for this tab only */ }
      return next;
    });
    // The switch answer carries the basics; the rest (group, Gravatar) is read now.
    void fillInfoAfterSignIn(newUserId, 'nuvio', sessionToken);
  }, [fillInfoAfterSignIn]);

  // Self-service "delete my account" - permanently removes only this user's
  // own row and data. logout()'s local cleanup runs regardless of provider
  // since there's nothing left server-side to keep a session valid against.
  const deleteAccount = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    if (!userId || !provider) {
      return { success: false, error: 'Not signed in' };
    }
    try {
      await userAuth.deleteAccount(userId, provider, authKey || undefined);
      logout();
      return { success: true };
    } catch (err) {
      const errorMsg = err instanceof UserApiError ? err.message : 'Failed to delete account';
      return { success: false, error: errorMsg };
    }
  }, [userId, provider, authKey, logout]);

  const value: UserAuthContextType = {
    isAuthenticated: !!userId && (provider === 'nuvio' || !!authKey),
    isLoading,
    userId,
    provider,
    authKey,
    userInfo,
    error,
    errorCode,
    login,
    loginNuvio,
    loginJellyfin,
    logout,
    refreshUserInfo,
    applyUserInfo,
    switchNuvioProfile,
    deleteAccount,
  };

  return (
    <UserAuthContext.Provider value={value}>
      {children}
    </UserAuthContext.Provider>
  );
}

export function useUserAuth() {
  const context = useContext(UserAuthContext);
  if (!context) {
    throw new Error('useUserAuth must be used within a UserAuthProvider');
  }
  return context;
}

// Helper hook to get auth headers for API calls
export function useUserAuthHeaders() {
  const { userId, authKey, provider } = useUserAuth();

  return {
    userId,
    authKey,
    provider,
    isReady: !!userId,
  };
}
