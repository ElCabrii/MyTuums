import { useLayoutEffect, useRef } from "react";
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
  const page = own.isPending || (query.isError && lostToError(query)) ? undefined : query.data;
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedId = useRef<string>(null);
  // Unfollowing from a row's hover card removes the row, and the focus with it.
  useLayoutEffect(() => {
    const id = focusedId.current;
    if (id === null || page?.items.some(({ user }) => user.id === id)) return;
    focusedId.current = null;
    if (document.activeElement !== document.body) return;
    (heading.current ?? document.getElementById("game-title"))?.focus();
  }, [page]);
  if (!page || page.items.length === 0) return null;
  const { items, total, totalIsCapped } = page;
  const title = m.game_following_title();

  return (
    <section aria-labelledby="game-following" className={cn("text-sm", className)}>
      <div className="flex items-center gap-1">
        <h2 ref={heading} id="game-following" tabIndex={-1} className="text-foreground font-bold">
          {title}
        </h2>
        <InfoTip label={m.settings_gaming_hint_label({ label: title })}>
          {m.game_following_hint()}
        </InfoTip>
      </div>
      <ul className="mt-2 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
        {items.map((player) => (
          <li
            key={player.user.id}
            className="flex min-w-0 items-center gap-2.5"
            // React also passes on the focus events of the row's hover card, which is drawn elsewhere.
            onFocus={() => (focusedId.current = player.user.id)}
            onBlur={() => (focusedId.current = null)}
          >
            <Player {...player} />
          </li>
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
    <>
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
    </>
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
