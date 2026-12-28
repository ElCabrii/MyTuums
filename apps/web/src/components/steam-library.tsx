import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Search } from "lucide-react";
import { userSteamLibraryAtomFamily } from "@/atoms/gaming";
import type { GetUserSteamLibrary200 } from "@/api/generated/model";
import { GameCover } from "@/components/game-cover";
import { GamesSkeleton } from "@/components/games-skeleton";
import { PaginatedState } from "@/components/paginated-state";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { achievementCount } from "@/lib/achievement-count";
import { formatPlaytime } from "@/lib/format";
import type { SteamLibraryQuery } from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** In an order that fits two rows on a narrow phone, in both languages. */
const SORTS = [
  ["playtime", () => m.steam_sort_playtime()],
  ["achievements", () => m.steam_sort_achievements()],
  ["recent", () => m.steam_sort_recent()],
  ["name", () => m.steam_sort_name()],
] satisfies [SteamLibraryQuery["sort"], () => string][];

/** As on the games page: long enough to outlast a burst of typing. */
const FILTER_DEBOUNCE_MS = 300;

/** The games of one Steam account: sorted, searched and paged by the server. */
export function SteamLibrary({
  username,
  linkId,
  hasAchievements,
}: {
  username: string;
  linkId: string;
  /** Whether any is unlocked. It can end while the library is open, when the owner turns them off. */
  hasAchievements: boolean;
}) {
  const [chosenSort, setSort] = useState<SteamLibraryQuery["sort"]>("playtime");
  const sort = chosenSort === "achievements" && !hasAchievements ? "playtime" : chosenSort;
  const [matchedOnly, setMatchedOnly] = useState(false);
  const [q, setQ] = useState("");

  const library = useAtomValue(
    userSteamLibraryAtomFamily({ username, linkId, sort, matchedOnly, q }),
  );
  const games = library.data?.pages.flatMap((page) => page.items) ?? [];
  const syncStatus = library.data?.pages[0]?.sync.status;

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        {/* Two rows on a narrow phone. The radius is a pill for one row and still fits two. */}
        <SegmentedControl label={m.games_sort_label()} className="flex-wrap rounded-[1.25rem]">
          {SORTS.filter(([value]) => value !== "achievements" || hasAchievements).map(
            ([value, label]) => (
              <SegmentedControlItem
                key={value}
                active={sort === value}
                onClick={() => setSort(value)}
              >
                {label()}
              </SegmentedControlItem>
            ),
          )}
        </SegmentedControl>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Switch
            checked={matchedOnly}
            onCheckedChange={setMatchedOnly}
            aria-label={m.steam_matched_only()}
          />
          {m.steam_matched_only()}
        </label>
      </div>
      <LibrarySearch onSearch={setQ} />
      <PaginatedState
        query={library}
        errorMessage={m.steam_load_error()}
        emptyIcon={Gamepad2}
        emptyMessage={libraryEmptyMessage(syncStatus, { isFiltered: matchedOnly || q !== "" })}
        isEmpty={games.length === 0}
        loadingFallback={<GamesSkeleton />}
        listClassName="space-y-4"
      >
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {games.map((item) => (
            <li key={item.appId} className="min-w-0">
              <GameTile item={item} />
            </li>
          ))}
        </ul>
      </PaginatedState>
    </>
  );
}

type LibraryItem = GetUserSteamLibrary200["items"][number];
type SyncStatus = GetUserSteamLibrary200["sync"]["status"];

/** The search box of a library, here and in the composer. */
export function LibrarySearch({ onSearch }: { onSearch: (q: string) => void }) {
  const [filter, setFilter] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => onSearch(filter.trim()), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filter, onSearch]);

  return (
    <div className="relative">
      <Search className="text-muted-foreground absolute top-2.5 left-2.5 h-4 w-4" />
      <Input
        type="search"
        aria-label={m.steam_search_placeholder()}
        placeholder={m.steam_search_placeholder()}
        maxLength={100}
        className="pl-9"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
    </div>
  );
}

/** Why a library shows no game. `isOwn` tells its owner what to do about a private one. */
export function libraryEmptyMessage(
  status: SyncStatus | undefined,
  { isFiltered, isOwn = false }: { isFiltered: boolean; isOwn?: boolean },
): string {
  if (status === "provider_private") {
    return isOwn ? m.steam_private_own() : m.steam_private_other();
  }
  if (status === "never" || status === "queued" || status === "running") return m.steam_syncing();
  if (status === "failed") return m.steam_sync_failed();
  return isFiltered ? m.steam_filter_empty() : m.steam_empty();
}

/**
 * One game. Its picture is MyTuums's own cover or a local icon, never Steam's:
 * the page's CSP refuses another origin, and Steam must not learn who is looking.
 */
function GameTile({ item: { name, playtimeMinutes, achievements, game } }: { item: LibraryItem }) {
  const tile = (
    <>
      <div className="bg-muted aspect-[2/3] overflow-hidden rounded-lg">
        <GameCover
          cover={game?.coverMediaPath ?? null}
          name={name}
          sizes="(min-width: 640px) 180px, 45vw"
        />
      </div>
      <p className="text-foreground mt-1.5 text-sm font-medium">
        <bdi className="block w-fit max-w-full truncate" title={name}>
          {name}
        </bdi>
      </p>
      {/* Steam answers 0 for a play time it hides, so 0 never reads as "never played". */}
      {playtimeMinutes > 0 && (
        <p className="text-muted-foreground text-xs">
          {formatPlaytime(playtimeMinutes, getLocale())}
        </p>
      )}
      {achievements && (
        <p className="text-muted-foreground text-xs">{achievementCount(achievements)}</p>
      )}
    </>
  );
  if (!game) return tile;
  return (
    <Link
      to="/games/$slug"
      params={{ slug: game.slug }}
      className="focus-visible:ring-ring block rounded-lg outline-none hover:opacity-90 focus-visible:ring-2"
    >
      {tile}
    </Link>
  );
}
