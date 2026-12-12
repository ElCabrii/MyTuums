import { atomFamily } from "jotai-family";
import { atomWithQuery } from "jotai-tanstack-query";
import { publicReadReadyAtom } from "@/atoms/query-readiness";
import { threadQueryOptions } from "@/lib/query-definitions";

/**
 * One query atom per post id — the focused post plus its ancestor chain, as
 * rendered by `/post/$postId`.
 *
 * Same shape and same reasoning as `profileAtomFamily`: a primitive string
 * param so the family stays a `Map` lookup rather than a linear scan behind
 * an `areEqual` comparator, and no `setShouldRemove` because it is evaluated
 * lazily at read time and could hand two components reading the same id two
 * different atoms. Cleanup happens at sign-out instead.
 *
 * The post's *replies* are not here — they are paginated, and
 * `postFeedAtom({ parentId })` serves them off the post lists so they share the
 * feed cache the optimistic-like sweep already covers.
 */
export const threadAtomFamily = atomFamily((postId: string) =>
  atomWithQuery((get) => ({ ...threadQueryOptions(postId), enabled: get(publicReadReadyAtom) })),
);

/**
 * Drops every entry this family has created. Called from `clearViewerState`
 * (`atoms/session-teardown.ts`) for the same reason as `clearPostFeedFamily`:
 * the thread payload carries
 * viewer-dependent `viewerHasLiked` behind a query key with no viewer
 * identity in it, so leaving it cached would show the next viewer the
 * previous one's like state.
 */
export function clearThreadFamily(): void {
  for (const key of threadAtomFamily.getParams()) threadAtomFamily.remove(key);
}
