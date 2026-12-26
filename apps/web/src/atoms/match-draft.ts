import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import { createMatchCard, createPost } from "@/api/generated/api";
import type { CreateMatchCard201, CreatePostBody } from "@/api/generated/model";
import { isMatchCardRefused } from "@/lib/gaming-error";
import { store } from "@/lib/store";

/** The Riot match a draft shows, with the ten-minute token that lets a post carry it. */
export interface MatchDraft {
  linkId: string;
  token: string;
  matchCard: CreateMatchCard201["matchCard"];
}

/** One composer's match, in memory like its images. Keyed as `videoDraftAtomFamily` is. */
export const matchDraftAtomFamily = atomFamily<string, PrimitiveAtom<MatchDraft | null>>(() =>
  atom<MatchDraft | null>(null),
);

export function clearMatchDraft(scope: string): void {
  store.set(matchDraftAtomFamily(scope), null);
}

/** Drops every composer's match at sign-out. See `clearViewerState`. */
export function clearMatchDrafts(): void {
  for (const scope of matchDraftAtomFamily.getParams()) {
    clearMatchDraft(scope);
    matchDraftAtomFamily.remove(scope);
  }
}

/**
 * `POST /api/v1/posts` for the composer named `scope`. A token outlives neither ten
 * minutes nor a change to its link, so a refused match gets one new token. Refused
 * again, the match leaves the draft, and the text and images stay to be published.
 * A match changed or removed meanwhile, by a sign-out too, is left as it is: the token
 * would be for a match the person no longer posts.
 */
export async function publishPost(
  scope: string,
  body: CreatePostBody,
): ReturnType<typeof createPost> {
  // One atom throughout: after a sign-out the scope has a new one, for the next person.
  const draft = matchDraftAtomFamily(scope);
  const replace = (match: MatchDraft, next: MatchDraft | null) => {
    const isCurrent = store.get(draft) === match;
    if (isCurrent) store.set(draft, next);
    return isCurrent;
  };
  try {
    return await createPost(body);
  } catch (refusal) {
    const match = store.get(draft);
    if (!match || match.token !== body.matchCardToken) throw refusal;
    if (!(refusal instanceof Error) || !isMatchCardRefused(refusal)) throw refusal;
    const { linkId, matchCard } = match;
    const renewed = await createMatchCard(linkId, { matchId: matchCard.matchId }).catch(() => {
      replace(match, null);
      throw refusal;
    });
    const next = { linkId, ...renewed };
    if (!replace(match, next)) throw refusal;
    try {
      return await createPost({ ...body, matchCardToken: next.token });
    } catch (error) {
      if (error instanceof Error && isMatchCardRefused(error)) replace(next, null);
      throw error;
    }
  }
}
