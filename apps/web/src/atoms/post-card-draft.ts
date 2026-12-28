import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import { createMatchCard, createPost, createSteamGameCard } from "@/api/generated/api";
import type {
  CreateMatchCard201,
  CreatePostBody,
  CreateSteamGameCard201,
} from "@/api/generated/model";
import { isPostCardRefused } from "@/lib/gaming-error";
import { store } from "@/lib/store";

/**
 * The Riot match or the Steam game a draft shows, with the ten-minute token that lets a
 * post carry it. One of them at most: the API refuses both, so choosing one replaces the other.
 */
export type PostCardDraft = { linkId: string; token: string } & (
  | { matchCard: CreateMatchCard201["matchCard"]; steamGameCard?: undefined }
  | { steamGameCard: CreateSteamGameCard201["steamGameCard"]; matchCard?: undefined }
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

/** The token under the name `createPost` takes it by. */
export const postCardToken = ({ matchCard, token }: PostCardDraft) =>
  matchCard ? { matchCardToken: token } : { steamGameCardToken: token };

/** The same match or game, as its account holds it now. */
async function renewed({
  linkId,
  matchCard,
  steamGameCard,
}: PostCardDraft): Promise<PostCardDraft> {
  if (matchCard) {
    return { linkId, ...(await createMatchCard(linkId, { matchId: matchCard.matchId })) };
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
