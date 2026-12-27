import { useAtomValue } from "jotai";
import { cn } from "cn";
import { ownGameDataAtomFamily } from "@/atoms/gaming";
import { InfoTip } from "@/components/info-tip";
import { achievementCount } from "@/lib/achievement-count";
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
  if (items.length === 0) return null;

  return (
    <section aria-labelledby="game-accounts" className={cn("text-sm", className)}>
      <div className="flex items-center gap-1">
        <h2 id="game-accounts" className="text-foreground font-bold">
          {m.game_accounts_title()}
        </h2>
        <InfoTip label={m.settings_gaming_hint_label({ label: m.game_accounts_title() })}>
          {m.game_accounts_hint()}
        </InfoTip>
      </div>
      <ul className="text-muted-foreground mt-1 space-y-2 sm:space-y-1">
        {items.map(({ linkId, provider, displayName, playtimeMinutes, achievements }) => {
          const isPlayed = playtimeMinutes !== null && playtimeMinutes > 0;
          const isOneOfSeveral = items.some(
            (other) => other.provider === provider && other.linkId !== linkId,
          );
          return (
            // One line beside the cover, where a second one could push the page down. A long name is
            // cut first, down to its first letters, then the end of the achievements.
            <li key={linkId} className="flex flex-wrap gap-x-3 sm:flex-nowrap">
              <span className="text-foreground flex max-w-fit min-w-0 gap-1.5 sm:shrink-0 sm:grow sm:basis-24">
                <span className="shrink-0">{PROVIDER_NAMES[provider]}</span>
                {isOneOfSeveral && (
                  <bdi className="truncate" title={displayName}>
                    {displayName}
                  </bdi>
                )}
              </span>
              {isPlayed && (
                <span className="shrink-0">
                  {m.steam_summary_playtime({ time: formatPlaytime(playtimeMinutes, getLocale()) })}
                </span>
              )}
              {achievements && <span className="truncate">{achievementCount(achievements)}</span>}
              {/* Never "never played": Steam also answers 0 when it hides the play time. */}
              {!isPlayed && !achievements && (
                <span className="shrink-0">{m.game_accounts_in_library()}</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
