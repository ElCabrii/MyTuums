import { useAtomValue } from "jotai";
import {
  createCs2MatchCardAtom,
  cs2MatchesAtomFamily,
  myGamingAccountsAtom,
  sharedCs2MatchesAtomFamily,
} from "@/atoms/gaming";
import type { PostCardDraft } from "@/atoms/post-card-draft";
import { FaceitLink } from "@/components/faceit-link";
import {
  accountNames,
  MatchChoice,
  MatchList,
  MatchTabs,
  SharedMatch,
  SharedTotal,
} from "@/components/match-list";
import { Cs2MatchFacts, Cs2MatchSide, Cs2MatchSummary } from "@/components/match-summary";
import { faceitPlayerUrl, faceitRoomUrl } from "@/lib/cs2-match";
import { m } from "@/paraglide/messages.js";

/** The CS2 matches of one FACEIT account of a profile, and those the viewer was in too. */
export function Cs2Matches({
  username,
  linkId,
  nickname,
  isOwnProfile,
}: {
  username: string;
  linkId: string;
  nickname: string;
  isOwnProfile: boolean;
}) {
  return (
    <>
      <MatchTabs
        provider="faceit"
        isOwnProfile={isOwnProfile}
        recent={<RecentMatches username={username} linkId={linkId} />}
        shared={<SharedMatches username={username} />}
      />
      <div className="text-muted-foreground mt-auto flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
        <p>{m.faceit_attribution()}</p>
        <FaceitLink href={faceitPlayerUrl(nickname)}>{m.faceit_view_player()}</FaceitLink>
      </div>
    </>
  );
}

/** The viewer's own matches in the composer. Choosing one gets the token a post needs. */
export function OwnCs2Matches({ onCreated }: { onCreated: (match: PostCardDraft) => void }) {
  const matches = useAtomValue(cs2MatchesAtomFamily({ username: null }));
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(createCs2MatchCardAtom);
  const names = accountNames(accounts.data?.items, "faceit");
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
        {items.map(({ linkId, card }) => (
          <MatchChoice
            key={`${linkId} ${card.matchId}`}
            provider="faceit"
            accountName={names.get(linkId)}
            request={create}
            isChosen={
              create.variables?.linkId === linkId && create.variables.matchId === card.matchId
            }
            onChoose={() =>
              create.mutate(
                { linkId, matchId: card.matchId },
                {
                  onSuccess: ({ token, cs2MatchCard }) =>
                    onCreated({ linkId, token, cs2MatchCard }),
                },
              )
            }
          >
            <Cs2MatchSummary card={card} />
          </MatchChoice>
        ))}
      </MatchList>
      <p className="text-muted-foreground mt-auto text-xs">{m.faceit_attribution()}</p>
    </>
  );
}

function RecentMatches({ username, linkId }: { username: string; linkId: string }) {
  const matches = useAtomValue(cs2MatchesAtomFamily({ username, linkId }));
  const items = matches.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <MatchList query={matches} isEmpty={items.length === 0} empty={m.riot_matches_empty()}>
      {items.map(({ card }) => (
        <li key={card.matchId} className="bg-muted space-y-1 rounded-lg p-3">
          <Cs2MatchSummary card={card} />
          <RoomLink roomId={card.roomId} />
        </li>
      ))}
    </MatchList>
  );
}

function SharedMatches({ username }: { username: string }) {
  const matches = useAtomValue(sharedCs2MatchesAtomFamily(username));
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
            viewer={<Cs2MatchSide card={viewerCard} />}
            target={<Cs2MatchSide card={targetCard} />}
            facts={
              <>
                <Cs2MatchFacts
                  card={targetCard}
                  // After a draw FACEIT does not tell.
                  teams={
                    sameTeam === null
                      ? undefined
                      : sameTeam
                        ? m.riot_same_team()
                        : m.riot_opponents()
                  }
                />
                <RoomLink roomId={targetCard.roomId} />
              </>
            }
          />
        ))}
      </MatchList>
    </>
  );
}

function RoomLink({ roomId }: { roomId: string }) {
  return (
    <p className="text-xs">
      <FaceitLink href={faceitRoomUrl(roomId)}>{m.faceit_view_match()}</FaceitLink>
    </p>
  );
}
