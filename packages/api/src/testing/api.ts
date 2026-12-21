/**
 * The service calls behind every API operation, for suites that assert data
 * and effects and not HTTP behaviour (plan 005). Each function is the body of
 * the router handler it replaced: the same service call with the same
 * arguments, minus the middleware (session, consent, onboarding, role, rate
 * limit, NUL guard, zod parsing).
 *
 * A test whose assertion IS one of those gates, a status, an error envelope or
 * an input refusal, goes through `restRequest` (`./rest.ts`), where the
 * production middleware runs.
 */
import { localeFromRequest } from "@my-tuums/auth";
import type { z } from "zod";
import { AppError } from "../errors.js";
import type { Context, SessionUser } from "../context.js";
import { MESSAGE_PAGE_SIZE, MODERATION_PAGE_SIZE } from "../constants.js";
import { openAppeal } from "../appeal-intake.js";
import { reviewAppeal } from "../appeal-review.js";
import {
  banUser,
  removePost,
  restorePost,
  setRole,
  suspendUser,
  unbanUser,
} from "../moderation-actions.js";
import { previewAppeal } from "../moderation-appeals.js";
import {
  getModerationCase,
  listModerationQueue,
  resolveModerationCase,
} from "../moderation-queue.js";
import {
  blockUser,
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  purgeLinkCard,
  reportContent,
  searchModerationUsers,
  unblockUser,
} from "../moderation.js";
import type {
  appealOpenInput,
  appealPreviewInput,
  appealReviewInput,
  caseOutcome,
  caseTargetInput,
  linkCardPurgeInput,
  noteInput,
  reportInput,
  suspensionInput,
} from "../moderation-inputs.js";
import {
  acceptRequestAndPublish,
  createGroupAndPublish,
  declineRequestAndPublish,
  deleteMessageAndNotify,
  hideConversationAndPublish,
  inviteAndPublish,
  joinAndPublish,
  leaveAndPublish,
  markReadAndPublish,
  removeMemberAndPublish,
  renameAndPublish,
  sendMessageWithMedia,
} from "../message-service.js";
import {
  conversationWithUser,
  getMessageThread,
  listConversations,
  listMessageRequests,
  messageUnreadCount,
} from "../messages.js";
import type { SendMessageInput } from "../message-input.js";
import { resolveLinkCard } from "../link-card.js";
import { editPost } from "../post-mutations.js";
import {
  addPostBookmark,
  addPostReaction,
  removePostBookmark,
  removePostReaction,
} from "../post-reactions.js";
import { createPost, deletePostAndCleanUp } from "../post-service.js";
import type { createPostInput } from "../post-input.js";
import { getThread, listPosts } from "../posts.js";
import { RATE_LIMITS, rateLimitCapability } from "../rate-limit.js";
import type { UserRole } from "../roles.js";
import { requireVideoUploads, videoAction } from "../videos.js";

type PostListInput = Parameters<typeof listPosts>[1];
type Page = { cursor?: string | undefined; limit?: number | undefined };
type ResolveInput = z.input<typeof caseTargetInput> & {
  outcome: z.input<typeof caseOutcome>;
  note?: z.input<typeof noteInput>;
};

/** The signed-in caller, as `protectedProcedure` handed it to a handler. */
function caller(context: Context): SessionUser {
  if (!context.session?.user) throw new AppError("UNAUTHORIZED");
  return context.session.user;
}

/** The context a handler received: the caller's session user rides on it. */
function member(context: Context) {
  return { ...context, user: caller(context) };
}

function actor(context: Context) {
  const user = caller(context);
  // SAFETY: the admin plugin writes one of USER_ROLES; only a row inserted outside it holds NULL.
  return { actorId: user.id, actorRole: (user.role ?? "user") as UserRole };
}

export const api = {
  post: {
    create: (context: Context, input: z.input<typeof createPostInput>) =>
      createPost(member(context), caller(context), { attachments: [], ...input }),
    edit: (context: Context, input: { postId: string; content: string }) =>
      editPost(context.db, caller(context).id, input.postId, input.content),
    delete: (context: Context, input: { postId: string }) =>
      deletePostAndCleanUp(context, caller(context).id, input.postId),
    list: (context: Context, input: Omit<PostListInput, "viewerId" | "now"> = {}) =>
      // The router's zod default: a ranked snapshot is bound to its scope, so `feed` must be set.
      listPosts(context.db, {
        feed: "global",
        ...input,
        viewerId: context.session?.user.id ?? null,
      }),
    thread: (context: Context, input: { postId: string }) =>
      getThread(context.db, { postId: input.postId, viewerId: context.session?.user.id ?? null }),
    // The signed-in POST. A signed-out read is the REST GET (`readCachedLinkCard`).
    linkCard: async (context: Context, input: { url: string }) => ({
      card: await resolveLinkCard(
        { db: context.db, storage: context.storage, linkTransport: context.linkTransport },
        input.url,
      ),
    }),
    like: async (context: Context, input: { postId: string }) => ({
      postId: input.postId,
      likeCount: await addPostReaction(context.db, {
        postId: input.postId,
        actorId: caller(context).id,
        kind: "like",
      }),
      viewerHasLiked: true,
    }),
    unlike: async (context: Context, input: { postId: string }) => ({
      postId: input.postId,
      likeCount: await removePostReaction(context.db, {
        postId: input.postId,
        actorId: caller(context).id,
        kind: "like",
      }),
      viewerHasLiked: false,
    }),
    repost: async (context: Context, input: { postId: string }) => ({
      postId: input.postId,
      repostCount: await addPostReaction(context.db, {
        postId: input.postId,
        actorId: caller(context).id,
        kind: "repost",
      }),
      viewerHasReposted: true,
    }),
    unrepost: async (context: Context, input: { postId: string }) => ({
      postId: input.postId,
      repostCount: await removePostReaction(context.db, {
        postId: input.postId,
        actorId: caller(context).id,
        kind: "repost",
      }),
      viewerHasReposted: false,
    }),
    bookmark: (context: Context, input: { postId: string }) =>
      addPostBookmark(context.db, input.postId, caller(context).id),
    unbookmark: (context: Context, input: { postId: string }) =>
      removePostBookmark(context.db, input.postId, caller(context).id),
  },

  message: {
    send: (context: Context, input: Partial<SendMessageInput>) =>
      sendMessageWithMedia(member(context), caller(context).id, {
        body: "",
        images: [],
        ...input,
      }),
    conversations: (context: Context, input: Page = {}) =>
      listConversations(context.db, {
        limit: MESSAGE_PAGE_SIZE,
        ...input,
        viewerId: caller(context).id,
      }),
    requests: (context: Context, input: Page = {}) =>
      listMessageRequests(context.db, {
        limit: MESSAGE_PAGE_SIZE,
        ...input,
        viewerId: caller(context).id,
      }),
    thread: (context: Context, input: Page & { conversationId: string }) =>
      getMessageThread(context.db, {
        limit: MESSAGE_PAGE_SIZE,
        ...input,
        viewerId: caller(context).id,
      }),
    unreadCount: (context: Context) => messageUnreadCount(context.db, caller(context).id),
    accept: (context: Context, input: { conversationId: string }) =>
      acceptRequestAndPublish(member(context), caller(context).id, input.conversationId),
    decline: (context: Context, input: { conversationId: string }) =>
      declineRequestAndPublish(member(context), caller(context).id, input.conversationId),
    hide: (context: Context, input: { conversationId: string }) =>
      hideConversationAndPublish(member(context), caller(context).id, input.conversationId),
    conversationWith: (context: Context, input: { userId: string }) =>
      conversationWithUser(context.db, caller(context).id, input.userId),
    markRead: (context: Context, input: { conversationId: string; lastSeenMessageId: string }) =>
      markReadAndPublish(member(context), { ...input, viewerId: caller(context).id }),
    deleteMessage: (context: Context, input: { messageId: string }) =>
      deleteMessageAndNotify(member(context), caller(context).id, input.messageId),
    createGroup: (context: Context, input: { name: string; recipientIds: string[] }) =>
      createGroupAndPublish(member(context), caller(context).id, input),
    invite: (context: Context, input: { conversationId: string; userId: string }) =>
      inviteAndPublish(member(context), caller(context).id, input),
    join: (context: Context, input: { conversationId: string; confirmBlocked?: boolean }) =>
      joinAndPublish(member(context), caller(context).id, { confirmBlocked: false, ...input }),
    renameGroup: (context: Context, input: { conversationId: string; name: string }) =>
      renameAndPublish(member(context), caller(context).id, input),
    leaveGroup: (context: Context, input: { conversationId: string }) =>
      leaveAndPublish(member(context), caller(context).id, input.conversationId),
    removeMember: (context: Context, input: { conversationId: string; userId: string }) =>
      removeMemberAndPublish(member(context), caller(context).id, input),
  },

  moderation: {
    report: (context: Context, input: z.input<typeof reportInput>) =>
      reportContent(context.db, {
        reporterId: caller(context).id,
        targetType: input.targetType,
        targetId: input.targetId,
        reason: input.reason,
      }),
    block: (context: Context, input: { userId: string }) =>
      blockUser(context.db, caller(context).id, input.userId),
    unblock: (context: Context, input: { userId: string }) =>
      unblockUser(context.db, caller(context).id, input.userId),
    listBlocked: (context: Context) => listBlockedUsers(context.db, caller(context).id),
    removePost: async (context: Context, input: { postId: string; reason: string }) => {
      await removePost(member(context), {
        postId: input.postId,
        ...actor(context),
        reason: input.reason,
      });
      return { postId: input.postId, removed: true };
    },
    restorePost: async (context: Context, input: { postId: string; note?: string | undefined }) => {
      await restorePost(member(context), {
        postId: input.postId,
        ...actor(context),
        note: input.note,
      });
      return { postId: input.postId, restored: true };
    },
    purgeLinkCard: async (context: Context, input: z.input<typeof linkCardPurgeInput>) => {
      await purgeLinkCard(context.db, context.storage, {
        url: input.url,
        actorId: caller(context).id,
        reason: input.reason,
      });
      return { url: input.url, purged: true };
    },
    suspendUser: async (context: Context, input: z.input<typeof suspensionInput>) => {
      const banExpires = await suspendUser(member(context), {
        userId: input.userId,
        ...actor(context),
        reason: input.reason,
        durationSeconds: input.durationSeconds,
      });
      return { userId: input.userId, suspended: true, banExpires };
    },
    banUser: async (context: Context, input: { userId: string; reason: string }) => {
      await banUser(member(context), {
        userId: input.userId,
        ...actor(context),
        reason: input.reason,
      });
      return { userId: input.userId, banned: true };
    },
    unbanUser: async (context: Context, input: { userId: string; note?: string | undefined }) => {
      await unbanUser(member(context), {
        userId: input.userId,
        ...actor(context),
        note: input.note,
      });
      return { userId: input.userId, unbanned: true };
    },
    setRole: async (context: Context, input: { userId: string; role: UserRole }) => {
      await setRole(member(context), { userId: input.userId, ...actor(context), role: input.role });
      return { userId: input.userId, role: input.role };
    },
    team: (context: Context) => listModerationTeam(context.db, caller(context).id),
    searchUsers: (context: Context, input: { q: string }) =>
      searchModerationUsers(context.db, input.q, caller(context).id),
    auditLog: (context: Context, input: Page = {}) =>
      listAuditLog(context.db, {
        limit: MODERATION_PAGE_SIZE,
        ...input,
        viewerId: caller(context).id,
      }),
    queue: (context: Context, input: Page = {}) =>
      listModerationQueue(context.db, {
        viewerId: caller(context).id,
        cursor: input.cursor,
        limit: input.limit ?? MODERATION_PAGE_SIZE,
      }),
    case: (context: Context, input: z.input<typeof caseTargetInput>) =>
      getModerationCase(context.db, input, caller(context).id),
    resolve: (context: Context, input: ResolveInput) =>
      resolveModerationCase(member(context), {
        ...input,
        actorId: caller(context).id,
        emailLocale: localeFromRequest(context.headers ?? new Headers()),
      }),
    appealOpen: (context: Context, input: z.input<typeof appealOpenInput>) =>
      openAppeal(context.db, {
        ...input,
        sessionUserId: context.session?.user.id,
        appealToken: context.appealToken,
        charge: (key) => rateLimitCapability(context, RATE_LIMITS.report, key),
      }),
    appealPreview: (context: Context, input: z.input<typeof appealPreviewInput>) =>
      previewAppeal(context.db, context.appealToken, caller(context).id, input),
    appealReview: (context: Context, input: z.input<typeof appealReviewInput>) =>
      reviewAppeal(member(context), {
        ...input,
        ...actor(context),
        emailLocale: localeFromRequest(context.headers ?? new Headers()),
      }),
  },

  video: {
    begin: (context: Context, input: { byteSize: number }) =>
      videoAction(() => requireVideoUploads(context).begin(caller(context).id, input.byteSize)),
    status: (context: Context, input: { videoId: string }) =>
      videoAction(() => requireVideoUploads(context).status(input.videoId, caller(context).id)),
    finish: (context: Context, input: { videoId: string }) =>
      videoAction(() => requireVideoUploads(context).finish(input.videoId, caller(context).id)),
    cancel: async (context: Context, input: { videoId: string }) => {
      await videoAction(() =>
        requireVideoUploads(context).cancel(input.videoId, caller(context).id),
      );
      return { videoId: input.videoId };
    },
    pending: (context: Context) =>
      videoAction(() => requireVideoUploads(context).pending(caller(context).id)),
  },
};
