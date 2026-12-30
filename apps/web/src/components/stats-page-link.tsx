import { ExternalLink } from "lucide-react";
import { STATS_ORIGIN, statsPageUrl } from "@/lib/riot-match";
import { m } from "@/paraglide/messages.js";

/** "LoL EUW", as a link to that game's public page of an account. */
export function StatsPageLink({ name, publicPath }: { name: string; publicPath: string }) {
  const label = m.riot_stats_link({ game: name, site: new URL(STATS_ORIGIN).host });
  return (
    <a
      href={statsPageUrl(publicPath)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      title={label}
      // Above the trigger that covers the profile's card.
      className="text-link focus-visible:ring-ring relative z-10 inline-flex items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-2"
    >
      {name}
      <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  );
}
