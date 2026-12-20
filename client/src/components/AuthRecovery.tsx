import { useState } from "react";
import { Button } from "./ui/button";

type AuthRecoveryProps = {
  onRetry: () => Promise<unknown>;
  onSignOut: () => Promise<unknown>;
};

/** Signed in to Clerk, but no verified MAPIT account is available yet. */
export function AuthRecovery({ onRetry, onSignOut }: AuthRecoveryProps) {
  const [action, setAction] = useState<"retry" | "sign-out" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const runAction = async (nextAction: "retry" | "sign-out") => {
    setAction(nextAction);
    setActionError(null);
    try {
      await (nextAction === "retry" ? onRetry() : onSignOut());
    } catch {
      setActionError(nextAction === "sign-out"
        ? "Sign-out could not be completed. Please try again."
        : "Your account could not be loaded. Please try again.");
    } finally {
      setAction(null);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-6">
      <div className="max-w-md w-full rounded-xl border border-border bg-card p-8 text-center space-y-5" role="alert">
        <h1 className="text-2xl font-semibold">MAPIT could not connect to your account</h1>
        <p className="text-sm text-muted-foreground">
          You are signed in, but the MAPIT server is unavailable or your account could not be loaded.
        </p>
        <p className="text-sm text-muted-foreground">
          Retry to load your account without signing in again, or sign out explicitly.
        </p>
        <div className="flex flex-col gap-3">
          <Button disabled={action !== null} onClick={() => { void runAction("retry"); }}>
            {action === "retry" ? "Retrying…" : "Retry"}
          </Button>
          <Button variant="outline" disabled={action !== null} onClick={() => { void runAction("sign-out"); }}>
            {action === "sign-out" ? "Signing out…" : "Sign out"}
          </Button>
        </div>
        {actionError && <p className="text-sm text-destructive">{actionError}</p>}
      </div>
    </div>
  );
}
