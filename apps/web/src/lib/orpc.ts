import { createORPCClient, ORPCError } from "@orpc/client";
import { SimpleCsrfProtectionLinkPlugin } from "@orpc/client/plugins";
import { RPCLink } from "@orpc/client/fetch";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import type { RouterClient } from "@orpc/server";
import type { AppRouter } from "@my-tuums/api";
import { RestApiError } from "@/api/rest-client";
import type {
  GetApiV1Games200,
  GetApiV1GamesSlug200,
  GetApiV1UsersUsernameFavoriteGames200,
} from "@/api/generated/model";
import type {
  FollowListPage,
  FollowListUser,
  FollowRequestItem,
  FollowRequestPage,
  Me,
  NotificationItem,
  NotificationListPage,
  ProfileData,
  SearchPostsPage,
  SearchTypeahead,
  SearchUsersPage,
} from "@/api/rest-dates";

// In dev, Vite proxies /rpc -> http://localhost:3001/rpc; in prod the server
// serves the built SPA from the same origin, so `window.location.origin` is
// the API origin in both cases.
//
// This must be absolute: RPCLink calls `new URL(url)` with no base, so a bare
// "/rpc" throws "Failed to construct 'URL': Invalid URL" on every request.
// It's resolved lazily against the current origin so the module stays safe to
// import outside the browser (tests, tooling) where `location` is undefined.
const link = new RPCLink({
  url: () => new URL("/rpc", window.location.origin).toString(),
  // The mirror of the server's `SimpleCsrfProtectionHandlerPlugin` (see
  // apps/server/src/index.ts): adds the `x-csrf-token` header the server
  // requires, which a cross-origin `<form>` cannot send. The two defaults
  // agree on the header name and value; if one side is configured, the
  // other must be reconfigured to match.
  plugins: [new SimpleCsrfProtectionLinkPlugin()],
});

/** The raw oRPC client, for direct procedure calls outside the query layer. */
export let client = createORPCClient<RouterClient<AppRouter>>(link);

/** TanStack Query utilities over `client` — the layer atoms build query/mutation options from. */
export let orpc = createTanstackQueryUtils(client);

/**
 * Test-only seams: swap the module's live exports for utilities built over a
 * harness's fake client. Production never calls these; consumers keep
 * importing the same names, and ESM live bindings deliver the substitution.
 */
export function installTestClient<TestClient>(testClient: TestClient): void {
  client =
    // SAFETY: test clients implement the router's procedure surface by contract;
    // the inferred oRPC client type is wider than the seam needs to express.
    testClient as typeof client;
  orpc = createTanstackQueryUtils(client);
}

export function installTestOrpc<TestOrpc>(testOrpc: TestOrpc): void {
  // SAFETY: test utils are built by createTanstackQueryUtils over a fake client
  // carrying the router's procedure names.
  orpc = testOrpc as typeof orpc;
}

/**
 * One page of `post.list` — normally a keyset-paginated slice of posts;
 * direct-reply pages additionally carry their bounded inline continuations.
 */
export type PostListPage = Awaited<ReturnType<typeof client.post.list>>;
/** A single post as served by the API, with viewer-relative like state. */
export type Post = PostListPage["items"][number];
/** The `post.thread` payload: the focused post plus its ancestor chain. */
export type Thread = Awaited<ReturnType<typeof client.post.thread>>;

/** A resolved link preview card, as `post.linkCard` returns it. */
export type LinkCard = NonNullable<Awaited<ReturnType<typeof client.post.linkCard>>["card"]>;

/**
 * The account, profile and follow payloads are REST since plan 005 step 3,
 * with their dates hydrated by `src/api/rest-dates.ts`. These aliases keep the
 * components' imports on one module while the data comes from the generated
 * client (`src/api/generated`).
 */
export type { FollowListPage, FollowRequestItem, FollowRequestPage, Me, ProfileData };
/** One page of `GET /api/v1/users/{username}/followers` or `.../following`. */
export type UserListPage = FollowListPage;
/** A person as served in follower/following lists, with viewer-relative follow state. */
export type UserSummary = FollowListUser;
/** A user profile as served by `GET /api/v1/users/{username}`. */
export type Profile = ProfileData;
/** One account in the viewer's inbound follow-request inbox. */
export type FollowRequest = FollowRequestItem;

/**
 * The `search.typeahead` payload, now REST (`GET /api/v1/search/typeahead`)
 * with its dates hydrated by `src/api/rest-dates.ts`: up to five matching
 * profiles, plus a legacy always-empty `posts` field kept for rolling-deploy
 * compatibility.
 */
export type { SearchPostsPage, SearchTypeahead, SearchUsersPage };
/** One page of `search.users` — a keyset-paginated slice of user matches. */
export type SearchUser = SearchUsersPage["items"][number];

/**
 * One game's public page — `GET /api/v1/games/{slug}`'s payload. Games are
 * REST since plan 004 step 7; these three aliases keep the games components'
 * imports on one module while the data itself comes from the generated
 * client (`src/api/generated`).
 */
export type GamePageData = GetApiV1GamesSlug200;
/** One cover card in the game directory — `GET /api/v1/games`'s row. */
export type GameCard = GetApiV1Games200["items"][number];
/** One game in a profile's favorites rail — `GET /api/v1/users/{username}/favorite-games`'s row. */
export type FavoriteRailItem = GetApiV1UsersUsernameFavoriteGames200["items"][number];
/** A game as the search dropdown suggests it. */
export type TypeaheadGame = SearchTypeahead["games"][number];

/** One page of `moderation.queue` — unresolved report groups merged with open appeals. */
export type ModerationQueuePage = Awaited<ReturnType<typeof client.moderation.queue>>;
/** One case in the queue: reports and/or an open appeal against one target. */
export type ModerationCase = ModerationQueuePage["items"][number];
/** A moderation case detail — full report history, open appeal, moderator projection of target. */
export type ModerationCaseDetail = Awaited<ReturnType<typeof client.moderation.case>>;
/** One page of `moderation.auditLog`. */
export type AuditLogPage = Awaited<ReturnType<typeof client.moderation.auditLog>>;
/** One audit-log entry: an action plus actor and target summaries. */
export type AuditEntry = AuditLogPage["items"][number];
/** The `moderation.team` payload. */
export type ModerationTeam = Awaited<ReturnType<typeof client.moderation.team>>;
/** A person as served in the moderation team list. */
export type TeamMember = ModerationTeam["items"][number];
/** One person in the viewer's blocked list — the profile shape plus the block's timestamp. */
export type BlockedUser = Awaited<
  ReturnType<typeof client.moderation.listBlocked>
>["items"][number];

/**
 * One page of `GET /api/v1/notifications` and one row of it, both REST since
 * plan 005 step 3 with their dates hydrated by `src/api/rest-dates.ts`: the
 * row carries its type, read state, actor summary, and the post or moderation
 * action it references.
 */
export type { NotificationItem, NotificationListPage };

/** One page of `message.conversations` — the viewer's active inbox, newest activity first. */
export type ConversationListPage = Awaited<ReturnType<typeof client.message.conversations>>;
/** One inbox row: the other user, the last-message preview, and the unread flag. */
export type ConversationItem = ConversationListPage["items"][number];
/** One page of `message.requests` — pending first contact from non-followers. */
export type MessageRequestPage = Awaited<ReturnType<typeof client.message.requests>>;
/** One message-request row: the sender and their latest message's preview. */
export type MessageRequestItem = MessageRequestPage["items"][number];
/** The `message.thread` payload: the other user, the read cursor, and the messages. */
export type MessageThread = Awaited<ReturnType<typeof client.message.thread>>;
/** One message in a thread; `body` is null on a sender's tombstone. */
export type MessageItem = MessageThread["items"][number];
/** One attachment row of a thread message (image, voice note, or video). */
export type MessageAttachment = NonNullable<MessageItem["attachments"]>[number];
/** A stored message as `message.send` returns it — the optimistic row's authority. */
export type SentMessage = Awaited<ReturnType<typeof client.message.send>>;

/**
 * A handle that doesn't exist won't start existing on the second attempt, and
 * neither will one the server rejected as malformed — only retry the failures
 * that might actually be transient.
 *
 * Lives here rather than inline now that the profile route and both follower
 * list routes need the same rule. Both transports answer 4xx the same way:
 * oRPC as `ORPCError.status`, REST as `RestApiError.status`, so one status
 * range stops retries for every query in the app.
 */
export function retryUnlessClientError(failureCount: number, error: Error): boolean {
  const isClientError =
    (error instanceof ORPCError || error instanceof RestApiError) &&
    error.status >= 400 &&
    error.status < 500;
  return !isClientError && failureCount < 2;
}
