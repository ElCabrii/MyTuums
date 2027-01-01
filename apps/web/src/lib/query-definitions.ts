import {
  FOLLOW_PAGE_SIZE,
  GAMES_PAGE_SIZE,
  LINK_CARD_REFRESH_MS,
  MESSAGE_PAGE_SIZE,
  MODERATION_CASE_REPORTS_PAGE_SIZE,
  MODERATION_PAGE_SIZE,
  NOTIFICATION_PAGE_SIZE,
  POST_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
} from "@my-tuums/api/constants";
import type { FeedScope } from "@/lib/feed-scope";
import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import {
  retryUnlessClientError,
  type ModerationCaseDetail,
  type PostListPage,
} from "@/lib/api-types";
import * as z from "zod/mini";
import { RestApiError } from "@/api/rest-client";
import { GamingOutageError } from "@/lib/gaming-error";
import {
  createFeedSnapshot,
  getApiV1Games,
  getApiV1MeFollowRequests,
  getApiV1Notifications,
  getApiV1SearchPosts,
  getApiV1SearchUsers,
  getApiV1UsersUsername,
  getApiV1UsersUsernameFavoriteGames,
  getApiV1UsersUsernameFollowers,
  getApiV1UsersUsernameFollowing,
  getGetApiV1GamesQueryKey,
  getGetApiV1GamesSlugQueryOptions,
  getGetApiV1NotificationsQueryKey,
  getGetApiV1NotificationsUnreadCountQueryOptions,
  getGetApiV1SearchPostsQueryKey,
  getGetApiV1SearchUsersQueryKey,
  getGetApiV1UsersUsernameFavoriteGamesQueryKey,
  getLinkCard,
  getPostThread,
  listBookmarks,
  listFeed,
  listPostReplies,
  listRankedFeed,
  listReplyContinuation,
  listUserPosts,
  resolveLinkCard,
  getGetConversationWithUserQueryOptions,
  getGetMessageUnreadCountQueryOptions,
  getListConversationsQueryKey,
  getListMessageRequestsQueryKey,
  getListThreadQueryKey,
  listConversations,
  listMessageRequests,
  listThread,
  getListBlockedQueryKey,
  getListModerationActionsQueryKey,
  getListModerationCasesQueryKey,
  getListModerationTeamQueryKey,
  getPreviewAppealQueryKey,
  getSearchModerationUsersQueryKey,
  getModerationCase,
  listBlocked,
  listModerationActions,
  listModerationCaseReports,
  listModerationCases,
  listModerationTeam,
  previewAppeal,
  searchModerationUsers,
  getGetSharedCs2MatchesQueryKey,
  getGetSharedDota2MatchesQueryKey,
  getGetSharedMatchesQueryKey,
  getGetOwnGameDataQueryKey,
  getGetOwnGameDataQueryOptions,
  getFollowedGamePlayers,
  getGetUserGamingQueryOptions,
  getGetUserCs2MatchesQueryKey,
  getGetUserDota2MatchesQueryKey,
  getGetUserMatchesQueryKey,
  getGetUserSteamLibraryQueryKey,
  getListGamingAccountsQueryOptions,
  getListOwnCs2MatchesQueryKey,
  getListOwnDota2MatchesQueryKey,
  getListOwnMatchesQueryKey,
  getSharedCs2Matches,
  getSharedDota2Matches,
  getSharedMatches,
  getUserCs2Matches,
  getUserDota2Matches,
  getUserMatches,
  getUserSteamLibrary,
  listOwnCs2Matches,
  listOwnDota2Matches,
  listOwnMatches,
} from "@/api/generated/api";
import type {
  GetApiV1GamesParams,
  GetApiV1MeFollowRequestsParams,
  GetApiV1NotificationsParams,
  GetApiV1SearchPostsParams,
  GetApiV1SearchUsersParams,
  GetApiV1UsersUsernameFavoriteGamesParams,
  GetApiV1UsersUsernameFollowersParams,
  ListFeedParams,
  ListPostRepliesParams,
  ListRankedFeedParams,
  ListUserPostsParams,
  ListConversationsParams,
  ListMessageRequestsParams,
  ListThreadParams,
  ListModerationActionsParams,
  ListModerationCaseReportsParams,
  ListModerationCasesParams,
  PreviewAppealParams,
  GetUserSteamLibrary200,
  GetUserSteamLibraryParams,
  MatchCard,
} from "@/api/generated/model";
import {
  hydrateAppealPreview,
  hydrateAuditLogPage,
  hydrateBlockedUsers,
  hydrateCaseReportsPage,
  hydrateFollowListPage,
  hydrateConversationListPage,
  hydrateFollowRequestPage,
  hydrateMessageRequestPage,
  hydrateMessageThread,
  hydrateModerationCaseDetail,
  hydrateModerationQueuePage,
  hydrateNotificationListPage,
  hydratePostPage,
  hydrateProfile,
  hydrateThread,
  hydrateSearchPostsPage,
  hydrateSearchUsersPage,
} from "@/api/rest-dates";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * A generated key without its type tag. Orval tags a key with the raw REST
 * answer, while these queries cache pages, with their dates revived; without
 * the tag, `queryOptions` types the key by what its own `queryFn` returns.
 */
export function untagged<const Key extends readonly unknown[]>(key: Key): readonly [...Key] {
  return [...key];
}

interface PostListInput {
  limit: number;
  authorId?: string;
  parentId?: string;
  continuationRootId?: string;
  includeReplies?: boolean;
  includeReposts?: boolean;
  kind?: "posts" | "replies" | "all" | "shares";
  feed?: PostListScope;
  q?: string;
  gameSlug?: string;
  cursor?: string;
  ranked?: boolean;
  snapshotId?: string;
}
export type CaseRef = { targetType: "post" | "user" | "message"; targetId: string };

export type FollowDirection = "followers" | "following";

/** The profile activity views; `both` preserves the legacy includeReplies input. */
export type PostFeedKind = "posts" | "replies" | "both" | "shares";

/**
 * Which post-list scope a feed atom reads. The two home scopes are the
 * persisted `FeedScope`; `discover` is the out-of-network reading surface
 * (issue #305); `bookmarks` is the caller's private saved page and is
 * never a home-feed choice — it deliberately stays out of `feedScopeAtom`'s
 * enum so a hand-edited `localStorage` value can never select it.
 */
export type PostListScope = FeedScope | "bookmarks" | "discover";

export type PostFeedParams = {
  /** Omit for the global timeline; set to scope the feed to one author. */
  authorId?: string;
  /** "following" requires a signed-in viewer; the server rejects it otherwise. */
  feed: PostListScope;
  /** Set to list one post's direct replies — the thread page's reply list. */
  parentId?: string;
  /** Replies are excluded unless this is set; a profile feed opts in. */
  includeReplies?: boolean;
  /** The author's own repost events join the profile feed when this is set. */
  includeReposts?: boolean;
  /** Profile activity filter; `both` is encoded as legacy includeReplies. */
  kind?: PostFeedKind;
  /** Discover-only free-text filter on post text. */
  q?: string;
  /** Discover-only game filter — a catalog slug, matched as `#hashtagKey`. */
  gameSlug?: string;
  /**
   * Ranked (issue #305) rather than chronological. First-class for the home
   * feeds and Discover only — profile, thread, search and bookmarks feeds
   * never set it, so their keys and their chronological contract never move.
   */
  ranked?: boolean;
};

/**
 * Whether these params may ride the ranked path (issue #305): the global,
 * following and discover scopes with no author, reply, repost or activity
 * scoping. `q`/`gameSlug` compose (filtered Discover stays ranked); every
 * other combination stays chronological so the server never sees a ranked
 * request it must refuse.
 */
export function isRankableFeedParams(params: PostFeedParams): boolean {
  return (
    params.ranked === true &&
    (params.feed === "global" || params.feed === "following" || params.feed === "discover") &&
    !params.authorId &&
    !params.parentId &&
    !params.includeReplies &&
    !params.includeReposts &&
    !params.kind
  );
}

/**
 * The post cache's key prefixes (plan 005 area 4). Every post list — home,
 * Discover, profile, replies, continuations, bookmarks — lives under one
 * prefix and its input object, so the optimistic sweeps and the follow sweeps
 * match all of them with one tuple while `{ feed: "bookmarks" }` still narrows
 * to the saved list by partial match. Threads sit under their own prefix
 * (`[prefix, postId]`); the generated keys put the id inside one path string,
 * which no static tuple could prefix-match.
 */
export const postListQueryKeyPrefix = ["/api/v1/posts/lists"] as const;
export const threadQueryKeyPrefix = ["/api/v1/posts"] as const;
export const linkCardQueryKeyPrefix = ["/api/v1/link-cards"] as const;

interface PageParams {
  limit: number;
  cursor?: string;
}
/** What a ranked snapshot is minted from: the page size and Discover's filters. */
interface RankFilters {
  limit: number;
  q?: string;
  gameSlug?: string;
}

/**
 * The ranked feed's pinned snapshot (issue #305), read from the first cached
 * page at fetch time and never subscribed: pinning never rebuilds the options
 * or forks the key, so focus and mutation invalidations resume the same order
 * in the background. Once Refresh clears the pages the next fetch mints a new
 * snapshot.
 */
function pinnedSnapshotId(queryClient: QueryClient, queryKey: QueryKey): string | undefined {
  const cached = queryClient.getQueryData<InfiniteData<PostListPage>>(queryKey);
  const first = cached?.pages[0];
  return first?.ranking?.snapshotId;
}

/**
 * Fetches one page of a ranked feed: the first page resumes the pinned
 * snapshot, or POSTs a new one; cursor pages carry the pinned id (the server
 * refuses a mismatch rather than silently re-ranking). During maintenance the
 * POST answers 503 `writes-blocked` while chronological reads still work, so
 * every ranked feed falls back to a chronological one — Discover to the global
 * feed, with its filters, since it has no chronological twin of its own. Those
 * pages carry no snapshot, so their cursor pages stay chronological too.
 *
 * shortcut: a ranked refetch that starts in that fallback and meets a live
 * snapshot mid-walk sends the new cursor chronologically and fails once;
 * Refresh recovers, so no per-page mode is tracked.
 */
async function fetchRankedPage(
  queryClient: QueryClient,
  queryKey: QueryKey,
  scope: "global" | "following" | "discover",
  filters: RankFilters,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<PostListPage> {
  const snapshotId = pinnedSnapshotId(queryClient, queryKey);
  const chronological = () =>
    listFeed(scope === "discover" ? "global" : scope, cursor ? { ...filters, cursor } : filters, {
      signal,
    }).then(hydratePostPage);
  if (cursor && !snapshotId) return chronological();
  if (snapshotId) {
    const params: ListRankedFeedParams = { ...filters, snapshotId };
    if (cursor) params.cursor = cursor;
    return listRankedFeed(scope, params, { signal }).then(hydratePostPage);
  }
  try {
    return await createFeedSnapshot(scope, filters, { signal }).then(hydratePostPage);
  } catch (error) {
    if (error instanceof RestApiError && isWritesBlocked(error)) return chronological();
    throw error;
  }
}

/** The maintenance 503's details (`reason`), parsed rather than asserted. */
const maintenanceDetails = z.object({ reason: z.literal("writes-blocked") });

/** The maintenance 503, not any other service outage. */
function isWritesBlocked(error: RestApiError): boolean {
  return error.status === 503 && maintenanceDetails.safeParse(error.details).success;
}

/** Authoritative query definitions shared by production atoms and test fixtures. */
export function postListQueryOptions({
  authorId,
  feed: scope,
  parentId,
  includeReplies,
  includeReposts,
  kind,
  q,
  gameSlug,
  ranked,
}: PostFeedParams) {
  const rankable =
    ranked === true &&
    (scope === "global" || scope === "following" || scope === "discover") &&
    !authorId &&
    !parentId &&
    !includeReplies &&
    !includeReposts &&
    !kind;
  const input: PostListInput = { limit: POST_PAGE_SIZE };
  if (authorId) input.authorId = authorId;
  if (parentId) input.parentId = parentId;
  if (kind === "shares") input.kind = "shares";
  else if (kind === "replies") input.kind = "replies";
  else if (kind === "both" || includeReplies) input.includeReplies = true;
  // Same conditional-spread rule as the fields above: only a profile
  // feed sets this, so every other feed's key stays exactly as it was.
  if (includeReposts) input.includeReposts = true;
  // Discover filters ride the same rule: absent means no key entry, so
  // the unfiltered global feed keeps its bare key and its cache entry.
  const trimmedQ = q?.trim();
  if (trimmedQ) input.q = trimmedQ;
  const trimmedGame = gameSlug?.trim();
  if (trimmedGame) input.gameSlug = trimmedGame;
  // The global feed keeps a bare key (see the note on the conditional
  // spreads above); the scoped feeds carry their discriminator. Ranked
  // is its own discriminator beside them: a ranked global feed never
  // shares a cache entry with its chronological twin.
  if (scope === "following" || scope === "bookmarks" || scope === "discover") {
    input.feed = scope;
  }
  if (rankable) input.ranked = true;

  // An expired ranked snapshot is a BAD_REQUEST the server will refuse
  // again — retrying resends the same id, so Refresh (a new snapshot) owns
  // recovery, never the retryer.
  return {
    ...infiniteQueryOptions({
      queryKey: [...postListQueryKeyPrefix, input] as const,
      queryFn: ({ client, queryKey, pageParam, signal }) => {
        // The key's own input is the single source of every filter below.
        const page: PageParams = { limit: POST_PAGE_SIZE };
        if (pageParam) page.cursor = pageParam;
        if (scope === "bookmarks") return listBookmarks(page, { signal }).then(hydratePostPage);
        if (parentId) {
          const params: ListPostRepliesParams = { ...page };
          if (authorId) params.authorId = authorId;
          return listPostReplies(parentId, params, { signal }).then(hydratePostPage);
        }
        const filters: RankFilters = { limit: page.limit };
        if (input.q) filters.q = input.q;
        if (input.gameSlug) filters.gameSlug = input.gameSlug;
        if (rankable || scope === "discover") {
          return fetchRankedPage(client, queryKey, scope, filters, pageParam, signal);
        }
        if (authorId) {
          const params: ListUserPostsParams = { ...page };
          if (input.kind) params.kind = input.kind;
          if (input.includeReplies) params.includeReplies = true;
          if (input.includeReposts) params.includeReposts = true;
          return listUserPosts(authorId, params, { signal }).then(hydratePostPage);
        }
        const params: ListFeedParams = { ...page, ...filters };
        if (input.includeReplies) params.includeReplies = true;
        if (input.kind === "replies") params.kind = "replies";
        return listFeed(scope, params, { signal }).then(hydratePostPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** Loads continuation pages after the branch slice embedded in a direct-reply page. */
export function replyContinuationQueryOptions(rootPostId: string, initialCursor: string) {
  return {
    ...infiniteQueryOptions({
      queryKey: [
        ...postListQueryKeyPrefix,
        { limit: POST_PAGE_SIZE, continuationRootId: rootPostId, cursor: initialCursor },
      ] as const,
      queryFn: ({ pageParam, signal }) =>
        listReplyContinuation(
          rootPostId,
          { limit: POST_PAGE_SIZE, cursor: pageParam },
          { signal },
        ).then(hydratePostPage),
      initialPageParam: initialCursor,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The account/profile/follow key prefixes (plan 005 step 3). The generated
 * keys put the handle inside one path string, so no static tuple separates
 * one handle's profile from its follower page; these structured keys keep
 * each surface's entries separable by prefix.
 */
export const profileQueryKeyPrefix = ["/api/v1/users"] as const;
export const followersQueryKeyPrefix = ["/api/v1/users/followers"] as const;
export const followingQueryKeyPrefix = ["/api/v1/users/following"] as const;
export const followRequestsQueryKeyPrefix = ["/api/v1/me/follow-requests"] as const;

/** One profile's cache key — every handle's entry sits under the same prefix. */
export const profileQueryKey = (username: string) => [...profileQueryKeyPrefix, username] as const;
export const followersQueryKey = (username: string) =>
  [...followersQueryKeyPrefix, username] as const;
export const followingQueryKey = (username: string) =>
  [...followingQueryKeyPrefix, username] as const;

export function profileQueryOptions(username: string) {
  return {
    ...queryOptions({
      queryKey: profileQueryKey(username),
      queryFn: ({ signal }) => getApiV1UsersUsername(username, { signal }).then(hydrateProfile),
    }),
    retry: retryUnlessClientError,
    // Hover cards unmount when they close. Keep recently viewed profiles fresh
    // long enough that moving between links does not refetch the same person.
    staleTime: 60_000,
  };
}

/** The `/games` index's list parameters — `q` is the page's filter bar. */
export interface GameListParams {
  sort: "popularity" | "name" | "year" | "favorites" | "upcoming";
  q?: string;
}

/**
 * What favorite writes invalidate (plan 004 step 7): every directory listing,
 * and every profile's favorites rail. The listing's generated key starts with
 * the bare route path, so a prefix matches all of its pages. The rail's first
 * element embeds the username (`/api/v1/users/<name>/favorite-games`) and
 * query keys match whole elements, so "every rail" is a predicate.
 */
export const gameListQueryKeyPrefix = ["/api/v1/games"] as const;

const [favoritesRailStart = "", favoritesRailEnd = ""] =
  getGetApiV1UsersUsernameFavoriteGamesQueryKey("\0")[0].split("\0");

/** Every profile's favorites-rail query, whichever user. */
export function isFavoritesRailKey(queryKey: readonly unknown[]): boolean {
  const path = String(queryKey[0]);
  return path.startsWith(favoritesRailStart) && path.endsWith(favoritesRailEnd);
}

/**
 * The REST key prefixes the visibility sweeps invalidate (plan 005 step 3):
 * the generated Search keys start with the route path, so the bare path
 * matches every page and every query string.
 */
export const searchTypeaheadQueryKeyPrefix = ["/api/v1/search/typeahead"] as const;
export const searchUsersQueryKeyPrefix = ["/api/v1/search/users"] as const;
export const searchPostsQueryKeyPrefix = ["/api/v1/search/posts"] as const;

/**
 * The REST key prefixes the notification surfaces read and invalidate. The
 * generated list key starts with the route path, so the bare path matches
 * every page; the badge lives under its own path, so clearing both takes both
 * prefixes (there is no single tuple that is a prefix of each).
 */
export const notificationsQueryKeyPrefix = ["/api/v1/notifications"] as const;
export const notificationListQueryKeyPrefix = untagged(
  getGetApiV1NotificationsQueryKey({ limit: NOTIFICATION_PAGE_SIZE }),
);
export const notificationUnreadCountQueryKeyPrefix = [
  "/api/v1/notifications/unread-count",
] as const;

/**
 * One game's public page. `retryUnlessClientError` because a NOT_FOUND slug
 * is a client error — retrying it would just ask again for a game that is
 * not there.
 */
export function gameQueryOptions(slug: string) {
  return {
    ...getGetApiV1GamesSlugQueryOptions(slug, { locale: getLocale() }),
    retry: retryUnlessClientError,
  };
}

/**
 * One profile's favorites rail (issue Q25): the games a user has favorited,
 * newest first, with cursor pagination. Fresh on every profile view — a
 * showcase, not a feed to keep warm.
 */
export function gameFavoritesQueryOptions(username: string) {
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getGetApiV1UsersUsernameFavoriteGamesQueryKey(username)),
      queryFn: ({ pageParam, signal }) => {
        const params: GetApiV1UsersUsernameFavoriteGamesParams = {};
        if (pageParam) params.cursor = pageParam;
        return getApiV1UsersUsernameFavoriteGames(username, params, { signal });
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** The viewer's own linked gaming accounts, settings included. */
export function gamingAccountsQueryOptions() {
  return { ...getListGamingAccountsQueryOptions(), retry: retryUnlessClientError };
}

/** The gaming accounts one profile shows the viewer. */
export function userGamingQueryOptions(username: string) {
  return { ...getGetUserGamingQueryOptions(username), retry: retryUnlessClientError };
}

/** What the viewer's own linked accounts hold of one game. */
export function ownGameDataQueryOptions(slug: string) {
  return { ...getGetOwnGameDataQueryOptions(slug), retry: retryUnlessClientError };
}

const ownGameDataKeyStart = getGetOwnGameDataQueryKey("")[0];

/** What the viewer's own accounts hold, of whichever game. */
export function isOwnGameDataKey(queryKey: readonly unknown[]): boolean {
  return String(queryKey[0]).startsWith(ownGameDataKeyStart);
}

export const followedGamePlayersKeyPrefix = ["/api/v1/me/following/games"] as const;

/** The people the viewer follows who have one game. The slug is a part of its own, for the sweeps. */
export function followedGamePlayersQueryOptions(slug: string) {
  return queryOptions({
    queryKey: [...followedGamePlayersKeyPrefix, slug] as const,
    queryFn: ({ signal }) => getFollowedGamePlayers(slug, { signal }),
    retry: retryUnlessClientError,
  });
}

/** Which slice of which Steam library: `q` is the search box, `matchedOnly` keeps games MyTuums has a page for. */
export interface SteamLibraryQuery {
  username: string;
  linkId: string;
  sort: "playtime" | "recent" | "name" | "achievements";
  matchedOnly: boolean;
  q: string;
}

/** One Steam library. An unset filter stays out of the key, as in `gameListQueryOptions`. */
export function steamLibraryQueryOptions(
  { username, linkId, sort, matchedOnly, q }: SteamLibraryQuery,
  onPage: (page: GetUserSteamLibrary200, queryKey: QueryKey) => void,
) {
  const params: GetUserSteamLibraryParams = { linkId, sort };
  if (matchedOnly) params.matchedOnly = true;
  if (q) params.q = q;
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getGetUserSteamLibraryQueryKey(username, params)),
      queryFn: async ({ queryKey, pageParam, signal }) => {
        const input: GetUserSteamLibraryParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        const page = await getUserSteamLibrary(username, input, { signal });
        onPage(page, queryKey);
        return page;
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** One list of Riot matches: whose, and of which game. An unset `game` asks for both. */
export interface MatchListQuery {
  /** The profile. Null for the viewer's own, whatever they show to others. */
  username: string | null;
  /** One of their accounts of that provider. Unset asks for all of them. */
  linkId?: string | undefined;
  game?: MatchCard["game"] | undefined;
}

function matchListOptions<Page extends { status: "ok" | "unavailable"; nextCursor: string | null }>(
  queryKey: QueryKey,
  load: (page: { cursor?: string }, options: { signal: AbortSignal }) => Promise<Page>,
) {
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(queryKey),
      queryFn: async ({ pageParam, signal }) => {
        const page = await load(pageParam ? { cursor: pageParam } : {}, { signal });
        if (page.status === "unavailable") throw new GamingOutageError();
        return page;
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    // The API has already tried again before it answers with an outage.
    retry: (failureCount: number, error: Error) =>
      !(error instanceof GamingOutageError) && retryUnlessClientError(failureCount, error),
  };
}

/** The matches of a profile, or the viewer's own. */
export function matchesQueryOptions({ username, linkId, game }: MatchListQuery) {
  const filter = { ...(linkId && { linkId }), ...(game && { game }) };
  return username === null
    ? matchListOptions(getListOwnMatchesQueryKey(filter), (page, options) =>
        listOwnMatches({ ...filter, ...page }, options),
      )
    : matchListOptions(getGetUserMatchesQueryKey(username, filter), (page, options) =>
        getUserMatches(username, { ...filter, ...page }, options),
      );
}

/** The matches the viewer and a profile's owner were both in. */
export function sharedMatchesQueryOptions(username: string, game?: MatchListQuery["game"]) {
  const filter = game ? { game } : {};
  return matchListOptions(getGetSharedMatchesQueryKey(username, filter), (page, options) =>
    getSharedMatches(username, { ...filter, ...page }, options),
  );
}

/** The CS2 matches of a profile, or the viewer's own. */
export function cs2MatchesQueryOptions({
  username,
  linkId,
}: Pick<MatchListQuery, "username" | "linkId">) {
  const filter = linkId ? { linkId } : {};
  return username === null
    ? matchListOptions(getListOwnCs2MatchesQueryKey(filter), (page, options) =>
        listOwnCs2Matches({ ...filter, ...page }, options),
      )
    : matchListOptions(getGetUserCs2MatchesQueryKey(username, filter), (page, options) =>
        getUserCs2Matches(username, { ...filter, ...page }, options),
      );
}

/** The CS2 matches the viewer and a profile's owner were both in. */
export function sharedCs2MatchesQueryOptions(username: string) {
  return matchListOptions(getGetSharedCs2MatchesQueryKey(username, {}), (page, options) =>
    getSharedCs2Matches(username, page, options),
  );
}

/** The Dota 2 matches of a profile, or the viewer's own. */
export function dota2MatchesQueryOptions({
  username,
  linkId,
}: Pick<MatchListQuery, "username" | "linkId">) {
  const filter = linkId ? { linkId } : {};
  return username === null
    ? matchListOptions(getListOwnDota2MatchesQueryKey(filter), (page, options) =>
        listOwnDota2Matches({ ...filter, ...page }, options),
      )
    : matchListOptions(getGetUserDota2MatchesQueryKey(username, filter), (page, options) =>
        getUserDota2Matches(username, { ...filter, ...page }, options),
      );
}

/** The Dota 2 matches the viewer and a profile's owner were both in. */
export function sharedDota2MatchesQueryOptions(username: string) {
  return matchListOptions(getGetSharedDota2MatchesQueryKey(username, {}), (page, options) =>
    getSharedDota2Matches(username, page, options),
  );
}

const userGamingKeyPattern =
  /^\/api\/v1\/(?:users\/[^/]+\/(?:gaming(?:\/(?:shared-)?(?:cs2|dota2)-matches)?|steam-library|matches|shared-matches)|me\/gaming-accounts\/(?:matches|cs2-matches|dota2-matches|games\/[^/]+))$/;

/** Every profile's gaming accounts, Steam libraries, Riot, CS2 and Dota 2 matches, and the viewer's own matches and game data: what a change to a link makes stale. */
export function isUserGamingKey(queryKey: readonly unknown[]): boolean {
  return userGamingKeyPattern.test(String(queryKey[0]));
}

/**
 * The game directory's list, keyset-paginated per sort. The conditional `q`
 * follows the same rule as `postListQueryOptions`' fields: a bare params
 * object for the unfiltered listing, a discriminated one the moment a filter
 * exists, so the two never share a cache entry.
 */
export function gameListQueryOptions({ sort, q }: GameListParams) {
  const params: GetApiV1GamesParams = { sort, limit: GAMES_PAGE_SIZE };
  const normalized = q?.trim();
  if (normalized) params.q = normalized;
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getGetApiV1GamesQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: GetApiV1GamesParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return getApiV1Games(input, { signal });
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

export function threadQueryOptions(postId: string) {
  return {
    ...queryOptions({
      queryKey: [...threadQueryKeyPrefix, postId] as const,
      queryFn: ({ signal }) => getPostThread(postId, { signal }).then(hydrateThread),
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The link preview card for one URL — the first URL of a post, as picked by
 * the linkifier (`firstLinkUrl`), never a URL the renderer would not link.
 *
 * The server caches the fetch per URL with its own revalidation window; this
 * staleTime only keeps remounts (a feed scrolling the same card back into
 * view) from re-asking. A `{ card: null }` answer is cached the same way —
 * "no card" is a stable property of the URL within the window, and refetching
 * it per view is exactly what the routes' rate tier exists to stop.
 *
 * Reading a card takes two routes: a public GET answers from the server's
 * cache, and only a signed-in viewer POSTs to have the page fetched, on a miss
 * or once the stored card is a week old: a card nobody refreshes is deleted
 * after 90 days, even one people still see every day. The viewer's state rides
 * in the key so a card an anonymous read left empty is asked for again once
 * they sign in.
 */
export function linkCardQueryOptions(url: string, isSignedIn: boolean) {
  return {
    ...queryOptions({
      queryKey: [...linkCardQueryKeyPrefix, url, isSignedIn] as const,
      queryFn: async ({ client, queryKey, signal }) => {
        const cached = await getLinkCard({ url }, { signal });
        if (!isSignedIn) return cached;
        if (!cached.card) return resolveLinkCard({ url }, { signal });
        if (Date.now() - Date.parse(cached.card.fetchedAt) > LINK_CARD_REFRESH_MS) {
          // Not awaited: the stored card shows meanwhile, and stays if this fails.
          resolveLinkCard({ url }).then(
            (fresh) => client.setQueryData(queryKey, fresh),
            () => {},
          );
        }
        return cached;
      },
    }),
    staleTime: 5 * 60_000,
    retry: retryUnlessClientError,
  };
}

export function userListQueryOptions(username: string, direction: FollowDirection) {
  const isFollowers = direction === "followers";
  return {
    ...infiniteQueryOptions({
      queryKey: isFollowers ? followersQueryKey(username) : followingQueryKey(username),
      queryFn: ({ pageParam, signal }) => {
        const params: GetApiV1UsersUsernameFollowersParams = { limit: FOLLOW_PAGE_SIZE };
        if (pageParam) params.cursor = pageParam;
        return (
          isFollowers
            ? getApiV1UsersUsernameFollowers(username, params, { signal })
            : getApiV1UsersUsernameFollowing(username, params, { signal })
        ).then(hydrateFollowListPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

export function searchUsersQueryOptions(q: string) {
  const normalized = q.trim();
  const params: GetApiV1SearchUsersParams = { q: normalized, limit: SEARCH_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getGetApiV1SearchUsersQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: GetApiV1SearchUsersParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return getApiV1SearchUsers(input, { signal }).then(hydrateSearchUsersPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    enabled: normalized.length > 0,
    retry: retryUnlessClientError,
    // Editing the query swaps the key, not the page: keep the previous
    // results mounted until the new ones land — the page-level twin of the
    // typeahead's placeholder (see atoms/search.ts).
    placeholderData: keepPreviousData,
  };
}

export function searchPostsQueryOptions(q: string) {
  const normalized = q.trim();
  const params: GetApiV1SearchPostsParams = { q: normalized, limit: SEARCH_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getGetApiV1SearchPostsQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: GetApiV1SearchPostsParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return getApiV1SearchPosts(input, { signal }).then(hydrateSearchPostsPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    enabled: normalized.length > 0,
    retry: retryUnlessClientError,
    placeholderData: keepPreviousData,
  };
}

/**
 * The moderation REST key prefixes the action sweeps invalidate (plan 005
 * area 7). The generated case key folds the target into one path string, so
 * the single-case detail gets a structured key of its own, separable by
 * prefix from the queue's.
 */
export const moderationQueueKeyPrefix = ["/api/v1/moderation/cases"] as const;
export const moderationCaseKeyPrefix = ["/api/v1/moderation/case"] as const;
export const moderationAuditLogKeyPrefix = ["/api/v1/moderation/actions"] as const;
export const moderationTeamKeyPrefix = ["/api/v1/moderation/team-members"] as const;
export const moderationUserSearchKeyPrefix = ["/api/v1/moderation/users"] as const;
export const blockedUsersKeyPrefix = untagged(getListBlockedQueryKey());

export function moderationQueueQueryOptions() {
  const params: ListModerationCasesParams = { limit: MODERATION_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getListModerationCasesQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: ListModerationCasesParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return listModerationCases(input, { signal }).then(hydrateModerationQueuePage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type comes from `initialPageParam`.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

export function auditLogQueryOptions() {
  const params: ListModerationActionsParams = { limit: MODERATION_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getListModerationActionsQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: ListModerationActionsParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return listModerationActions(input, { signal }).then(hydrateAuditLogPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type comes from `initialPageParam`.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

export function moderationCaseQueryOptions(ref: CaseRef) {
  return {
    ...queryOptions({
      queryKey: [...moderationCaseKeyPrefix, ref.targetType, ref.targetId] as const,
      queryFn: ({ signal }) =>
        getModerationCase(ref.targetType, ref.targetId, { signal }).then(
          hydrateModerationCaseDetail,
        ),
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The reports behind the ones `detail` opened with. The key holds what `detail`
 * says about its reports, so once a refresh finds a new, resolved or deleted
 * one, the pages loaded before it are left behind. The case keeps refetching on
 * window focus on purpose: a moderator back from another tab must decide on its
 * current state, and the loaded pages stay unless its reports did change.
 */
export function moderationCaseReportsQueryOptions(
  ref: CaseRef,
  detail:
    Pick<ModerationCaseDetail, "reportsNextCursor" | "reportCount" | "openReportCount"> | undefined,
) {
  return {
    ...infiniteQueryOptions({
      queryKey: [
        ...moderationCaseKeyPrefix,
        ref.targetType,
        ref.targetId,
        "reports",
        detail?.reportsNextCursor,
        detail?.reportCount,
        detail?.openReportCount,
      ] as const,
      queryFn: ({ pageParam, signal }) => {
        const params: ListModerationCaseReportsParams = {
          limit: MODERATION_CASE_REPORTS_PAGE_SIZE,
        };
        if (pageParam) params.cursor = pageParam;
        return listModerationCaseReports(ref.targetType, ref.targetId, params, { signal }).then(
          hydrateCaseReportsPage,
        );
      },
      initialPageParam: detail?.reportsNextCursor ?? undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

export function teamQueryOptions() {
  return {
    ...queryOptions({
      queryKey: untagged(getListModerationTeamQueryKey()),
      queryFn: ({ signal }) => listModerationTeam({ signal }),
    }),
    retry: retryUnlessClientError,
  };
}

/** The viewer's blocked users, newest block first, every date revived. */
export function blockedUsersQueryOptions() {
  return {
    ...queryOptions({
      queryKey: untagged(getListBlockedQueryKey()),
      queryFn: ({ signal }) => listBlocked({ signal }).then(hydrateBlockedUsers),
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The REST key prefixes the message surfaces read, patch and invalidate. The
 * generated keys start with the route path, so a bare path matches every page
 * and every query string. A thread's path embeds its conversation id, so "all
 * threads" is a predicate (`isMessageThreadKey`), not a prefix.
 */
export const conversationsQueryKeyPrefix = ["/api/v1/conversations"] as const;
export const messageRequestsQueryKeyPrefix = ["/api/v1/message-requests"] as const;

/** The key prefix of ONE conversation's thread query, every page and param set. */
export function messageThreadKeyPrefix(conversationId: string) {
  return getListThreadQueryKey(conversationId);
}

const threadKeyPattern = /^\/api\/v1\/conversations\/[^/]+\/messages$/;
const messageKeyPattern =
  /^\/api\/v1\/(?:conversations|message-requests|messages\/unread-count|users\/[^/]+\/conversation)(?:\/|$)/;

/** Every thread query, whichever conversation. */
export function isMessageThreadKey(queryKey: readonly unknown[]): boolean {
  return threadKeyPattern.test(String(queryKey[0]));
}

/** Every private-message query: inbox, requests, threads, badge, conversation lookups. */
export function isMessageQueryKey(queryKey: readonly unknown[]): boolean {
  return messageKeyPattern.test(String(queryKey[0]));
}

/** The viewer's active conversations, newest activity first (issue #408). */
export function conversationsQueryOptions() {
  const params: ListConversationsParams = { limit: MESSAGE_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getListConversationsQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: ListConversationsParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return listConversations(input, { signal }).then(hydrateConversationListPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** Pending message requests — first contact from people the viewer does not follow. */
export function messageRequestsQueryOptions() {
  const params: ListMessageRequestsParams = { limit: MESSAGE_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getListMessageRequestsQueryKey(params)),
      queryFn: ({ pageParam, signal }) => {
        const input: ListMessageRequestsParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return listMessageRequests(input, { signal }).then(hydrateMessageRequestPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** One conversation's messages, newest first — the thread pane's data. */
export function messageThreadQueryOptions(conversationId: string) {
  const params: ListThreadParams = { limit: MESSAGE_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: untagged(getListThreadQueryKey(conversationId, params)),
      queryFn: ({ pageParam, signal }) => {
        const input: ListThreadParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return listThread(conversationId, input, { signal }).then(hydrateMessageThread);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The messages badge and the requests entry's count. No polling: the badge
 * moves on the SSE push, on reconnect, and on the focus refetch every other
 * surface already lives by.
 */
export function messagesUnreadQueryOptions() {
  return {
    ...getGetMessageUnreadCountQueryOptions(),
    retry: retryUnlessClientError,
  };
}

/**
 * The visible conversation with one user, if any — what the profile "Message"
 * action resolves before composing a first message.
 */
export function conversationWithQueryOptions(userId: string) {
  return {
    ...getGetConversationWithUserQueryOptions(userId),
    retry: retryUnlessClientError,
  };
}

/** The viewer's notifications, newest first — one feed, no scope parameters. */
export function notificationsListQueryOptions() {
  const params: GetApiV1NotificationsParams = { limit: NOTIFICATION_PAGE_SIZE };
  return {
    ...infiniteQueryOptions({
      queryKey: notificationListQueryKeyPrefix,
      queryFn: ({ pageParam, signal }) => {
        const input: GetApiV1NotificationsParams = { ...params };
        if (pageParam) input.cursor = pageParam;
        return getApiV1Notifications(input, { signal }).then(hydrateNotificationListPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/** Inbound follow requests against the viewer's private account (issue #328), newest first. */
export function followRequestListQueryOptions() {
  return {
    ...infiniteQueryOptions({
      queryKey: followRequestsQueryKeyPrefix,
      queryFn: ({ pageParam, signal }) => {
        const params: GetApiV1MeFollowRequestsParams = { limit: FOLLOW_PAGE_SIZE };
        if (pageParam) params.cursor = pageParam;
        return getApiV1MeFollowRequests(params, { signal }).then(hydrateFollowRequestPage);
      },
      initialPageParam:
        // SAFETY: the first page has no cursor; the page-param type flows from the input getter.
        undefined as string | undefined,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    retry: retryUnlessClientError,
  };
}

/**
 * The unread badge count. No polling and no custom staleness: the app's
 * QueryClient defaults refetch on mount and on window focus, which is the
 * same freshness contract every other surface lives by — the badge moves
 * when the reader next looks at the app, not on a timer.
 */
export function unreadNotificationCountQueryOptions() {
  return {
    ...getGetApiV1NotificationsUnreadCountQueryOptions(),
    retry: retryUnlessClientError,
  };
}

/**
 * The removed post an appeal is about — what the appeal page shows above its
 * form so nobody has to argue about a post they cannot see.
 *
 * `enabled` gates two things at once. There may be no identifier at all (the
 * page's "nothing to appeal" state), and the route is session-gated while
 * the page itself is not: a signed-out visitor holding a suspension or ban
 * link would only ever get UNAUTHORIZED, so the query is never sent rather
 * than fired to fail. The form does not depend on any of this.
 */
export function appealPreviewQueryOptions(
  identifier: { token?: string; postId?: string },
  isSignedIn: boolean,
) {
  const params: PreviewAppealParams = identifier.token
    ? { token: identifier.token }
    : identifier.postId
      ? { postId: identifier.postId }
      : {};
  return {
    ...queryOptions({
      queryKey: untagged(getPreviewAppealQueryKey(params)),
      queryFn: ({ signal }) => previewAppeal(params, { signal }).then(hydrateAppealPreview),
    }),
    enabled: isSignedIn && (Boolean(identifier.token) || Boolean(identifier.postId)),
    retry: retryUnlessClientError,
  };
}

/**
 * The Team tab's account lookup — how staff reach someone the roster does not
 * list, so they can be granted a role.
 *
 * `enabled` gates the empty query the same way `searchUsersQueryOptions` does:
 * the field starts empty and the route rejects an empty `q`.
 */
export function teamSearchQueryOptions(q: string) {
  const normalized = q.trim();
  return {
    ...queryOptions({
      queryKey: untagged(getSearchModerationUsersQueryKey({ q: normalized })),
      queryFn: ({ signal }) => searchModerationUsers({ q: normalized }, { signal }),
    }),
    enabled: normalized.length > 0,
    retry: retryUnlessClientError,
  };
}
