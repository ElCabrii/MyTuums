import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useAtomValue, useSetAtom } from "jotai";
import { authErrorAtom } from "@/atoms/auth";
import { isSignedInAtom, sessionPendingAtom } from "@/atoms/session";
import { localizeOAuthError } from "@/lib/auth-error-message";
import { promptOneTap } from "@/lib/one-tap";

/**
 * Offers Google One Tap on the sign-in pages.
 *
 * Waits for the session to resolve before prompting: `sessionPendingAtom` is
 * true on first paint, and prompting during that window would show "sign in
 * with Google" to somebody who is already signed in and about to be redirected
 * away by `useRedirectWhenSignedIn`.
 *
 * A refused sign-in ends like a refused OAuth redirect: a banned account goes to
 * `/banned`, and any other reason shows in the form's own error banner.
 *
 * The effect deliberately does not depend on anything that changes afterwards,
 * so the prompt is offered once per visit rather than re-armed on every
 * session refetch — Google's own exponential backoff assumes it is asked once.
 */
export function useOneTap(): void {
  const isSignedIn = useAtomValue(isSignedInAtom);
  const isPending = useAtomValue(sessionPendingAtom);

  const setError = useSetAtom(authErrorAtom);
  const navigate = useNavigate();

  useEffect(() => {
    if (isPending || isSignedIn) return;
    promptOneTap((reason) => {
      if (reason === "BANNED_USER") void navigate({ to: "/banned", replace: true });
      // "account not linked" here is `account_not_linked` on the redirect.
      else setError(localizeOAuthError(reason.replaceAll(" ", "_")));
    });
  }, [isPending, isSignedIn, setError, navigate]);
}
