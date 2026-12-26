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
 */
export async function publishPost(
  scope: string,
  body: CreatePostBody,
): ReturnType<typeof createPost> {
  try {
    return await createPost(body);
  } catch (refusal) {
    const match = body.matchCardToken && store.get(matchDraftAtomFamily(scope));
    if (!match || !(refusal instanceof Error) || !isMatchCardRefused(refusal)) throw refusal;
    const { linkId, matchCard } = match;
    const renewed = await createMatchCard(linkId, { matchId: matchCard.matchId }).catch(() => {
      clearMatchDraft(scope);
      throw refusal;
    });
    store.set(matchDraftAtomFamily(scope), { linkId, ...renewed });
    try {
      return await createPost({ ...body, matchCardToken: renewed.token });
    } catch (error) {
      if (error instanceof Error && isMatchCardRefused(error)) clearMatchDraft(scope);
      throw error;
    }
  }
}
