import { useEffect } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { isSignedInAtom, needsDobAtom, viewerHandleAtom } from "@/atoms/session";
import { sanitizeDestination, signUpDestination } from "@/lib/redirect";

/**
 * Shared by /login and /register: someone who already has a session has no
 * business on either form, so bounce them to their profile (or home, if
 * there's no handle yet). This has to run in an effect, not during render —
 * `navigate()` updates the router's Transitioner, and doing that while this
 * component is still rendering is exactly the "Cannot update a component
 * while rendering a different component" warning React emits.
 *
 * Depends on the primitives derived from the session (`isSignedInAtom`,
 * `viewerHandleAtom`), not the session object itself, whose identity changes
 * on every fetch/refetch — depending on the object would re-fire this effect,
 * and re-issue the same navigate, on every unrelated session update while a
 * redirect is already in flight.
 *
 * `replace: true` so the back button doesn't just redirect forward again.
 *
 * This is also the entire post-sign-in/sign-up redirect, not just the
 * already-signed-in-on-load case: `signInAtom`/`signUpAtom` (`atoms/auth.ts`)
 * don't navigate themselves — they wait for BetterAuth's session store to
 * update, which flows into `isSignedInAtom` and fires this same effect. That
 * is what fixes `register.tsx`'s old bug, where the submit handler called
 * `goToProfile()` directly *and* this effect fired once the session updated,
 * racing two navigations. Routing through one effect removes the race
 * instead of trying to sequence it.
 *
 * A hook, not an atom: it needs the router's `navigate`, and an atom that
 * imported the router would cycle through `main.tsx`.
 *
 * `redirectFromSearch` is the `?redirect=` param the signed-in gate set
 * (`use-require-signed-in.ts`): when present and sanitized, a *complete*
 * session is sent there instead of the profile. An incomplete one (no handle or
 * no date of birth) goes to `/welcome` with the param, and that page hands it
 * back here once the session is complete. Sending it anywhere else first would
 * only make `useRequireHandle` bounce it, and lose the destination.
 */
export function useRedirectWhenSignedIn(redirectFromSearch?: string | null): void {
  const navigate = useNavigate();
  const router = useRouter();
  const isSignedIn = useAtomValue(isSignedInAtom);
  const handle = useAtomValue(viewerHandleAtom);
  const needsDob = useAtomValue(needsDobAtom);

  useEffect(() => {
    if (!isSignedIn) return;

    // Read imperatively, deliberately NOT through a reactive location
    // subscription: this effect must fire on session changes only. Subscribing
    // to the location would re-run it on every navigation, and it would
    // ping-pong against `useRequireHandle` — profile → /welcome → profile →
    // … — for sessions that are incomplete (the E2E suite caught exactly
    // that as a session landing on its profile instead of /welcome). A stale
    // pathname by a few milliseconds is fine for the self-navigation guard
    // below.
    const { pathname } = router.state.location;

    const redirect = sanitizeDestination(redirectFromSearch);
    if (handle && !needsDob) {
      if (redirect) void navigate({ href: redirect, replace: true });
      else void navigate({ to: "/@{$username}", params: { username: handle }, replace: true });
    } else if (pathname !== "/welcome") {
      // Someone has to finish the sign-up first: without a handle there is not
      // even a profile URL to send them to. `/welcome` rather than `/` because
      // home would immediately bounce them here anyway via `useRequireHandle`,
      // and routing through the intermediate page just adds a visible flash of
      // a feed they cannot yet participate in. Skipped when the session is
      // already there: navigating to the same path would remount the route, and
      // the unmount resets the page's drafts (`resetHandleClaimAtom` in
      // atoms/handle-claim.ts), discarding a handle the person has already
      // typed. The E2E suite caught it as a lost fill before a handle claim.
      //
      // `.catch(() => {})`: the stub route tree in the component tests has no
      // `/welcome`, so the navigate rejects there; the real tree never does.
      // Handled so the rejection can't surface as an unhandled rejection in
      // the test process.
      void navigate({
        to: "/welcome",
        search: { redirect: signUpDestination(redirectFromSearch) },
        replace: true,
      }).catch(() => {});
    }
  }, [isSignedIn, handle, needsDob, navigate, redirectFromSearch, router]);
}
