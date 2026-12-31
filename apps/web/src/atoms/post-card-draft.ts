import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import {
  createCs2MatchCard,
  createMatchCard,
  createPost,
  createSteamGameCard,
} from "@/api/generated/api";
import type {
  CreateCs2MatchCard201,
  CreateMatchCard201,
  CreatePostBody,
  CreateSteamGameCard201,
} from "@/api/generated/model";
import { isPostCardRefused } from "@/lib/gaming-error";
import { store } from "@/lib/store";

/**
 * The Riot match, the CS2 match or the Steam game a draft shows, with the ten-minute token that
 * lets a post carry it. One of them at most: the API refuses two, so choosing one replaces another.
 */
export type PostCardDraft = { linkId: string; token: string } & (
  | {
      matchCard: CreateMatchCard201["matchCard"];
      cs2MatchCard?: undefined;
      steamGameCard?: undefined;
    }
  | {
      cs2MatchCard: CreateCs2MatchCard201["cs2MatchCard"];
      matchCard?: undefined;
      steamGameCard?: undefined;
    }
  | {
      steamGameCard: CreateSteamGameCard201["steamGameCard"];
      matchCard?: undefined;
      cs2MatchCard?: undefined;
    }
);

/** One composer's card, in memory like its images. Keyed as `videoDraftAtomFamily` is. */
export const postCardDraftAtomFamily = atomFamily<string, PrimitiveAtom<PostCardDraft | null>>(() =>
  atom<PostCardDraft | null>(null),
);

export function clearPostCardDraft(scope: string): void {
  store.set(postCardDraftAtomFamily(scope), null);
}

/** Drops every composer's card at sign-out. See `clearViewerState`. */
export function clearPostCardDrafts(): void {
  for (const scope of postCardDraftAtomFamily.getParams()) {
    clearPostCardDraft(scope);
    postCardDraftAtomFamily.remove(scope);
  }
}

/** The token under the name `createPost` takes it by: one name for both kinds of match. */
export const postCardToken = ({ steamGameCard, token }: PostCardDraft) =>
  steamGameCard ? { steamGameCardToken: token } : { matchCardToken: token };

/** The same match or game, as its account holds it now. */
async function renewed({
  linkId,
  matchCard,
  cs2MatchCard,
  steamGameCard,
}: PostCardDraft): Promise<PostCardDraft> {
  if (matchCard) {
    return { linkId, ...(await createMatchCard(linkId, { matchId: matchCard.matchId })) };
  }
  if (cs2MatchCard) {
    return { linkId, ...(await createCs2MatchCard(linkId, { matchId: cs2MatchCard.matchId })) };
  }
  return { linkId, ...(await createSteamGameCard(linkId, { appId: steamGameCard.appId })) };
}

/**
 * `POST /api/v1/posts` for the composer named `scope`. A token outlives neither ten
 * minutes nor a change to its link, so a refused card gets one new token. Refused
 * again, the card leaves the draft, and the text and images stay to be published.
 * A card changed or removed meanwhile, by a sign-out too, is left as it is: the token
 * would be for a card the person no longer posts.
 */
export async function publishPost(
  scope: string,
  body: CreatePostBody,
): ReturnType<typeof createPost> {
  // One atom throughout: after a sign-out the scope has a new one, for the next person.
  const draft = postCardDraftAtomFamily(scope);
  const replace = (card: PostCardDraft, next: PostCardDraft | null) => {
    const isCurrent = store.get(draft) === card;
    if (isCurrent) store.set(draft, next);
    return isCurrent;
  };
  try {
    return await createPost(body);
  } catch (refusal) {
    const card = store.get(draft);
    if (!card || card.token !== (body.matchCardToken ?? body.steamGameCardToken)) throw refusal;
    if (!(refusal instanceof Error) || !isPostCardRefused(refusal)) throw refusal;
    const next = await renewed(card).catch(() => {
      replace(card, null);
      throw refusal;
    });
    if (!replace(card, next)) throw refusal;
    try {
      return await createPost({ ...body, ...postCardToken(next) });
    } catch (error) {
      if (error instanceof Error && isPostCardRefused(error)) replace(next, null);
      throw error;
    }
  }
}
