/**
 * Clerk owns the session; auth.me supplies the verified MAPIT DB user.
 * Keep the original hook fields for existing consumers, with additive sync state.
 * A timeout exposes recovery controls, never authenticated application content.
 */
import { useClerk, useUser } from "@clerk/clerk-react";
import { trpc } from "@/lib/trpc";
import { useCallback, useEffect, useState } from "react";

const ACCOUNT_SYNC_TIMEOUT_MS = 5000;
const MAX_EMPTY_RESULTS = 4;

type UseAuthOptions = {
  redirectOnUnauthenticated?: boolean;
  redirectPath?: string;
};

export function useAuth(options?: UseAuthOptions) {
  const { redirectOnUnauthenticated = false, redirectPath = "/login" } =
    options ?? {};
  const { isLoaded: clerkLoaded, isSignedIn, user: clerkUser } = useUser();
  const { signOut } = useClerk();
  const utils = trpc.useUtils();
  const isClerkSignedIn = clerkLoaded && Boolean(isSignedIn);
  const clerkUserId = clerkUser?.id;

  // Preserve the marketing-page fallback if Clerk cannot initialize. This does
  // not manufacture a signed-in session or a verified DB user.
  const [clerkTimedOut, setClerkTimedOut] = useState(false);
  useEffect(() => {
    if (clerkLoaded) {
      setClerkTimedOut(false);
      return;
    }
    const timer = setTimeout(() => setClerkTimedOut(true), 3000);
    return () => clearTimeout(timer);
  }, [clerkLoaded]);

  const meQuery = trpc.auth.me.useQuery(undefined, {
    enabled: isClerkSignedIn,
    retry: 2,
    retryDelay: 1000,
    refetchOnWindowFocus: false,
    // auth.me can successfully return null during token hydration. React Query's
    // error retry does not cover that case. Count shared query results rather than
    // starting a separate retry loop for each of the many hook consumers.
    refetchInterval: query => {
      const row = query.state.data;
      const matchesIdentity = row && (
        row.clerkUserId === clerkUserId ||
        (!row.clerkUserId && row.openId === clerkUserId)
      );
      return isClerkSignedIn && query.state.status === "success" &&
        !matchesIdentity && query.state.dataUpdateCount < MAX_EMPTY_RESULTS
        ? 1000
        : false;
    },
  });

  // The query key stays unchanged for existing auth.me consumers. Never expose a
  // cached row belonging to a previous Clerk identity, including during sign-out.
  const row = meQuery.data;
  const user = isClerkSignedIn && row && (
    row.clerkUserId === clerkUserId ||
    (!row.clerkUserId && row.openId === clerkUserId)
  ) ? row : null;

  const [meTimedOut, setMeTimedOut] = useState(false);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  useEffect(() => {
    setMeTimedOut(false);
    if (!isClerkSignedIn || user) return;
    const timer = setTimeout(() => setMeTimedOut(true), ACCOUNT_SYNC_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [isClerkSignedIn, clerkUserId, user?.id, recoveryAttempt]);

  const syncFailed = isClerkSignedIn && !user && (meTimedOut || meQuery.isError);
  const authStatus = !clerkLoaded
    ? "clerk-loading"
    : !isClerkSignedIn
      ? "signed-out"
      : user
        ? "authenticated"
        : syncFailed
          ? "sync-error"
          : "syncing";
  const loading = (!clerkLoaded && !clerkTimedOut) ||
    (isClerkSignedIn && !user && !syncFailed);
  const error = meQuery.error ?? (syncFailed
    ? new Error("MAPIT could not connect to your account")
    : null);

  const refresh = useCallback(async () => {
    setRecoveryAttempt(attempt => attempt + 1);
    setMeTimedOut(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Resolve the caller after a short wait without abandoning the query: a
      // late successful response can still recover the page. Handle rejection
      // even if it arrives after the timeout (main has a fatal rejection handler).
      return await Promise.race([
        (async () => {
          // Refetch alone can join an indefinitely pending first request. An
          // explicit recovery attempt must be able to start a fresh request.
          await utils.auth.me.cancel();
          return meQuery.refetch({ throwOnError: false });
        })().catch(() => meQuery),
        new Promise<typeof meQuery>(resolve => {
          timer = setTimeout(() => resolve(meQuery), ACCOUNT_SYNC_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return meQuery;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, [meQuery, utils]);

  const logout = useCallback(async () => {
    await signOut();
    await utils.auth.me.cancel();
    utils.auth.me.setData(undefined, null);
  }, [signOut, utils]);

  useEffect(() => {
    try {
      localStorage.setItem("manus-runtime-user-info", JSON.stringify(user));
    } catch {
      // Storage restrictions must not prevent account recovery.
    }
  }, [user]);

  useEffect(() => {
    if (!redirectOnUnauthenticated || loading || !clerkLoaded) return;
    // A signed-in Clerk session with a missing DB row is a sync failure, not a
    // reason to restart login (and loop through the same SSO callback).
    if (isClerkSignedIn || user) return;
    if (typeof window === "undefined") return;
    if (window.location.pathname === redirectPath) return;
    window.location.href = redirectPath;
  }, [redirectOnUnauthenticated, redirectPath, loading, clerkLoaded, isClerkSignedIn, user]);

  return {
    user,
    loading,
    error,
    isAuthenticated: isClerkSignedIn && Boolean(user),
    isClerkLoaded: clerkLoaded,
    isClerkSignedIn,
    authStatus,
    isSyncing: isClerkSignedIn && !user && meQuery.isFetching,
    refresh,
    logout,
  };
}
