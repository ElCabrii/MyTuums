import { RANK_SNAPSHOT_INVALID_MESSAGE } from "@my-tuums/api/constants";
import { RestApiError } from "@/api/rest-client";
import type { PostListPage } from "@/lib/api-types";

/**
 * The ranked-feed metadata `post.list` carries on every branch (issue #305).
 * Derived from the procedure's own page type — the single source of truth —
 * so the web tracks the contract without restating it.
 */
export type RankingMetadata = NonNullable<PostListPage["ranking"]>;
export type RankingSuggestion = RankingMetadata["suggestions"][number];

/**
 * The ranking block of one `post.list` page, when the server filled it.
 * Chronological branches carry `ranking: null`; ranked branches carry the
 * snapshot block.
 */
export function getPageRanking(page: PostListPage): RankingMetadata | undefined {
  return page.ranking ?? undefined;
}

/** The ranking block of a loaded feed — the first page that carries one. */
export function getFeedRanking(pages: PostListPage[] | undefined): RankingMetadata | undefined {
  if (!pages) return undefined;
  for (const page of pages) {
    const ranking = getPageRanking(page);
    if (ranking) return ranking;
  }
  return undefined;
}

/**
 * Flatten a feed's pages into one list. A ranked feed shows each original
 * post once: an earlier page's post that reappears later (its latest event
 * moved below the cursor between page fetches) is dropped, keeping the first
 * occurrence. Chronological feeds keep every event, since one post can be
 * both authored and reposted.
 */
export function flattenFeedPages(pages: PostListPage[] | undefined): PostListPage["items"] {
  if (!pages) return [];
  const items = pages.flatMap((page) => page.items);
  if (!getFeedRanking(pages)) return items;
  const seen = new Set<string>();
  return items.filter((post) => {
    if (seen.has(post.id)) return false;
    seen.add(post.id);
    return true;
  });
}

/** Invalid snapshot resumes need Refresh, not a retry with the same snapshot. */
export function isSnapshotExpiredError(error: Error | null): boolean {
  return (
    error instanceof RestApiError &&
    error.code === "BAD_REQUEST" &&
    error.message === RANK_SNAPSHOT_INVALID_MESSAGE
  );
}
