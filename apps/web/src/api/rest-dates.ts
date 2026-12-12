import type {
  GetApiV1Me200,
  GetApiV1MeFollowRequests200,
  GetApiV1MeFollowRequests200ItemsItem,
  GetApiV1Notifications200,
  GetApiV1Notifications200ItemsItem,
  GetApiV1SearchPosts200,
  GetApiV1SearchPosts200ItemsItem,
  GetApiV1SearchTypeahead200,
  GetApiV1SearchUsers200,
  GetApiV1SearchUsers200ItemsItem,
  GetApiV1UsersUsername200,
  GetApiV1UsersUsernameFollowers200,
  GetApiV1UsersUsernameFollowers200ItemsItem,
  GetApiV1UsersUsernameFollowing200,
  ListConversations200,
  ListConversations200ItemsItem,
  ListConversations200ItemsItemLastMessage,
  ListMessageRequests200,
  ListMessageRequests200ItemsItem,
  ListThread200,
  ListThread200ItemsItem,
  SendMessage200,
} from "@/api/generated/model";
import type {
  BookmarkedPost,
  BookmarkedPostPage,
  GetPostThread200,
  PostItem,
  PostPage,
  PostReplyPage,
  RankedPostPage,
} from "@/api/generated/model";
import type { Post, PostListPage, Thread } from "@/lib/orpc";

/**
 * The one place REST's ISO date text becomes `Date` (plan 005 step 3). Wire
 * types carry `createdAt`/`editedAt` as strings; every component and cache
 * updater expects the `Date` instances oRPC used to deliver, so each Search,
 * notification, account, profile, follow, feed and thread query maps its
 * payload through here before it reaches the cache.
 */

/** The caller's own account with every nullable date revived (plan 005 step 3). */
export type Me = Omit<
  GetApiV1Me200,
  "createdAt" | "updatedAt" | "banExpires" | "dateOfBirth" | "legalAcceptedAt"
> & {
  createdAt: Date;
  updatedAt: Date;
  banExpires: Date | null;
  dateOfBirth: Date | null;
  legalAcceptedAt: Date | null;
};

/** One profile with its `createdAt` revived. */
export type ProfileData = Omit<GetApiV1UsersUsername200, "createdAt"> & { createdAt: Date };

/** One followers/following row with both dates revived. */
export type FollowListUser = Omit<
  GetApiV1UsersUsernameFollowers200ItemsItem,
  "createdAt" | "followedAt"
> & { createdAt: Date; followedAt: Date };

/** One page of `GET /api/v1/users/{username}/followers` or `.../following`. */
export type FollowListPage = Omit<GetApiV1UsersUsernameFollowers200, "items"> & {
  items: FollowListUser[];
};

/** One inbound follow-request row with both dates revived. */
export type FollowRequestItem = Omit<
  GetApiV1MeFollowRequests200ItemsItem,
  "createdAt" | "requestedAt"
> & { createdAt: Date; requestedAt: Date };

/** One page of `GET /api/v1/me/follow-requests`, ready for the cache. */
export type FollowRequestPage = Omit<GetApiV1MeFollowRequests200, "items"> & {
  items: FollowRequestItem[];
};

/** A search account card with its `createdAt` revived. */
export type SearchUser = Omit<GetApiV1SearchUsers200ItemsItem, "createdAt"> & { createdAt: Date };

/** One page of `GET /api/v1/search/users`, ready for the caches. */
export type SearchUsersPage = Omit<GetApiV1SearchUsers200, "items"> & { items: SearchUser[] };

/** One page of `GET /api/v1/search/posts`; its rows are ordinary cached `Post`s. */
export type SearchPostsPage = Omit<GetApiV1SearchPosts200, "items"> & { items: Post[] };

/** The typeahead payload, its users' `createdAt` revived. */
export type SearchTypeahead = Omit<GetApiV1SearchTypeahead200, "users"> & { users: SearchUser[] };

/** One notification row with its dates revived for the components. */
export type NotificationItem = Omit<
  GetApiV1Notifications200ItemsItem,
  "createdAt" | "targetPostDeletedAt" | "postAttachments"
> & {
  createdAt: Date;
  targetPostDeletedAt: Date | null;
  postAttachments: Post["attachments"];
};

/** One page of `GET /api/v1/notifications`, ready for the caches. */
export type NotificationListPage = Omit<GetApiV1Notifications200, "items"> & {
  items: NotificationItem[];
};

/** A message preview with its `createdAt` revived. */
type LastMessage = Omit<NonNullable<ListConversations200ItemsItemLastMessage>, "createdAt"> & {
  createdAt: Date;
};

/** One inbox row with its dates revived. */
export type ConversationItem = Omit<
  ListConversations200ItemsItem,
  "lastMessageAt" | "lastReadAt" | "lastMessage"
> & { lastMessageAt: Date; lastReadAt: Date | null; lastMessage: LastMessage | null };

/** One page of `GET /api/v1/conversations`, ready for the cache. */
export type ConversationListPage = Omit<ListConversations200, "items"> & {
  items: ConversationItem[];
};

/** One pending request row with its dates revived. */
export type MessageRequestItem = Omit<
  ListMessageRequests200ItemsItem,
  "lastMessageAt" | "lastMessage"
> & { lastMessageAt: Date; lastMessage: LastMessage | null };

/** One page of `GET /api/v1/message-requests`, ready for the cache. */
export type MessageRequestPage = Omit<ListMessageRequests200, "items"> & {
  items: MessageRequestItem[];
};

/** One thread message with its dates revived. */
export type MessageItem = Omit<ListThread200ItemsItem, "createdAt" | "deletedAt"> & {
  createdAt: Date;
  deletedAt: Date | null;
};

/** One page of `GET /api/v1/conversations/{id}/messages`: the header plus its messages. */
export type MessageThread = Omit<ListThread200, "items" | "lastReadAt"> & {
  items: MessageItem[];
  lastReadAt: Date | null;
};

/** A stored message as `POST /api/v1/messages` returns it. */
export type SentMessage = Omit<SendMessage200, "createdAt"> & { createdAt: Date };

function toDate(iso: string): Date {
  return new Date(iso);
}

function hydrateUser(user: GetApiV1SearchUsers200ItemsItem): SearchUser {
  return { ...user, createdAt: toDate(user.createdAt) };
}

function hydratePost(item: GetApiV1SearchPosts200ItemsItem): Post {
  // SAFETY: search serves `postSelection`'s rows, the same projection every
  // feed does; the contract's nullable `video.duration` is that projection's
  // `number` at runtime. Search never attributes a repost: the contract widens
  // `repostedBy` to `unknown`, while the cached `Post` row types it
  // `RepostAttribution | null`.
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    editedAt: item.editedAt === null ? null : toDate(item.editedAt),
    repostedBy: null,
  } as Post;
}

function hydrateFeedPost(item: PostItem | BookmarkedPost): Post {
  const { repostedBy } = item;
  // SAFETY: feeds, threads and bookmarks serve `postSelection`'s rows; the
  // contract's nullable `video.duration` is that projection's `number` at
  // runtime (the same note as `hydratePost`).
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    editedAt: item.editedAt === null ? null : toDate(item.editedAt),
    repostedBy:
      repostedBy === null ? null : { ...repostedBy, repostedAt: toDate(repostedBy.repostedAt) },
  } as Post;
}

/**
 * One page of any post list: a feed, a ranked snapshot, a profile, a reply
 * page (its inline continuations included) or the bookmarks.
 */
export function hydratePostPage(
  page: PostPage | RankedPostPage | PostReplyPage | BookmarkedPostPage,
): PostListPage {
  const items = page.items.map(hydrateFeedPost);
  const continuations =
    "continuations" in page
      ? page.continuations?.map((branch) => ({
          ...branch,
          items: branch.items.map(hydrateFeedPost),
        }))
      : undefined;
  // SAFETY: `ranking` is `null` on every chronological page and the ranked
  // block's `expiresAt` stays the text the web already reads; only the
  // reply branch carries `continuations`, and only when the server sent it.
  return (continuations ? { ...page, items, continuations } : { ...page, items }) as PostListPage;
}

export function hydrateThread(thread: GetPostThread200): Thread {
  return {
    ...thread,
    post: hydrateFeedPost(thread.post),
    ancestors: thread.ancestors.map(hydrateFeedPost),
  };
}

export function hydrateMe(me: GetApiV1Me200): Me {
  return {
    ...me,
    createdAt: toDate(me.createdAt),
    updatedAt: toDate(me.updatedAt),
    banExpires: me.banExpires === null ? null : toDate(me.banExpires),
    dateOfBirth: me.dateOfBirth === null ? null : toDate(me.dateOfBirth),
    legalAcceptedAt: me.legalAcceptedAt === null ? null : toDate(me.legalAcceptedAt),
  };
}

export function hydrateProfile(profile: GetApiV1UsersUsername200): ProfileData {
  return { ...profile, createdAt: toDate(profile.createdAt) };
}

function hydrateFollowListUser(item: GetApiV1UsersUsernameFollowers200ItemsItem): FollowListUser {
  return { ...item, createdAt: toDate(item.createdAt), followedAt: toDate(item.followedAt) };
}

export function hydrateFollowListPage(
  page: GetApiV1UsersUsernameFollowers200 | GetApiV1UsersUsernameFollowing200,
): FollowListPage {
  return { ...page, items: page.items.map(hydrateFollowListUser) };
}

export function hydrateFollowRequestPage(page: GetApiV1MeFollowRequests200): FollowRequestPage {
  return {
    ...page,
    items: page.items.map((item) => ({
      ...item,
      createdAt: toDate(item.createdAt),
      requestedAt: toDate(item.requestedAt),
    })),
  };
}

function hydrateNotification(item: GetApiV1Notifications200ItemsItem): NotificationItem {
  // SAFETY: notifications serve the same `postAttachments` projection every
  // notification row always has; the contract's nullable `video.duration` is
  // that projection's `number` at runtime.
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    targetPostDeletedAt:
      item.targetPostDeletedAt === null ? null : toDate(item.targetPostDeletedAt),
    postAttachments: item.postAttachments as Post["attachments"],
  };
}

export function hydrateNotificationListPage(page: GetApiV1Notifications200): NotificationListPage {
  return { ...page, items: page.items.map(hydrateNotification) };
}

export function hydrateSearchTypeahead(page: GetApiV1SearchTypeahead200): SearchTypeahead {
  return { ...page, users: page.users.map(hydrateUser) };
}

export function hydrateSearchUsersPage(page: GetApiV1SearchUsers200): SearchUsersPage {
  return { ...page, items: page.items.map(hydrateUser) };
}

export function hydrateSearchPostsPage(page: GetApiV1SearchPosts200): SearchPostsPage {
  return { ...page, items: page.items.map(hydratePost) };
}

function hydrateLastMessage(message: ListConversations200ItemsItemLastMessage): LastMessage | null {
  return message === null ? null : { ...message, createdAt: toDate(message.createdAt) };
}

export function hydrateConversationListPage(page: ListConversations200): ConversationListPage {
  return {
    ...page,
    items: page.items.map((item) => ({
      ...item,
      lastMessageAt: toDate(item.lastMessageAt),
      lastReadAt: item.lastReadAt === null ? null : toDate(item.lastReadAt),
      lastMessage: hydrateLastMessage(item.lastMessage),
    })),
  };
}

export function hydrateMessageRequestPage(page: ListMessageRequests200): MessageRequestPage {
  return {
    ...page,
    items: page.items.map((item) => ({
      ...item,
      lastMessageAt: toDate(item.lastMessageAt),
      lastMessage: hydrateLastMessage(item.lastMessage),
    })),
  };
}

export function hydrateMessageThread(page: ListThread200): MessageThread {
  return {
    ...page,
    lastReadAt: page.lastReadAt === null ? null : toDate(page.lastReadAt),
    items: page.items.map((item) => ({
      ...item,
      createdAt: toDate(item.createdAt),
      deletedAt: item.deletedAt === null ? null : toDate(item.deletedAt),
    })),
  };
}

export function hydrateSentMessage(message: SendMessage200): SentMessage {
  return { ...message, createdAt: toDate(message.createdAt) };
}

/** A date-text field the cache holds as `Date` (mark-read and delete answers). */
export function hydrateOptionalDate(iso: string | null): Date | null {
  return iso === null ? null : toDate(iso);
}
