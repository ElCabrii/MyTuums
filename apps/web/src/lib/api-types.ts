import { RestApiError } from "@/api/rest-client";
import type {
  GetApiV1Games200,
  GetApiV1GamesSlug200,
  GetApiV1UsersUsernameFavoriteGames200,
} from "@/api/generated/model";
import type {
  AuditEntry,
  AuditLogPage,
  BlockedUser,
  FollowListPage,
  FollowListUser,
  FollowRequestItem,
  FollowRequestPage,
  LinkCard,
  Post,
  PostListPage,
  Thread,
  ConversationItem,
  ConversationListPage,
  Me,
  MessageItem,
  MessageRequestItem,
  MessageRequestPage,
  MessageThread,
  ModerationCase,
  ModerationCaseDetail,
  ModerationQueuePage,
  ModerationTeam,
  NotificationItem,
  NotificationListPage,
  ProfileData,
  SearchPostsPage,
  SearchTypeahead,
  SearchUsersPage,
  SentMessage,
} from "@/api/rest-dates";

/**
 * The account, profile and follow payloads are REST since plan 005 step 3,
 * with their dates hydrated by `src/api/rest-dates.ts`. These aliases keep the
 * components' imports on one module while the data comes from the generated
 * client (`src/api/generated`).
 */
export type {
  FollowListPage,
  FollowRequestItem,
  FollowRequestPage,
  LinkCard,
  Me,
  Post,
  PostListPage,
  ProfileData,
  Thread,
};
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

/**
 * The moderation and appeals payloads are REST since plan 005 area 7, with
 * their dates revived by `src/api/rest-dates.ts`.
 */
export type {
  AuditEntry,
  AuditLogPage,
  BlockedUser,
  ModerationCase,
  ModerationCaseDetail,
  ModerationQueuePage,
  ModerationTeam,
};
/** A person as served in the moderation team list. */
export type TeamMember = ModerationTeam["items"][number];

/**
 * One page of `GET /api/v1/notifications` and one row of it, both REST since
 * plan 005 step 3 with their dates hydrated by `src/api/rest-dates.ts`: the
 * row carries its type, read state, actor summary, and the post or moderation
 * action it references.
 */
export type { NotificationItem, NotificationListPage };

/**
 * The private-message payloads, REST since plan 005 area 6 with their dates
 * hydrated by `src/api/rest-dates.ts`: inbox rows, request rows, a thread
 * page (`body` is null on a sender's tombstone) and a just-sent message.
 */
export type {
  ConversationItem,
  ConversationListPage,
  MessageItem,
  MessageRequestItem,
  MessageRequestPage,
  MessageThread,
  SentMessage,
};

/** One attachment row of a thread message (image, voice note, or video). */
export type MessageAttachment = MessageItem["attachments"][number];

/**
 * A handle that doesn't exist won't start existing on the second attempt, and
 * neither will one the server rejected as malformed — only retry the failures
 * that might actually be transient.
 *
 * Lives here rather than inline now that the profile route and both follower
 * list routes need the same rule. REST reports 4xx as `RestApiError.status`,
 * so one status range stops retries for every query in the app.
 */
export function retryUnlessClientError(failureCount: number, error: Error): boolean {
  const isClientError = error instanceof RestApiError && error.status >= 400 && error.status < 500;
  return !isClientError && failureCount < 2;
}
