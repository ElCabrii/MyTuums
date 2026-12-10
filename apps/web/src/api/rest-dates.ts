import type {
  GetApiV1Notifications200,
  GetApiV1Notifications200ItemsItem,
  GetApiV1SearchPosts200,
  GetApiV1SearchPosts200ItemsItem,
  GetApiV1SearchTypeahead200,
  GetApiV1SearchUsers200,
  GetApiV1SearchUsers200ItemsItem,
} from "@/api/generated/model";
import type { Post } from "@/lib/orpc";

/**
 * The one place REST's ISO date text becomes `Date` (plan 005 step 3). Wire
 * types carry `createdAt`/`editedAt` as strings; every component and cache
 * updater expects the `Date` instances oRPC used to deliver, so each Search
 * and notification query maps its payload through here before it reaches the
 * cache.
 */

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
