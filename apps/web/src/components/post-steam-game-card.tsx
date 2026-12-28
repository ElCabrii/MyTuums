import { Link } from "@tanstack/react-router";
import type { CreateSteamGameCard201 } from "@/api/generated/model";
import { GameCover } from "@/components/game-cover";
import { achievementCount } from "@/lib/achievement-count";
import { formatDate, formatPlaytime } from "@/lib/format";
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

type SteamGameCard = CreateSteamGameCard201["steamGameCard"];

/**
 * One Steam game with what its owner has of it. Spans only, because the composer's picker
 * puts it in a button. The picture is MyTuums's own cover or a local icon, never Steam's:
 * the page's CSP refuses another origin, and Steam must not learn who is reading.
 * Tighter on a phone, where "achievements" must fit beside the cover in a quoted post.
 */
export function SteamGameSummary({
  card: { name, playtimeMinutes, achievements, game, capturedAt },
  isLinked = false,
}: {
  card: Omit<SteamGameCard, "capturedAt"> & {
    /** Shown with the source in a post, left out in the picker. */
    capturedAt?: string;
  };
  /** Whether the name opens the game's page. */
  isLinked?: boolean;
}) {
  const isPlayed = playtimeMinutes > 0;
  const title = <bdi>{name}</bdi>;
  return (
    <span className="flex gap-2 sm:gap-3">
      {/* The name beside it already says which game it is. */}
      <span aria-hidden="true" className="aspect-[2/3] w-10 shrink-0 self-start sm:w-12">
        <GameCover
          cover={game?.coverMediaPath ?? null}
          name={name}
          sizes="48px"
          className="bg-foreground/10 rounded-md"
          fallbackClassName="size-5"
        />
      </span>
      <span className="text-foreground block min-w-0 flex-1 space-y-0.5 text-sm">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {isLinked && game ? (
            <Link
              to="/games/$slug"
              params={{ slug: game.slug }}
              className="hover:underline"
              onClick={(event) => event.stopPropagation()}
            >
              {title}
            </Link>
          ) : (
            title
          )}
        </span>
        <span className="block tabular-nums">
          {isPlayed &&
            m.steam_summary_playtime({ time: formatPlaytime(playtimeMinutes, getLocale()) })}
          {isPlayed && achievements && " · "}
          {achievements && achievementCount(achievements)}
          {/* Never "never played": Steam also answers 0 when it hides the play time. */}
          {!isPlayed && !achievements && m.post_steam_in_library()}
        </span>
        {capturedAt && (
          <span className="text-muted-foreground block text-xs tabular-nums">
            {PROVIDER_NAMES.steam} ·{" "}
            <time dateTime={capturedAt}>
              {m.post_steam_as_of({ date: formatDate(new Date(capturedAt), getLocale()) })}
            </time>
          </span>
        )}
      </span>
    </span>
  );
}

/** The Steam game a post shows. A fill and no border: it sits inside bordered cards. */
export function PostSteamGameCard({
  card,
  isLinked,
  className,
}: {
  card: SteamGameCard;
  /** Not in a dialog or the composer, where a link would change the page behind. */
  isLinked: boolean;
  className?: string;
}) {
  return (
    <div className={cn("bg-muted rounded-lg p-3", className)}>
      <SteamGameSummary card={card} isLinked={isLinked} />
    </div>
  );
}
