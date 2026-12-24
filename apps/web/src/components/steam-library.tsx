import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Lock, Search, type LucideIcon } from "lucide-react";
import { steamAccountsOf, userGamingAtomFamily, userSteamLibraryAtomFamily } from "@/atoms/gaming";
import type { GetUserSteamLibrary200 } from "@/api/generated/model";
import { GameCover } from "@/components/game-cover";
import { GamesSkeleton } from "@/components/games-page";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { PaginatedState } from "@/components/paginated-state";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatCount, formatPlaytime } from "@/lib/format";
import { localizeGamingError } from "@/lib/gaming-error";
import { lostToError } from "@/lib/load-error";
import type { SteamLibraryQuery } from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

const SORTS = [
  ["playtime", () => m.steam_sort_playtime()],
  ["recent", () => m.steam_sort_recent()],
  ["name", () => m.steam_sort_name()],
] satisfies [SteamLibraryQuery["sort"], () => string][];

/** As on the games page: long enough to outlast a burst of typing. */
const FILTER_DEBOUNCE_MS = 300;

/** A profile's Steam tab: whose account it is, then the games it shares. */
export function SteamLibrary({
  username,
  isOwnProfile,
}: {
  username: string;
  isOwnProfile: boolean;
}) {
  const gaming = useAtomValue(userGamingAtomFamily(username));
  const [chosenId, setChosenId] = useState<string | null>(null);

  if (gaming.isPending) return <GamesSkeleton />;
  if (!gaming.data || (gaming.isError && lostToError(gaming))) {
    return (
      <LoadErrorAlert
        message={localizeGamingError(gaming.error, m.steam_load_error())}
        query={gaming}
      />
    );
  }

  const accounts = steamAccountsOf(gaming.data);
  const account =
    accounts.find(({ linkId }) => linkId === chosenId) ??
    accounts.find(({ showsLibrary }) => showsLibrary) ??
    accounts[0];
  if (!account) return <Notice icon={Gamepad2} text={m.steam_none()} />;

  const { steam } = account;
  return (
    <div className="space-y-4">
      {accounts.length > 1 && (
        <SegmentedControl
          label={m.steam_account_label()}
          className="max-w-full overflow-x-auto overscroll-x-contain"
        >
          {accounts.map(({ linkId, displayName }) => (
            <SegmentedControlItem
              key={linkId}
              active={linkId === account.linkId}
              onClick={() => setChosenId(linkId)}
            >
              <span className="max-w-40 truncate">{displayName}</span>
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      )}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="min-w-0 truncate text-sm font-medium">{account.displayName}</p>
        {steam && (
          <p className="text-muted-foreground text-xs">
            {steam.gameCount === 1
              ? m.steam_summary_games_one({ count: 1 })
              : m.steam_summary_games_other({
                  count: formatCount(steam.gameCount, getLocale()),
                })}
            {" · "}
            {m.steam_summary_playtime({
              time: formatPlaytime(steam.totalPlaytimeMinutes, getLocale()),
            })}
          </p>
        )}
      </div>
      {!account.showsLibrary ? (
        <Notice icon={Lock} text={m.steam_not_shared()} />
      ) : gaming.data.status === "unavailable" ? (
        <Notice icon={Gamepad2} text={m.steam_unavailable()} />
      ) : account.sync?.status === "provider_private" ? (
        <Notice icon={Lock} text={isOwnProfile ? m.steam_private_own() : m.steam_private_other()} />
      ) : (
        <Games key={account.linkId} username={username} linkId={account.linkId} />
      )}
    </div>
  );
}

function Games({ username, linkId }: { username: string; linkId: string }) {
  const [sort, setSort] = useState<SteamLibraryQuery["sort"]>("playtime");
  const [matchedOnly, setMatchedOnly] = useState(false);
  const [filter, setFilter] = useState("");
  const [q, setQ] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setQ(filter.trim()), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filter]);

  const library = useAtomValue(
    userSteamLibraryAtomFamily({ username, linkId, sort, matchedOnly, q }),
  );
  const games = library.data?.pages.flatMap((page) => page.items) ?? [];
  const syncStatus = library.data?.pages[0]?.sync.status;

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl
          label={m.games_sort_label()}
          className="max-w-full overflow-x-auto overscroll-x-contain"
        >
          {SORTS.map(([value, label]) => (
            <SegmentedControlItem
              key={value}
              active={sort === value}
              onClick={() => setSort(value)}
            >
              {label()}
            </SegmentedControlItem>
          ))}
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
      <PaginatedState
        query={library}
        errorMessage={m.steam_load_error()}
        emptyIcon={Gamepad2}
        emptyMessage={emptyMessage(syncStatus, matchedOnly || q !== "")}
        isEmpty={games.length === 0}
        loadingFallback={<GamesSkeleton />}
        listClassName="space-y-4"
      >
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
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

function emptyMessage(status: SyncStatus | undefined, isFiltered: boolean): string {
  if (status === "provider_private") return m.steam_private_other();
  if (status === "never" || status === "queued" || status === "running") return m.steam_syncing();
  if (status === "failed") return m.steam_unavailable();
  return isFiltered ? m.steam_filter_empty() : m.steam_empty();
}

/**
 * One game. Its picture is MyTuums's own cover or a local icon, never Steam's:
 * the page's CSP refuses another origin, and Steam must not learn who is looking.
 */
function GameTile({ item: { name, playtimeMinutes, game } }: { item: LibraryItem }) {
  const tile = (
    <>
      <div className="bg-muted aspect-[2/3] overflow-hidden rounded-lg">
        <GameCover
          cover={game?.coverMediaPath ?? null}
          name={name}
          sizes="(min-width: 768px) 200px, 45vw"
        />
      </div>
      <p className="text-foreground mt-1.5 truncate text-sm font-medium" title={name}>
        {name}
      </p>
      <p className="text-muted-foreground text-xs">
        {playtimeMinutes > 0
          ? formatPlaytime(playtimeMinutes, getLocale())
          : m.steam_never_played()}
      </p>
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

function Notice({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return (
    <div className="border-border bg-card/40 rounded-xl border border-dashed p-10 text-center">
      <Icon className="text-muted-foreground/60 mx-auto mb-3 h-8 w-8" aria-hidden="true" />
      <p className="text-muted-foreground text-sm">{text}</p>
    </div>
  );
}
