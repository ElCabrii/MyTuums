import { useAtomValue } from "jotai";
import { cn } from "cn";
import type { GetFollowedGamePlayers200 } from "@/api/generated/model";
import { followedGamePlayersAtomFamily, ownGameDataAtomFamily } from "@/atoms/gaming";
import { InfoTip } from "@/components/info-tip";
import { ProfileLink } from "@/components/profile-link";
import { UserAvatar } from "@/components/user-avatar";
import { achievementCount } from "@/lib/achievement-count";
import { formatPlaytime } from "@/lib/format";
import { lostToError } from "@/lib/load-error";
import { handleOf } from "@/lib/user";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * The people the viewer follows who have this game and chose to appear here. Extra to the page,
 * so it stays away while it loads, fails or has nobody to name.
 */
export function GameFollowedPlayers({ slug, className }: { slug: string; className?: string }) {
  const own = useAtomValue(ownGameDataAtomFamily(slug));
  const query = useAtomValue(followedGamePlayersAtomFamily(slug));
  // On a phone the viewer's own accounts are right above and must not push this down later.
  if (own.isPending || !query.data || (query.isError && lostToError(query))) return null;
  const { items, total, totalIsCapped } = query.data;
  if (items.length === 0) return null;
  const title = m.game_following_title();

  return (
    <section aria-labelledby="game-following" className={cn("text-sm", className)}>
      <div className="flex items-center gap-1">
        <h2 id="game-following" className="text-foreground font-bold">
          {title}
        </h2>
        <InfoTip label={m.settings_gaming_hint_label({ label: title })}>
          {m.game_following_hint()}
        </InfoTip>
      </div>
      <ul className="mt-2 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
        {items.map((player) => (
          <Player key={player.user.id} {...player} />
        ))}
      </ul>
      {total > items.length && (
        <p className="text-muted-foreground mt-3 text-xs">
          {moreCount(total - items.length, totalIsCapped)}
        </p>
      )}
    </section>
  );
}

function Player({
  user,
  playtimeMinutes,
  achievements,
}: GetFollowedGamePlayers200["items"][number]) {
  const handle = handleOf(user) ?? "";
  const isPlayed = playtimeMinutes > 0;
  return (
    <li className="flex min-w-0 items-center gap-2.5">
      <UserAvatar user={user} alt="" className="size-8 shrink-0" sizes="32px" />
      <div className="min-w-0 flex-1">
        <ProfileLink
          username={handle}
          className="flex w-fit max-w-full min-w-0 items-baseline gap-1.5 hover:underline"
        >
          <span dir="auto" className="text-foreground truncate font-medium">
            {user.name || handle}
          </span>
          <span className="text-muted-foreground truncate text-xs">@{handle}</span>
        </ProfileLink>
        {/* A number wraps to the next line and is never cut. */}
        <p className="text-muted-foreground flex flex-wrap gap-x-3 text-xs">
          {isPlayed && (
            <span>
              {m.steam_summary_playtime({ time: formatPlaytime(playtimeMinutes, getLocale()) })}
            </span>
          )}
          {achievements && <span>{achievementCount(achievements)}</span>}
          {/* Never "never played": Steam also answers 0 when it hides the play time. */}
          {!isPlayed && !achievements && <span>{m.game_following_in_library()}</span>}
        </p>
      </div>
    </li>
  );
}

/** "and 3 more", or "and 188+ more" when only the latest follows were checked. */
function moreCount(count: number, isCapped: boolean): string {
  const shown = count.toLocaleString(getLocale());
  if (isCapped) return m.game_following_more_other({ count: `${shown}+` });
  return count === 1
    ? m.game_following_more_one({ count: shown })
    : m.game_following_more_other({ count: shown });
}
