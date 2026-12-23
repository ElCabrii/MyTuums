/**
 * The hashtag→slug map each post links its game tags with: the one the server
 * computed beside that post's own page (issue #314, Q16). Handing out the
 * page's own object, not a merge of every page's, keeps it the same object
 * across renders, which is what lets a memoised `PostCard` skip them.
 */
export function gameMentionsByPost<Post>(
  pages: ReadonlyArray<{ items: Post[]; gameMentions?: Record<string, string> }> = [],
): Map<Post, Record<string, string> | undefined> {
  return new Map(pages.flatMap((page) => page.items.map((post) => [post, page.gameMentions])));
}
