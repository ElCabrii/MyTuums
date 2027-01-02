import { useAtomValue } from "jotai";
import {
  createDota2MatchCardAtom,
  dota2MatchesAtomFamily,
  myGamingAccountsAtom,
  sharedDota2MatchesAtomFamily,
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
import { Dota2MatchFacts, Dota2MatchSide, Dota2MatchSummary } from "@/components/match-summary";
import { m } from "@/paraglide/messages.js";

/** The Dota 2 matches of one Steam account of a profile, and those the viewer was in too. */
export function Dota2Matches({
  username,
  linkId,
  isOwnProfile,
}: {
  username: string;
  linkId: string;
  isOwnProfile: boolean;
}) {
  return (
    <>
      <MatchTabs
        provider="steam"
        isOwnProfile={isOwnProfile}
        recent={<RecentMatches username={username} linkId={linkId} />}
        shared={<SharedMatches username={username} />}
      />
      <Attribution />
    </>
  );
}

const Attribution = () => (
  <p className="text-muted-foreground mt-auto text-xs">{m.dota2_attribution()}</p>
);

/** The viewer's own matches in the composer. Choosing one gets the token a post needs. */
export function OwnDota2Matches({ onCreated }: { onCreated: (match: PostCardDraft) => void }) {
  const matches = useAtomValue(dota2MatchesAtomFamily({ username: null }));
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(createDota2MatchCardAtom);
  const names = accountNames(accounts.data?.items, "steam");
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <MatchList query={matches} isEmpty={items.length === 0} empty={m.dota2_empty()}>
        {items.map(({ linkId, card }) => (
          <MatchChoice
            key={`${linkId} ${card.matchId}`}
            provider="steam"
            accountName={names.get(linkId)}
            request={create}
            isChosen={
              create.variables?.linkId === linkId && create.variables.matchId === card.matchId
            }
            onChoose={() =>
              create.mutate(
                { linkId, matchId: card.matchId },
                {
                  onSuccess: ({ token, dota2MatchCard }) =>
                    onCreated({ linkId, token, dota2MatchCard }),
                },
              )
            }
          >
            <Dota2MatchSummary card={card} />
          </MatchChoice>
        ))}
      </MatchList>
      <Attribution />
    </>
  );
}

function RecentMatches({ username, linkId }: { username: string; linkId: string }) {
  const matches = useAtomValue(dota2MatchesAtomFamily({ username, linkId }));
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <MatchList query={matches} isEmpty={items.length === 0} empty={m.dota2_empty()}>
      {items.map(({ card }) => (
        <li key={card.matchId} className="bg-muted rounded-lg p-3">
          <Dota2MatchSummary card={card} />
        </li>
      ))}
    </MatchList>
  );
}

function SharedMatches({ username }: { username: string }) {
  const matches = useAtomValue(sharedDota2MatchesAtomFamily(username));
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
            viewer={<Dota2MatchSide card={viewerCard} />}
            target={<Dota2MatchSide card={targetCard} />}
            facts={
              <Dota2MatchFacts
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
