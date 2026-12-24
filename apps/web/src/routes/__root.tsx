import { createRootRoute, HeadContent, Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { useAtomValue } from "jotai";
import { GlobalDialogs } from "@/components/global-dialogs";
import { Footer } from "@/components/footer";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import { NotFoundPage } from "@/components/not-found-page";
import { LegalConsentDialog } from "@/components/legal-consent-dialog";
import { AnalyticsConsent } from "@/components/analytics-consent";
import { ChangelogDialog } from "@/components/changelog-dialog";
import { buttonVariants } from "@/components/ui/button";
import { themeClassEffect } from "@/atoms/theme";
import { localeDocumentEffect, localePreferenceEffect } from "@/atoms/locale";
import { isSignedInAtom, sessionSettledAtom, sessionSettledEffect } from "@/atoms/session";
import { useRequireHandle } from "@/hooks/use-require-handle";
import { useRequireSignedIn } from "@/hooks/use-require-signed-in";
import { fallbackHead } from "@/lib/document-head";
import { isReturningVisitor } from "@/lib/returning-visitor";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";

type SignedInShell = typeof import("@/components/signed-in-shell");
let loadedShell: SignedInShell | undefined;
async function loadSignedInShell() {
  loadedShell = await import("@/components/signed-in-shell");
  return loadedShell;
}
// This device has had a session: fetch the shell beside /get-session, not after it.
if (isReturningVisitor()) void loadSignedInShell().catch(() => undefined);

export const Route = createRootRoute({
  head: fallbackHead,
  component: RootLayout,
  // Rendered through this layout's own <Outlet/>, so an unmatched URL gets
  // the normal header/footer chrome instead of the router's bare default.
  notFoundComponent: NotFoundPage,
});

function RootLayout() {
  useEffect(() => {
    // index.html supplies metadata before the SPA can execute, so a cold load
    // is never an untitled document — and so no-JS crawlers still see unfurl
    // tags. HeadContent has committed the localized route metadata by the time
    // this effect runs; remove only those tagged fallbacks to leave a single
    // owner per tag afterward.
    document.querySelectorAll("[data-app-fallback]").forEach((el) => el.remove());
  }, []);

  // Mounts the theme side effect for the lifetime of the app — see
  // src/atoms/theme.ts. `atomEffect` atoms resolve to `void`; the value is
  // never used, only the subscription its `useAtomValue` establishes.
  useAtomValue(themeClassEffect);
  useAtomValue(localeDocumentEffect);

  // Applies the account's stored language on a device that has never chosen
  // one — see src/atoms/locale.ts. Unlike the theme, which `themeAtom` resolves
  // on read, this has to be an effect because switching locale reloads the
  // document.
  useAtomValue(localePreferenceEffect);

  // Latches `sessionSettledAtom` on the first /get-session landing. Mounted
  // here (before the splash branch below) so the latch is alive even while
  // the splash is the only thing on screen.
  useAtomValue(sessionSettledEffect);

  // Here rather than per-route so no future route can forget it: an OAuth
  // sign-up with no handle yet is sent to /welcome from wherever it lands.
  useRequireHandle();

  // The site is private — a signed-out visitor on any non-auth page is sent
  // to /login with their destination preserved in ?redirect=.
  useRequireSignedIn();

  // All reads live above the splash branch below — a hook called after a
  // conditional return would be a rules-of-hooks violation the moment the
  // splash unmounts.
  const settled = useAtomValue(sessionSettledAtom);
  const signedIn = useAtomValue(isSignedInAtom);
  const isMessagesTree = useRouterState({ select: (state) => state.location.pathname }).startsWith(
    "/messages",
  );

  // While the first /get-session is in flight this renders nothing: the
  // splash is static markup in index.html (`#app-splash`), already painted
  // before the bundle loaded and removed by `sessionSettledEffect` the moment
  // the session lands. `<Outlet/>` not rendering means no route fires its
  // queries against a session that is about to change under it — this is the
  // fix for the signed-out flash on cold load, see sessionSettledAtom.
  if (!settled) return <HeadContent />;

  // The header renders only for a real session — never the Log in / Register
  // chrome. Signed-out visitors (on /login and friends) get a bare page; see
  // header.tsx, which narrows `viewerAtom` rather than branching on it.

  return (
    <>
      <HeadContent />
      <div
        className={`bg-background text-foreground flex min-h-dvh flex-col antialiased ${signedIn ? "signed-in-shell" : "signed-out-shell"}`}
        // React capture also covers media in portaled full-size viewers.
        onDragStartCapture={(event) => {
          if (event.target instanceof Element && event.target.closest("img, video, audio")) {
            event.preventDefault();
          }
        }}
      >
        {signedIn && <SkipLink />}
        {signedIn && (
          <LazyErrorBoundary>
            {/* As tall as the header, so the page does not jump when it arrives. */}
            <SignedInPart
              name="SignedInHeader"
              placeholder={<div className="h-(--header-height) border-b" />}
            />
          </LazyErrorBoundary>
        )}
        <main id="main" className="flex-1 outline-none">
          <Outlet />
        </main>
        {/* The messages tree is a fixed-height app surface (its list and
            thread scroll inside their own panes); the footer would push it
            past the viewport and reintroduce page scroll. */}
        {!isMessagesTree && <Footer />}
        {signedIn && (
          <LazyErrorBoundary fallback={null}>
            <SignedInPart name="SignedInFooter" />
          </LazyErrorBoundary>
        )}
        <GlobalDialogs />
        {/* Mounted unconditionally: the dialog owns the whole decision — signed
            in, consent missing or stale, and not currently on one of the legal
            documents itself. Duplicating half of that here would let the two
            drift. */}
        <LegalConsentDialog />
        {/* Informational release notes yield to the mandatory legal gate, then
            remember dismissal per device. The dialog owns that decision. */}
        <ChangelogDialog />
        {/* This controller owns both the non-blocking consent banner and GA's
            lifecycle. With no build-time measurement id it renders nothing
            and performs no storage or network work. */}
        <AnalyticsConsent />
      </div>
    </>
  );
}

/**
 * One end of the signed-in shell. Not `lazy`: React keeps a Suspense
 * placeholder up for at least 300 ms, and this chunk is often here already.
 */
function SignedInPart({
  name,
  placeholder = null,
}: {
  name: keyof SignedInShell;
  placeholder?: ReactNode;
}) {
  const [shell, setShell] = useState(loadedShell);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (!shell) void loadSignedInShell().then(setShell, setError);
  }, [shell]);
  // For the error boundary around it.
  if (error) throw error;
  const Part = shell?.[name];
  return Part ? <Part /> : placeholder;
}

/** The first stop of the Tab key: past the header, straight to the page. */
function SkipLink() {
  return (
    <a
      href="#main"
      className={cn(
        buttonVariants(),
        "fixed top-2 left-2 z-50 -translate-y-20 focus:translate-y-0 motion-reduce:transition-none",
      )}
      onClick={(event) => {
        // Moves the focus only: following the hash would add a step to the Back button.
        event.preventDefault();
        const main = document.getElementById("main");
        if (!main) return;
        main.tabIndex = -1;
        main.focus();
      }}
    >
      {m.nav_skip_to_content()}
    </a>
  );
}
