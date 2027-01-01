import { lazy, Suspense } from "react";
import { Link } from "@tanstack/react-router";
import { useSetAtom } from "jotai";
import { changelogOpenAtom } from "@/atoms/changelog";
import type { BuiltChangelog } from "@/build/changelog";
import { m } from "@/paraglide/messages.js";
import { APP_CHANGELOG } from "@/lib/app-version";
import { AnalyticsPreferencesButton } from "@/components/analytics-consent";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";

// The locale switcher is the only footer control that pulls in popover
// machinery (floating-ui + focus management); lazy-loading it keeps the
// wordmark and simple links/buttons static. The fallback reserves the locale
// control's button footprint so the legal row does not move when it mounts.
const FooterLocaleMenu = lazy(() =>
  import("@/components/footer-locale-menu").then((mod) => ({ default: mod.FooterLocaleMenu })),
);

const localeMenuPlaceholder = <span aria-hidden="true" className="inline-flex h-8 min-w-32" />;

/**
 * The site-wide footer: wordmark, copyright, legal links, and the lazy-loaded
 * locale switcher. Rendered by `__root.tsx` on every route, signed in or not.
 */
export function Footer({ changelog: { current } = APP_CHANGELOG }: { changelog?: BuiltChangelog }) {
  const openChangelog = useSetAtom(changelogOpenAtom);

  return (
    <footer className="bg-background mt-auto w-full border-t py-6 md:py-8">
      <div className="text-muted-foreground flex w-full flex-col items-start justify-between gap-4 px-4 text-sm sm:px-8 md:flex-row md:items-center">
        <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 md:w-auto">
          <img
            src="/mytuums.svg"
            alt={m.app_logo_alt()}
            width={2048}
            height={2048}
            className="h-5 w-auto"
          />
          <span className="text-foreground font-semibold">MyTuums</span>
          {current.notes ? (
            <button
              type="button"
              className="hover:text-foreground focus-visible:ring-ring rounded-sm py-1 text-xs outline-none hover:underline focus-visible:ring-2"
              aria-label={m.changelog_dialog_title({ version: current.version })}
              onClick={() => openChangelog(true)}
            >
              {`v${current.version}`}
            </button>
          ) : (
            <span className="text-xs">{`v${current.version}`}</span>
          )}
          <span className="min-w-0 break-words">
            {m.footer_copyright({ year: String(new Date().getFullYear()) })}
          </span>
        </div>
        <div className="flex w-full flex-wrap items-center justify-start gap-x-4 gap-y-2 sm:gap-x-6 md:w-auto md:justify-end">
          <Link to="/" className="hover:text-foreground py-0.5 hover:underline">
            {m.nav_home()}
          </Link>
          <Link to="/discover" className="hover:text-foreground py-0.5 hover:underline">
            {m.nav_discover()}
          </Link>
          <Link to="/privacy" className="hover:text-foreground py-0.5 hover:underline">
            {m.legal_privacy_policy()}
          </Link>
          <Link to="/terms" className="hover:text-foreground py-0.5 hover:underline">
            {m.legal_terms_of_service()}
          </Link>
          <Link to="/mentions-legales" className="hover:text-foreground py-0.5 hover:underline">
            {m.legal_notice()}
          </Link>
          <AnalyticsPreferencesButton className="hover:text-foreground py-0.5 hover:underline" />
          <LazyErrorBoundary fallback={localeMenuPlaceholder}>
            <Suspense fallback={localeMenuPlaceholder}>
              <FooterLocaleMenu />
            </Suspense>
          </LazyErrorBoundary>
        </div>
      </div>
    </footer>
  );
}
