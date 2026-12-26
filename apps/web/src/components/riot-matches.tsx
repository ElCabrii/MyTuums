import { useState, type ReactNode } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Swords } from "lucide-react";
import type { MatchCard } from "@/api/generated/model";
import {
  createMatchCardAtom,
  matchesAtomFamily,
  myGamingAccountsAtom,
  sharedMatchesAtomFamily,
  userGamingAtomFamily,
} from "@/atoms/gaming";
import type { MatchDraft } from "@/atoms/match-draft";
import { MatchFacts, MatchSide, MatchSummary } from "@/components/match-summary";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import { PaginatedState, type PaginatedStateQuery } from "@/components/paginated-state";
import { RiotDisclaimer } from "@/components/riot-disclaimer";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { localizeGamingError } from "@/lib/gaming-error";
import { RIOT_GAMES } from "@/lib/riot-match";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

type Game = MatchCard["game"] | undefined;

const routeApi = getRouteApi("/@{$username}");

/**
 * The matches of a profile's Riot accounts and, for a viewer who linked one too, those
 * the two played together. The address holds the tab and the game, so Back finds them.
 */
export function RiotMatches({
  username,
  isOwnProfile,
}: {
  username: string;
  isOwnProfile: boolean;
}) {
  const { matchesGame: game, matchesTab } = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const mine = useAtomValue(myGamingAccountsAtom);
  // The tabs must not appear above matches somebody already reads.
  if (!isOwnProfile && mine.isPending) return <MatchesSkeleton />;

  const filter = (
    <GameFilter
      game={game}
      onChange={(next) =>
        void navigate({
          search: (search) => ({ ...search, matchesGame: next }),
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
  const recent = <RecentMatches username={username} game={game} />;
  const canCompare =
    !isOwnProfile && mine.data?.items.some(({ provider }) => provider === "riot") === true;

  return (
    <>
      {canCompare ? (
        <Tabs
          value={matchesTab ?? "recent"}
          onValueChange={(next: "recent" | "shared") =>
            void navigate({
              search: (search) => ({
                ...search,
                matchesTab: next === "shared" ? next : undefined,
              }),
              replace: true,
              resetScroll: false,
            })
          }
          className="gap-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList aria-label={m.riot_view_matches()}>
              <TabsTrigger value="recent">{m.riot_tab_recent()}</TabsTrigger>
              <TabsTrigger value="shared">{m.riot_tab_shared()}</TabsTrigger>
            </TabsList>
            {filter}
          </div>
          <TabsContent value="recent">{recent}</TabsContent>
          <TabsContent value="shared">
            <SharedMatches username={username} game={game} />
          </TabsContent>
        </Tabs>
      ) : (
        <div className="space-y-4">
          {filter}
          {recent}
        </div>
      )}
      <Disclaimer />
    </>
  );
}

/** The viewer's own matches in the composer. Choosing one gets the token a post needs. */
export function OwnMatches({ onCreated }: { onCreated: (match: MatchDraft) => void }) {
  const [game, setGame] = useState<Game>();
  const matches = useAtomValue(matchesAtomFamily({ username: null, game }));
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(createMatchCardAtom);
  const names = accountNames(accounts.data?.items ?? []);
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <div className="space-y-4">
        <GameFilter game={game} onChange={setGame} />
        <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
          {items.map(({ linkId, card }) => {
            const isChosen =
              create.variables?.linkId === linkId && create.variables.matchId === card.matchId;
            return (
              <li key={`${linkId} ${card.matchId}`}>
                <button
                  type="button"
                  disabled={create.isPending}
                  aria-busy={create.isPending && isChosen}
                  onClick={() =>
                    create.mutate(
                      { linkId, matchId: card.matchId },
                      {
                        onSuccess: ({ token, matchCard }) =>
                          onCreated({ linkId, token, matchCard }),
                      },
                    )
                  }
                  // The border answers the pointer, as on the profile's gaming cards.
                  className="border-border hover:border-muted-foreground focus-visible:ring-ring block w-full cursor-pointer rounded-lg border p-3 text-start transition-colors outline-none focus-visible:ring-2 disabled:cursor-default disabled:opacity-50 aria-busy:opacity-100"
                >
                  <AccountName name={names.get(linkId)} />
                  <MatchSummary card={card} />
                </button>
                {create.isError && isChosen && (
                  <p role="alert" className="text-destructive mt-1 text-xs">
                    {localizeGamingError(create.error, "riot", m.composer_match_error())}
                  </p>
                )}
              </li>
            );
          })}
        </MatchList>
      </div>
      <Disclaimer />
    </>
  );
}

function RecentMatches({ username, game }: { username: string; game: Game }) {
  const matches = useAtomValue(matchesAtomFamily({ username, game }));
  const gaming = useAtomValue(userGamingAtomFamily(username));
  const names = accountNames(gaming.data?.accounts ?? []);
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
      {items.map(({ linkId, card }) => (
        <li key={`${linkId} ${card.matchId}`} className="bg-muted rounded-lg p-3">
          <AccountName name={names.get(linkId)} />
          <MatchSummary card={card} />
        </li>
      ))}
    </MatchList>
  );
}

function SharedMatches({ username, game }: { username: string; game: Game }) {
  const matches = useAtomValue(sharedMatchesAtomFamily({ username, game }));
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];
  const { total = 0, totalIsCapped = false } = matches.data?.pages[0] ?? {};
  const count = new Intl.NumberFormat(getLocale()).format(total);

  return (
    <>
      {items.length > 0 && (
        <p className="text-muted-foreground mb-2 text-sm">
          {total === 1
            ? m.riot_shared_total_one({ count })
            : m.riot_shared_total_other({ count: totalIsCapped ? `${count}+` : count })}
        </p>
      )}
      <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_shared_empty()}>
        {items.map(({ matchId, sameTeam, viewerCard, targetCard }) => (
          <li key={matchId} className="bg-muted space-y-2 rounded-lg p-3">
            <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
              <div>
                <p className="text-muted-foreground text-xs">{m.messages_you()}</p>
                <MatchSide card={viewerCard} />
              </div>
              <div className="min-w-0">
                <p className="text-muted-foreground truncate text-xs">@{username}</p>
                <MatchSide card={targetCard} />
              </div>
            </div>
            <MatchFacts
              card={targetCard}
              teams={sameTeam ? m.riot_same_team() : m.riot_opponents()}
            />
          </li>
        ))}
      </MatchList>
    </>
  );
}

function MatchList({
  query,
  isEmpty,
  empty,
  children,
}: {
  query: PaginatedStateQuery;
  isEmpty: boolean;
  empty: string;
  children: ReactNode;
}) {
  return (
    <PaginatedState
      query={query}
      errorMessage={m.riot_matches_error()}
      emptyIcon={Swords}
      emptyMessage={empty}
      isEmpty={isEmpty}
      loadingFallback={<MatchesSkeleton />}
      listClassName="space-y-2"
    >
      <ul className="space-y-2">{children}</ul>
    </PaginatedState>
  );
}

function GameFilter({ game, onChange }: { game: Game; onChange: (game: Game) => void }) {
  return (
    <SegmentedControl label={m.riot_game_label()}>
      <SegmentedControlItem active={game === undefined} onClick={() => onChange(undefined)}>
        {m.riot_game_all()}
      </SegmentedControlItem>
      {(["lol", "tft"] as const).map((value) => (
        <SegmentedControlItem key={value} active={game === value} onClick={() => onChange(value)}>
          {RIOT_GAMES[value]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** Whose match it is, by link: only worth saying when several Riot accounts share a list. */
function accountNames(
  accounts: { provider: "steam" | "riot"; linkId: string; displayName: string }[],
): Map<string, string> {
  const riot = accounts.filter(({ provider }) => provider === "riot");
  return new Map(
    riot.length > 1 ? riot.map(({ linkId, displayName }) => [linkId, displayName]) : [],
  );
}

function AccountName({ name }: { name: string | undefined }) {
  if (!name) return null;
  return (
    <span className="text-muted-foreground block truncate text-xs">
      <bdi>{name}</bdi>
    </span>
  );
}

function Disclaimer() {
  return <RiotDisclaimer className="text-muted-foreground mt-auto text-xs" />;
}
