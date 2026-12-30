import { useState } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import type { MatchCard } from "@/api/generated/model";
import {
  createMatchCardAtom,
  matchesAtomFamily,
  myGamingAccountsAtom,
  sharedMatchesAtomFamily,
} from "@/atoms/gaming";
import type { PostCardDraft } from "@/atoms/post-card-draft";
import {
  accountNames,
  MatchChoice,
  MatchList,
  MatchTabs,
  SharedMatch,
  SharedTotal,
} from "@/components/match-list";
import { MatchFacts, MatchSide, MatchSummary } from "@/components/match-summary";
import { RiotDisclaimer } from "@/components/riot-disclaimer";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { RIOT_GAMES } from "@/lib/riot-match";
import { m } from "@/paraglide/messages.js";

type Game = MatchCard["game"] | undefined;

const routeApi = getRouteApi("/@{$username}");

/** The matches of one Riot account of a profile. The address holds the game, so Back finds it. */
export function RiotMatches({
  username,
  linkId,
  isOwnProfile,
}: {
  username: string;
  linkId: string;
  isOwnProfile: boolean;
}) {
  const { matchesGame: game } = routeApi.useSearch();
  const navigate = routeApi.useNavigate();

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

  return (
    <>
      <MatchTabs
        provider="riot"
        isOwnProfile={isOwnProfile}
        filter={filter}
        recent={<RecentMatches username={username} linkId={linkId} game={game} />}
        shared={<SharedMatches username={username} game={game} />}
      />
      <Disclaimer />
    </>
  );
}

/** The viewer's own matches in the composer. Choosing one gets the token a post needs. */
export function OwnMatches({ onCreated }: { onCreated: (match: PostCardDraft) => void }) {
  const [game, setGame] = useState<Game>();
  const matches = useAtomValue(matchesAtomFamily({ username: null, game }));
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(createMatchCardAtom);
  const names = accountNames(accounts.data?.items, "riot");
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <div className="space-y-4">
        <GameFilter game={game} onChange={setGame} />
        <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
          {items.map(({ linkId, card }) => (
            <MatchChoice
              key={`${linkId} ${card.matchId}`}
              provider="riot"
              accountName={names.get(linkId)}
              request={create}
              isChosen={
                create.variables?.linkId === linkId && create.variables.matchId === card.matchId
              }
              onChoose={() =>
                create.mutate(
                  { linkId, matchId: card.matchId },
                  { onSuccess: ({ token, matchCard }) => onCreated({ linkId, token, matchCard }) },
                )
              }
            >
              <MatchSummary card={card} />
            </MatchChoice>
          ))}
        </MatchList>
      </div>
      <Disclaimer />
    </>
  );
}

function RecentMatches({
  username,
  linkId,
  game,
}: {
  username: string;
  linkId: string;
  game: Game;
}) {
  const matches = useAtomValue(matchesAtomFamily({ username, linkId, game }));
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
      {items.map(({ card }) => (
        <li key={card.matchId} className="bg-muted rounded-lg p-3">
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

  return (
    <>
      {items.length > 0 && <SharedTotal total={total} totalIsCapped={totalIsCapped} />}
      <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_shared_empty()}>
        {items.map(({ matchId, sameTeam, viewerCard, targetCard }) => (
          <SharedMatch
            key={matchId}
            username={username}
            viewer={<MatchSide card={viewerCard} />}
            target={<MatchSide card={targetCard} />}
            facts={
              <MatchFacts
                card={targetCard}
                teams={sameTeam ? m.riot_same_team() : m.riot_opponents()}
              />
            }
          />
        ))}
      </MatchList>
    </>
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

function Disclaimer() {
  return <RiotDisclaimer className="text-muted-foreground mt-auto text-xs" />;
}
