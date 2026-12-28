import { createFileRoute, getRouteApi, useNavigate } from "@tanstack/react-router";
import { useEffect, type FormEvent } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { authErrorAtom, authPendingAtom } from "@/atoms/auth";
import {
  claimWelcomeFieldsAtom,
  dateOfBirthDraftAtom,
  handleDraftAtom,
  resetHandleClaimAtom,
  welcomeValidationAtom,
} from "@/atoms/handle-claim";
import { isSignedInAtom, needsDobAtom, needsHandleAtom, sessionPendingAtom } from "@/atoms/session";
import { useRedirectWhenSignedIn } from "@/hooks/use-redirect-when-signed-in";
import { localizeAuthError } from "@/lib/auth-error-message";
import { ErrorBanner } from "@/components/error-banner";
import { PageCard } from "@/components/page-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AtSign, Calendar, Check, Loader2 } from "lucide-react";
import { m } from "@/paraglide/messages.js";
import * as z from "zod/mini";
import { pageHead } from "@/lib/document-head";
import { signUpDestination } from "@/lib/redirect";

export const Route = createFileRoute("/welcome")({
  head: () => pageHead(m.welcome_title(), m.welcome_document_description(), "/welcome"),
  component: WelcomePage,
  // `redirect` is where the person was going, as on `/login`: written by
  // `useRequireHandle`, and sanitized before any navigation honours it.
  validateSearch: (search) => welcomeSearchSchema.parse(search),
});

const welcomeSearchSchema = z.object({ redirect: z.optional(z.string()) });

const routeApi = getRouteApi("/welcome");

/**
 * Where a sign-up finishes becoming a complete account.
 *
 * OAuth gives us a name, an email and an avatar but no handle — and this app's
 * profile URLs, follow lists and profile lookups are all keyed on
 * one. And every account must declare a date of birth to stand against the
 * 15+ rule (see `needsDobAtom`), which a social sign-up and any pre-rule
 * account has not done. `useRequireHandle` (mounted in `__root.tsx`) sends any
 * incomplete session here and keeps it here; this is the page that lets it
 * leave. Each field renders only when that half of the session is missing.
 *
 * Exported (rather than file-private like the other split routes) ON PURPOSE.
 * Moving this component to `src/components/` — the pattern that lets the
 * router code-split the route — changed the dev-bundle module execution order
 * enough to re-open a controlled-input race the welcome E2E spec drives:
 * Playwright's `fill` sets the DOM value and dispatches `input` in two steps,
 * and a re-render landing between them (here: the header badge query's 403
 * settling) resets the field to the draft atom's still-empty value, so the
 * form never submits and the claim never fires (chased for a full afternoon;
 * the spec failed deterministically in suite context, passed under tracing,
 * and stopped the moment the component moved back). The chunk this route
 * costs the entry bundle is the price of that determinism; re-splitting it
 * needs the fill race understood first.
 */
export function WelcomePage() {
  const navigate = useNavigate();
  const { redirect: redirectFromSearch } = routeApi.useSearch();
  const isSignedIn = useAtomValue(isSignedInAtom);
  const isSessionPending = useAtomValue(sessionPendingAtom);

  /**
   * This is the whole exit from this page, and it is reused rather than
   * reimplemented on purpose.
   *
   * `useRedirectWhenSignedIn` sends a *complete* session to `?redirect=` or its
   * profile, and any other to `/welcome` — a no-op while we're already here. So
   * it covers both reasons to leave with one rule: arriving complete already (a
   * bookmark, a back button), and completing the account just now.
   *
   * The first version of this page navigated from the submit handler *and*
   * ran a separate `!needsHandle → "/"` guard. Both fired the instant the
   * claim landed and the guard won, dropping people on the home feed instead
   * of their new profile. That is the same double-navigation race
   * `register.tsx` had, and the fix is the same one: exactly one effect owns
   * the redirect, and actions only change the session.
   */
  useRedirectWhenSignedIn(redirectFromSearch);

  /**
   * The one case the hook above can't cover — it only acts on sessions that
   * exist. Someone signed out who types this URL has nothing to claim.
   *
   * `isSessionPending` first, and that matters: `isSignedInAtom` reads false
   * while BetterAuth's first `/get-session` is still in flight, so on a cold
   * load this would fire against a session that simply hasn't arrived yet and
   * eject a signed-in person to `/login`.
   *
   * The destination goes along: a session can end here, midway through a native
   * app's sign-in.
   */
  useEffect(() => {
    if (isSessionPending) return;
    if (isSignedIn) return;
    const redirect = signUpDestination(redirectFromSearch);
    void navigate({ to: "/login", search: { redirect }, replace: true });
  }, [isSessionPending, isSignedIn, navigate, redirectFromSearch]);

  const needsHandle = useAtomValue(needsHandleAtom);
  const needsDob = useAtomValue(needsDobAtom);

  const [handle, setHandle] = useAtom(handleDraftAtom);
  const [dateOfBirth, setDateOfBirth] = useAtom(dateOfBirthDraftAtom);
  const validationError = useAtomValue(welcomeValidationAtom);
  const [error, setError] = useAtom(authErrorAtom);
  const isSubmitting = useAtomValue(authPendingAtom);
  const claimWelcomeFields = useSetAtom(claimWelcomeFieldsAtom);

  // Same lifetime rule as the auth forms (see atoms/auth-form.ts): reset on
  // unmount rather than scoping with a nested Provider, which would give this
  // subtree its own empty store and break the session reads above.
  const resetForm = useSetAtom(resetHandleClaimAtom);
  useEffect(() => resetForm, [resetForm]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();

    if (validationError) {
      setError(validationError);
      return;
    }

    // Deliberately does not navigate — see `useRedirectWhenSignedIn` above.
    await claimWelcomeFields();
  };

  /**
   * Nothing missing — this page has no business rendering.
   * `useRedirectWhenSignedIn` above is already moving them on;
   * returning null is what stops an empty form flashing up for a frame at
   * somebody who merely typed `/welcome` into the address bar.
   */
  if (!needsHandle && !needsDob) return null;

  return (
    <div className="container mx-auto max-w-md px-4 py-12">
      <PageCard className="space-y-6">
        <div className="space-y-2 text-center">
          {/* An account that already has its handle (it predates the 15+ rule)
              is here for the date of birth alone, and "Pick your handle" would
              describe a field the page does not render. */}
          <h1 className="text-2xl font-bold tracking-tight">
            {needsHandle ? m.welcome_title() : m.welcome_dob_title()}
          </h1>
          <p className="text-muted-foreground text-sm">
            {needsHandle ? m.welcome_subtitle() : m.welcome_dob_subtitle()}
          </p>
        </div>

        {error && (
          <ErrorBanner
            title={needsHandle ? m.welcome_claim_failed() : m.welcome_dob_claim_failed()}
            message={localizeAuthError(error)}
          />
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {needsHandle && (
            <div className="space-y-2">
              <label
                htmlFor="handle"
                className="text-muted-foreground text-xs font-semibold tracking-wider uppercase"
              >
                {m.auth_field_username()}
              </label>
              <div className="relative">
                <AtSign className="text-muted-foreground absolute top-3 left-3.5 h-4 w-4" />
                <Input
                  id="handle"
                  type="text"
                  placeholder={m.auth_field_username_placeholder()}
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  className="bg-background/50 h-10 pl-10"
                  autoComplete="username"
                  autoFocus
                  required
                />
              </div>
              <p className="text-muted-foreground text-xs">{m.welcome_handle_hint()}</p>
            </div>
          )}

          {needsDob && (
            <div className="space-y-2">
              <label
                htmlFor="dateOfBirth"
                className="text-muted-foreground text-xs font-semibold tracking-wider uppercase"
              >
                {m.auth_field_date_of_birth()}
              </label>
              <div className="relative">
                <Calendar className="text-muted-foreground absolute top-3 left-3.5 h-4 w-4" />
                <Input
                  id="dateOfBirth"
                  type="date"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                  className="bg-background/50 h-10 pl-10"
                  autoComplete="bday"
                  required
                />
              </div>
              <p className="text-muted-foreground text-xs">{m.welcome_dob_hint()}</p>
            </div>
          )}

          <Button
            type="submit"
            className="mt-2 h-11 w-full gap-2 rounded-2xl text-base font-medium"
            disabled={isSubmitting}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{m.welcome_claiming()}</span>
              </>
            ) : (
              <>
                <Check className="h-4 w-4" />
                <span>{needsHandle ? m.welcome_claim() : m.welcome_dob_claim()}</span>
              </>
            )}
          </Button>
        </form>
      </PageCard>
    </div>
  );
}
