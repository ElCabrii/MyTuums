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
  GetModerationCase200,
  GetModerationCase200AppealsItem,
  GetModerationCase200ReportsItem,
  GetModerationCase200Target,
  ListBlocked200,
  ListBlocked200ItemsItem,
  ListModerationActions200,
  ListModerationActions200ItemsItem,
  ListModerationActions200ItemsItemActor,
  ListModerationCases200,
  ListModerationCases200ItemsItem,
  ListModerationCases200ItemsItemAppealsItem,
  ListModerationCases200ItemsItemPreview,
  ListModerationTeam200,
  PreviewAppeal200,
  PreviewAppeal200PostAttachmentsItem,
} from "@/api/generated/model";
import type {
  BookmarkedPost,
  BookmarkedPostPage,
  GetLinkCard200Card,
  GetPostThread200,
  PostItem,
  PostPage,
  PostReplyPage,
  RankedPostPage,
} from "@/api/generated/model";

type RepostedBy = NonNullable<PostItem["repostedBy"]>;
/** A post as the web caches it: the REST feed row with its dates revived. */
export type Post = Omit<PostItem, "createdAt" | "editedAt" | "repostedBy"> & {
  createdAt: Date;
  editedAt: Date | null;
  repostedBy: (Omit<RepostedBy, "repostedAt"> & { repostedAt: Date }) | null;
};
/** One page of any post list (feed, ranked snapshot, profile, replies, bookmarks). */
export type PostListPage = Omit<PostReplyPage, "items" | "continuations" | "ranking"> & {
  items: Post[];
  ranking: RankedPostPage["ranking"] | null;
  continuations?: (Omit<NonNullable<PostReplyPage["continuations"]>[number], "items"> & {
    items: Post[];
  })[];
};
export type Thread = Omit<GetPostThread200, "post" | "ancestors"> & {
  post: Post;
  ancestors: Post[];
};
export type LinkCard = NonNullable<GetLinkCard200Card>;

/**
 * The one place REST's ISO date text becomes `Date`. Wire
 * types carry `createdAt`/`editedAt` as strings; every component and cache
 * updater expects `Date` instances, so each Search,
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

/**
 * Equal timestamps share one `Date`, so a refetch that repeats a row leaves it
 * untouched and `memo` can skip it: React Query's structural sharing counts
 * every new `Date` as a change. Nothing may mutate these dates.
 */
const dates = new Map<string, Date>();

function toDate(iso: string): Date {
  const known = dates.get(iso);
  if (known) return known;
  // Starting over only costs one full render.
  if (dates.size >= 10_000) dates.clear();
  const date = new Date(iso);
  dates.set(iso, date);
  return date;
}

function hydrateUser(user: GetApiV1SearchUsers200ItemsItem): SearchUser {
  return { ...user, createdAt: toDate(user.createdAt) };
}

function hydratePost(item: GetApiV1SearchPosts200ItemsItem): Post {
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    editedAt: item.editedAt === null ? null : toDate(item.editedAt),
  };
}

function hydrateFeedPost(item: PostItem | BookmarkedPost): Post {
  const { repostedBy } = item;
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    editedAt: item.editedAt === null ? null : toDate(item.editedAt),
    repostedBy:
      repostedBy === null ? null : { ...repostedBy, repostedAt: toDate(repostedBy.repostedAt) },
  };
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
  // SAFETY: only the reply page declares `continuations` (still wire-typed in
  // the spread), and it is replaced by the hydrated branches whenever the
  // server sent it; every other field, `ranking` included, is already exact.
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
  return {
    ...item,
    createdAt: toDate(item.createdAt),
    targetPostDeletedAt:
      item.targetPostDeletedAt === null ? null : toDate(item.targetPostDeletedAt),
    postAttachments: item.postAttachments,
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

/**
 * Moderation and appeals. Every date the API sends as ISO text
 * is revived here as a `Date`, so the queue, case dialog, audit log,
 * blocked list and appeal page keep reading `Date`s.
 */

/** The minimal account card every moderation payload embeds. */
type UserCard = NonNullable<ListModerationActions200ItemsItemActor>;

/** The attachment rows every post projection carries. */
type Attachments = Post["attachments"];

type EditEntry = { content: string; createdAt: Date };
type WireEditEntry = { content: string; createdAt: string };

function hydrateEditHistory(history: WireEditEntry[]): EditEntry[] {
  return history.map((entry) => ({ ...entry, createdAt: toDate(entry.createdAt) }));
}

function toAttachments(wire: PreviewAppeal200PostAttachmentsItem[]): Attachments {
  return wire;
}

/** One page of `GET /api/v1/moderation/cases`: one case per reported target. */
type CaseAppeal = Omit<ListModerationCases200ItemsItemAppealsItem, "createdAt"> & {
  createdAt: Date;
};

/** The one-line target preview a queue row shows; null once the target is gone. */
export type CasePreview =
  | {
      kind: "post";
      excerpt: string;
      truncated: boolean;
      isReply: boolean;
      removed: boolean;
      author: UserCard;
      attachments: Attachments;
    }
  | { kind: "user"; user: UserCard; banned: boolean; banExpires: Date | null }
  | { kind: "message"; excerpt: string; truncated: boolean; deleted: boolean; sender: UserCard };

/** The wire twin of {@link CasePreview}: the contract types the nullable union as `unknown`. */
type WireCasePreview =
  | (Omit<Extract<CasePreview, { kind: "post" }>, "attachments"> & {
      attachments: PreviewAppeal200PostAttachmentsItem[];
    })
  | (Omit<Extract<CasePreview, { kind: "user" }>, "banExpires"> & { banExpires: string | null })
  | Extract<CasePreview, { kind: "message" }>;

/** One case in the moderation queue. */
export type ModerationCase = Omit<
  ListModerationCases200ItemsItem,
  "newestAt" | "appeals" | "preview"
> & { newestAt: Date; appeals: CaseAppeal[]; preview: CasePreview | null };

/** One page of the moderation queue, ready for the cache. */
export type ModerationQueuePage = Omit<ListModerationCases200, "items"> & {
  items: ModerationCase[];
};

function hydrateCasePreview(preview: ListModerationCases200ItemsItemPreview): CasePreview | null {
  // SAFETY: the contract's nullable discriminated union reaches the generated
  // client as `unknown`; at runtime it is exactly `WireCasePreview | null`.
  const wire = preview as WireCasePreview | null;
  if (wire === null) return null;
  if (wire.kind === "user") return { ...wire, banExpires: hydrateOptionalDate(wire.banExpires) };
  if (wire.kind === "post") return { ...wire, attachments: toAttachments(wire.attachments) };
  return wire;
}

function hydrateModerationCase(item: ListModerationCases200ItemsItem): ModerationCase {
  return {
    ...item,
    newestAt: toDate(item.newestAt),
    appeals: item.appeals.map((appeal) => ({ ...appeal, createdAt: toDate(appeal.createdAt) })),
    preview: hydrateCasePreview(item.preview),
  };
}

export function hydrateModerationQueuePage(page: ListModerationCases200): ModerationQueuePage {
  return { ...page, items: page.items.map(hydrateModerationCase) };
}

type PostCaseWire = Extract<GetModerationCase200Target, { kind: "post" }>;
type MessageCaseWire = Extract<GetModerationCase200Target, { kind: "message" }>;
type UserCaseWire = Extract<GetModerationCase200Target, { kind: "user" }>;

/** The reported post or account is gone; only the case's reports remain. */
export type UnavailableCaseTarget = Extract<GetModerationCase200Target, { kind: "unavailable" }>;
type QuotedWire = NonNullable<PostCaseWire["quoted"]>;
type MessageRowWire = NonNullable<MessageCaseWire["message"]>;

/** A reported post as a moderator sees it: raw content, removal state, edit history. */
export type PostCaseTarget = Omit<
  PostCaseWire,
  "createdAt" | "removedAt" | "editedAt" | "editHistory" | "quoted" | "attachments"
> & {
  createdAt: Date;
  removedAt: Date | null;
  editedAt: Date | null;
  editHistory: EditEntry[];
  attachments: Attachments;
  quoted:
    | (Omit<QuotedWire, "editHistory" | "attachments"> & {
        editHistory: EditEntry[];
        attachments: Attachments;
      })
    | null;
};

/** A reported message: the row (if it still exists) and the reporters' frozen evidence. */
export type MessageCaseTarget = Omit<MessageCaseWire, "message" | "senderBanExpires"> & {
  senderBanExpires: Date | null;
  message:
    | (Omit<MessageRowWire, "createdAt" | "deletedAt" | "senderBanExpires"> & {
        createdAt: Date;
        deletedAt: Date | null;
        senderBanExpires: Date | null;
      })
    | null;
};

/** A reported account with its role and ban state. */
export type UserCaseTarget = Omit<UserCaseWire, "createdAt" | "banExpires"> & {
  createdAt: Date;
  banExpires: Date | null;
};

/** A moderation case detail: full report history, appeals and the moderator projection of the target. */
export type ModerationCaseDetail = Omit<GetModerationCase200, "reports" | "appeals" | "target"> & {
  reports: (Omit<GetModerationCase200ReportsItem, "createdAt" | "resolvedAt"> & {
    createdAt: Date;
    resolvedAt: Date | null;
  })[];
  appeals: (Omit<GetModerationCase200AppealsItem, "createdAt"> & { createdAt: Date })[];
  target: PostCaseTarget | MessageCaseTarget | UserCaseTarget | UnavailableCaseTarget;
};

function hydrateCaseTarget(
  target: GetModerationCase200Target,
): PostCaseTarget | MessageCaseTarget | UserCaseTarget | UnavailableCaseTarget {
  if (target.kind === "unavailable") return target;
  if (target.kind === "user") {
    return {
      ...target,
      createdAt: toDate(target.createdAt),
      banExpires: hydrateOptionalDate(target.banExpires),
    };
  }
  if (target.kind === "message") {
    const { message } = target;
    return {
      ...target,
      senderBanExpires: hydrateOptionalDate(target.senderBanExpires),
      message:
        message === null
          ? null
          : {
              ...message,
              createdAt: toDate(message.createdAt),
              deletedAt: hydrateOptionalDate(message.deletedAt),
              senderBanExpires: hydrateOptionalDate(message.senderBanExpires),
            },
    };
  }
  const { quoted } = target;
  return {
    ...target,
    createdAt: toDate(target.createdAt),
    removedAt: hydrateOptionalDate(target.removedAt),
    editedAt: hydrateOptionalDate(target.editedAt),
    editHistory: hydrateEditHistory(target.editHistory),
    attachments: toAttachments(target.attachments),
    quoted:
      quoted === null
        ? null
        : {
            ...quoted,
            editHistory: hydrateEditHistory(quoted.editHistory),
            attachments: toAttachments(quoted.attachments),
          },
  };
}

export function hydrateModerationCaseDetail(detail: GetModerationCase200): ModerationCaseDetail {
  return {
    ...detail,
    reports: detail.reports.map((report) => ({
      ...report,
      createdAt: toDate(report.createdAt),
      resolvedAt: hydrateOptionalDate(report.resolvedAt),
    })),
    appeals: detail.appeals.map((appeal) => ({ ...appeal, createdAt: toDate(appeal.createdAt) })),
    target: hydrateCaseTarget(detail.target),
  };
}

/** One audit-log entry: an action plus actor and target summaries. */
export type AuditEntry = Omit<ListModerationActions200ItemsItem, "createdAt"> & {
  createdAt: Date;
};

/** One page of the audit log, ready for the cache. */
export type AuditLogPage = Omit<ListModerationActions200, "items"> & { items: AuditEntry[] };

export function hydrateAuditLogPage(page: ListModerationActions200): AuditLogPage {
  return {
    ...page,
    items: page.items.map((entry) => ({ ...entry, createdAt: toDate(entry.createdAt) })),
  };
}

/** One person in the viewer's blocked list — the profile card plus the block's timestamp. */
export type BlockedUser = Omit<ListBlocked200ItemsItem, "createdAt" | "blockedAt"> & {
  createdAt: Date;
  blockedAt: Date;
};

/** The blocked list, newest block first. */
export type BlockedUsersList = Omit<ListBlocked200, "items"> & { items: BlockedUser[] };

export function hydrateBlockedUsers(list: ListBlocked200): BlockedUsersList {
  return {
    ...list,
    items: list.items.map((user) => ({
      ...user,
      createdAt: toDate(user.createdAt),
      blockedAt: toDate(user.blockedAt),
    })),
  };
}

/** The removed post an appeal is about (null when there is nothing to appeal). */
export type AppealPreview = {
  post:
    | (Omit<NonNullable<PreviewAppeal200["post"]>, "createdAt" | "attachments"> & {
        createdAt: Date;
        attachments: Attachments;
      })
    | null;
};

export function hydrateAppealPreview(preview: PreviewAppeal200): AppealPreview {
  const { post } = preview;
  return {
    post:
      post === null
        ? null
        : {
            ...post,
            createdAt: toDate(post.createdAt),
            attachments: toAttachments(post.attachments),
          },
  };
}

/** The staff roster (`GET /moderation/team-members`); the lookup shares its row. */
export type ModerationTeam = ListModerationTeam200;
