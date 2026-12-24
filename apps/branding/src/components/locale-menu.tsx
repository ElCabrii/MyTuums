import { Button } from "@/components/ui/button";
import { getLocale, setLocale } from "@/paraglide/runtime.js";
import { m } from "@/paraglide/messages.js";

/**
 * The site's locale switcher: one button to the other language, named in that
 * language. `setLocale` writes Paraglide's cookie and reloads the document,
 * which is exactly what a statically-translated page wants.
 *
 * shortcut: two languages only. A third needs a menu again.
 */
export function LocaleMenu() {
  const next = getLocale() === "fr" ? "en" : "fr";

  return (
    <Button
      variant="ghost"
      size="sm"
      className="max-sm:px-2"
      lang={next}
      title={m.locale_label()}
      onClick={() => void setLocale(next)}
    >
      {/* A phone's header has room for "FR", not for "Français". */}
      <span aria-hidden="true" className="sm:hidden">
        {next.toUpperCase()}
      </span>
      <span className="max-sm:sr-only">
        {next === "fr" ? m.locale_french() : m.locale_english()}
      </span>
    </Button>
  );
}
