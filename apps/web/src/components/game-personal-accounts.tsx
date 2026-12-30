import { useAtomValue } from "jotai";
import { cn } from "cn";
import { ownGameDataAtomFamily, type ProfileGamingAccount } from "@/atoms/gaming";
import { InfoTip } from "@/components/info-tip";
import { achievementCount } from "@/lib/achievement-count";
import { faceitLevel } from "@/lib/faceit-level";
import { formatPlaytime } from "@/lib/format";
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * What the viewer's own gaming accounts hold of this game. Extra to the page, so it
 * stays away while it loads, fails or has nothing to say.
 */
export function GamePersonalAccounts({ slug, className }: { slug: string; className?: string }) {
  const query = useAtomValue(ownGameDataAtomFamily(slug));
  if (!query.data || (query.isError && lostToError(query))) return null;
  const { items } = query.data;
  const [first] = items;
  if (!first) return null;
  // Several accounts of one provider: the heading names it, which leaves each line to the names.
  const sharedProvider =
    items.length > 1 && items.every(({ provider }) => provider === first.provider);
  const title = sharedProvider
    ? m.game_accounts_title_provider({ provider: PROVIDER_NAMES[first.provider] })
    : m.game_accounts_title();

  return (
    <section aria-labelledby="game-accounts" className={cn("text-sm", className)}>
      <div className="flex items-center gap-1">
        <h2 id="game-accounts" className="text-foreground font-bold">
          {title}
        </h2>
        <InfoTip label={m.settings_gaming_hint_label({ label: title })}>
          {m.game_accounts_hint()}
        </InfoTip>
      </div>
      <ul className="text-muted-foreground mt-1 space-y-2 sm:space-y-1">
        {items.map(({ linkId, provider, displayName, playtimeMinutes, achievements, faceit }) => {
          const isPlayed = playtimeMinutes !== null && playtimeMinutes > 0;
          const isOneOfSeveral = items.some(
            (other) => other.provider === provider && other.linkId !== linkId,
          );
          return (
            // One line beside the cover, where a second one could push the page down. Only a name
            // is ever cut there, never a number; below 640 px it wraps instead.
            <li
              key={linkId}
              className="flex flex-wrap items-baseline gap-x-3 text-xs sm:flex-nowrap"
            >
              <span className="text-foreground flex min-w-0 gap-1.5 text-sm">
                {!sharedProvider && <span className="shrink-0">{PROVIDER_NAMES[provider]}</span>}
                {isOneOfSeveral && (
                  <bdi className="[overflow-wrap:anywhere] sm:truncate" title={displayName}>
                    {displayName}
                  </bdi>
                )}
              </span>
              {isPlayed && (
                <span className="shrink-0">
                  {m.steam_summary_playtime({ time: formatPlaytime(playtimeMinutes, getLocale()) })}
                </span>
              )}
              {achievements && <span className="shrink-0">{achievementCount(achievements)}</span>}
              {faceit && <FaceitNumbers faceit={faceit} />}
              {/* Never "never played": Steam also answers 0 when it hides the play time. */}
              {provider === "steam" && !isPlayed && !achievements && (
                <span className="shrink-0">{m.game_accounts_in_library()}</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The level and Elo or, for somebody without them, how much they played there. */
function FaceitNumbers({ faceit }: { faceit: NonNullable<ProfileGamingAccount["faceit"]> }) {
  const level = faceitLevel(faceit);
  const parts =
    level.length > 0 || !faceit.lifetime
      ? level
      : [`${m.faceit_stat_matches()} ${faceit.lifetime.matches.toLocaleString(getLocale())}`];
  return parts.map((part) => (
    <span key={part} className="shrink-0 tabular-nums">
      {part}
    </span>
  ));
}
