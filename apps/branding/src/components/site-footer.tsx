import { LocaleMenu } from "@/components/locale-menu";
import { SocialLinks } from "@/components/social-links";
import { m } from "@/paraglide/messages.js";
import { privacyUrl, signInUrl, signUpUrl, termsUrl } from "@/lib/site";

/**
 * The footer: wordmark, tagline and socials on one row, the links and the
 * locale menu on the next. All of it on a single row is wider than the page in
 * French.
 */
export function SiteFooter() {
  return (
    <footer className="border-border/60 border-t">
      <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-10 sm:px-6">
        <div className="flex flex-col items-center gap-4 md:flex-row md:justify-between">
          <div className="flex items-center gap-2.5">
            <img src="/mytuums.svg" alt="" className="h-6 w-auto" />
            <span className="text-muted-foreground text-sm">{m.footer_tagline()}</span>
          </div>
          <SocialLinks />
        </div>
        <div className="flex flex-col items-center gap-4 md:flex-row md:justify-between">
          <nav
            aria-label={m.footer_nav_label()}
            className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 text-sm md:gap-x-4"
          >
            <a
              href={signUpUrl}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              {m.hero_cta_primary()}
            </a>
            <a
              href={signInUrl}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              {m.hero_cta_secondary()}
            </a>
            <a
              href={termsUrl}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              {m.footer_terms()}
            </a>
            <a
              href={privacyUrl}
              className="text-muted-foreground hover:text-foreground transition-colors"
            >
              {m.footer_privacy()}
            </a>
          </nav>
          <LocaleMenu />
        </div>
      </div>
    </footer>
  );
}
