import { createRoute, z } from "@hono/zod-openapi";
import {
  CURSOR_ID_MAX_LENGTH,
  CURSOR_MAX_ENCODED_LENGTH,
  MODERATION_CASE_REPORTS_PAGE_SIZE,
  MODERATION_PAGE_SIZE,
  MODERATION_PAGE_SIZE_MAX,
} from "../../constants.js";
import { messageReportSnapshot } from "../../message-report.js";
import {
  appealOpenInput,
  appealOutcome,
  appealPreviewInput,
  appealReviewInput,
  caseOutcome,
  caseTargetInput,
  linkCardPurgeInput,
  noteInput,
  reasonInput,
  reportInput,
  roleInput,
  searchUsersInput,
  suspensionInput,
  userIdInput,
} from "../../moderation-inputs.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf } from "../schema.js";
import { postAttachmentSchema } from "../posts/contract.js";
import { userCardSchema } from "../user-card.js";

/**
 * The moderation and appeals REST surface. The inputs are the shared schemas
 * in `moderation-inputs.ts`; the outputs name every field, dates as ISO text.
 */

const tags = ["moderation"];

const userCard = userCardSchema;
const rosterUser = userCard.extend({ role: z.string().nullable() });
const blockedUser = userCard.extend({
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  blockedAt: isoDateTime,
});

export const reportResultSchema = z.object({ reported: z.literal(true) });
export const blockResultSchema = z.object({ userId: z.string(), blocked: z.boolean() });
export const blockedUsersSchema = z.object({ items: z.array(blockedUser) });
export const removePostResultSchema = z.object({ postId: z.string(), removed: z.literal(true) });
export const restorePostResultSchema = z.object({ postId: z.string(), restored: z.literal(true) });
export const purgeLinkCardResultSchema = z.object({ url: z.string(), purged: z.literal(true) });
export const suspendUserResultSchema = z.object({
  userId: z.string(),
  suspended: z.literal(true),
  banExpires: isoDateTime,
});
export const banUserResultSchema = z.object({ userId: z.string(), banned: z.literal(true) });
export const unbanUserResultSchema = z.object({ userId: z.string(), unbanned: z.literal(true) });
export const setRoleResultSchema = z.object({ userId: z.string(), role: roleInput });
export const teamSchema = z.object({ items: z.array(rosterUser) });
export const searchUsersResultSchema = z.object({ items: z.array(rosterUser) });

const actionDetails = z.object({
  oldRole: z.string().optional(),
  newRole: z.string().optional(),
  durationSeconds: z.number().int().optional(),
  outcome: z.string().optional(),
  reporterCount: z.number().int().optional(),
});
export const auditActionSchema = z.object({
  id: z.string(),
  action: z.string(),
  actorId: z.string().nullable(),
  targetType: z.string(),
  targetPostId: z.string().nullable(),
  targetUserId: z.string().nullable(),
  reason: z.string().nullable(),
  note: z.string().nullable(),
  details: actionDetails,
  createdAt: isoDateTime,
  actor: userCard.nullable(),
  targetUser: userCard.nullable(),
});
export const auditLogSchema = pageOf(auditActionSchema);

const queueAppeal = z.object({ id: z.string(), reason: z.string(), createdAt: isoDateTime });
const casePreview = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("post"),
    excerpt: z.string(),
    truncated: z.boolean(),
    isReply: z.boolean(),
    removed: z.boolean(),
    author: userCard,
    attachments: z.array(postAttachmentSchema),
  }),
  z.object({
    kind: z.literal("user"),
    user: userCard,
    banned: z.boolean(),
    banExpires: isoDateTime.nullable(),
  }),
  z.object({
    kind: z.literal("message"),
    excerpt: z.string(),
    truncated: z.boolean(),
    deleted: z.boolean(),
    sender: userCard,
  }),
]);
export const moderationQueueSchema = pageOf(
  z.object({
    targetType: z.enum(["post", "user", "message"]),
    targetId: z.string(),
    newestAt: isoDateTime,
    reportCount: z.number().int(),
    reasons: z.array(z.string()),
    appeals: z.array(queueAppeal),
    preview: casePreview.nullable(),
  }),
);

const editHistory = z.object({
  editHistory: z.array(z.object({ content: z.string(), createdAt: isoDateTime })),
  editHistoryTruncated: z.boolean(),
});
const caseTarget = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    message: z
      .object({
        id: z.string(),
        conversationId: z.string(),
        body: z.string(),
        createdAt: isoDateTime,
        deletedAt: isoDateTime.nullable(),
        sender: userCard,
        senderBanned: z.boolean(),
        senderBanExpires: isoDateTime.nullable(),
      })
      .nullable(),
    sender: userCard.nullable(),
    senderBanned: z.boolean(),
    senderBanExpires: isoDateTime.nullable(),
    evidence: z.array(z.object({ reporterId: z.string(), snapshot: messageReportSnapshot })),
  }),
  editHistory.extend({
    kind: z.literal("post"),
    id: z.string(),
    content: z.string(),
    createdAt: isoDateTime,
    parentId: z.string().nullable(),
    quotedPostId: z.string().nullable(),
    quoted: editHistory
      .extend({
        id: z.string(),
        content: z.string(),
        removed: z.boolean(),
        deleted: z.boolean(),
        removedReason: z.string().nullable(),
        attachments: z.array(postAttachmentSchema),
        author: userCard,
      })
      .nullable(),
    removedAt: isoDateTime.nullable(),
    removedBy: z.string().nullable(),
    removedReason: z.string().nullable(),
    editedAt: isoDateTime.nullable(),
    attachments: z.array(postAttachmentSchema),
    author: userCard,
  }),
  userCard.extend({
    kind: z.literal("user"),
    bio: z.string().nullable(),
    bannerImage: z.string().nullable(),
    createdAt: isoDateTime,
    isPrivate: z.boolean().nullable(),
    role: z.string().nullable(),
    banned: z.boolean().nullable(),
    banExpires: isoDateTime.nullable(),
    banReason: z.string().nullable(),
  }),
  // The post or account is gone (purged, or an author-less tombstone); the
  // case is identified by the top-level targetType and targetId.
  z.object({ kind: z.literal("unavailable") }),
]);
const caseReport = z.object({
  reporterId: z.string(),
  reason: z.string(),
  snapshotContent: z.string().nullable(),
  snapshotMediaKind: z.string().nullable(),
  createdAt: isoDateTime,
  resolvedAt: isoDateTime.nullable(),
  resolvedBy: z.string().nullable(),
  resolvedOutcome: z.string().nullable(),
  resolutionNote: z.string().nullable(),
});
export const moderationCaseReportsSchema = pageOf(caseReport);
export const moderationCaseSchema = z.object({
  targetType: z.enum(["post", "user", "message"]),
  targetId: z.string(),
  reports: z
    .array(caseReport)
    .describe(
      "Only the newest reports, one page of them. While reportsNextCursor is not null, pass it as the cursor of listModerationCaseReports to read the rest; reportCount and openReportCount count them all.",
    ),
  reportCount: z.number().int(),
  openReportCount: z.number().int(),
  reportsNextCursor: z.string().nullable(),
  appeals: z.array(queueAppeal.extend({ status: z.string() })),
  target: caseTarget,
});
export const resolveCaseResultSchema = z.object({
  targetType: z.enum(["post", "user", "message"]),
  targetId: z.string(),
  resolved: z.number().int(),
});

export const openAppealResultSchema = z.object({
  appealId: z.string(),
  status: z.literal("open"),
});
export const checkAppealResultSchema = z.object({ appealable: z.literal(true) });
export const appealPreviewSchema = z.object({
  post: z
    .object({
      id: z.string(),
      content: z.string(),
      createdAt: isoDateTime,
      removedReason: z.string().nullable(),
      attachments: z.array(postAttachmentSchema),
    })
    .nullable(),
});
export const reviewAppealResultSchema = z.object({
  appealId: z.string(),
  status: appealOutcome,
});

const userParam = z.object({ userId: userIdInput.max(CURSOR_ID_MAX_LENGTH) });
const postParam = z.object({ postId: z.uuid() });
const caseParams = z
  .object({
    targetType: z.enum(["post", "user", "message"]),
    targetId: userIdInput.max(CURSOR_ID_MAX_LENGTH),
  })
  .refine((target) => caseTargetInput.safeParse(target).success, {
    error: "A post or message case is identified by a uuid.",
  });
const pageQuery = z.object({
  cursor: z.string().min(1).max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(MODERATION_PAGE_SIZE_MAX).default(MODERATION_PAGE_SIZE),
});

const caseReportsQuery = pageQuery.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MODERATION_PAGE_SIZE_MAX)
    .default(MODERATION_CASE_REPORTS_PAGE_SIZE),
});

const body = <Schema extends z.ZodType>(schema: Schema, description: string) => ({
  ...jsonResponse(schema, description),
  required: true as const,
});

const readErrors = {
  400: errorResponse("Invalid input or cursor"),
  401: errorResponse("Not signed in"),
  403: errorResponse("Role, consent or onboarding requirement not met"),
  429: errorResponse("Rate limited"),
};
const writeErrors = {
  ...readErrors,
  404: errorResponse("No such target, or one the caller cannot see"),
  503: errorResponse("Writes paused or service unavailable"),
};

export const reportRoute = createRoute({
  method: "post",
  path: "/api/v1/reports",
  operationId: "report",
  tags,
  request: { body: body(reportInput, "The post, user or message and why") },
  responses: { 200: jsonResponse(reportResultSchema, "Reported"), ...writeErrors },
});

const blockPath = "/api/v1/me/blocks/{userId}";
export const listBlockedRoute = createRoute({
  method: "get",
  path: "/api/v1/me/blocks",
  operationId: "listBlocked",
  tags,
  responses: {
    200: jsonResponse(blockedUsersSchema, "Blocked users, newest first"),
    ...readErrors,
  },
});
export const blockUserRoute = createRoute({
  method: "put",
  path: blockPath,
  operationId: "blockUser",
  tags,
  request: { params: userParam },
  responses: { 200: jsonResponse(blockResultSchema, "Blocked"), ...writeErrors },
});
export const unblockUserRoute = createRoute({
  method: "delete",
  path: blockPath,
  operationId: "unblockUser",
  tags,
  request: { params: userParam },
  responses: { 200: jsonResponse(blockResultSchema, "Unblocked"), ...writeErrors },
});

export const openAppealRoute = createRoute({
  method: "post",
  path: "/api/v1/appeals",
  operationId: "openAppeal",
  tags,
  description:
    "The one signed-out write: the emailed link's token is the proof. Without a token a signed-in author appeals a removed post.",
  request: { body: body(appealOpenInput, "The appeal link or removed post, and the reason") },
  responses: {
    200: jsonResponse(openAppealResultSchema, "Appeal opened"),
    ...writeErrors,
    401: errorResponse("A removed-post appeal needs a session"),
    411: errorResponse("Length required"),
    413: errorResponse("Body too large"),
  },
});
export const checkAppealRoute = createRoute({
  method: "post",
  path: "/api/v1/appeals/checks",
  operationId: "checkAppeal",
  tags,
  description:
    "Whether opening this appeal would be accepted now; otherwise the refusal `openAppeal` would give. It needs no session either, and changes nothing. A POST so that the link's token stays out of URLs.",
  request: { body: body(appealPreviewInput, "The appeal link or removed post") },
  responses: {
    200: jsonResponse(checkAppealResultSchema, "The appeal can be opened"),
    ...writeErrors,
    401: errorResponse("A removed-post appeal needs a session"),
    413: errorResponse("Body too large"),
  },
});
export const previewAppealRoute = createRoute({
  method: "get",
  path: "/api/v1/appeals/previews",
  operationId: "previewAppeal",
  tags,
  request: { query: appealPreviewInput },
  responses: {
    200: jsonResponse(appealPreviewSchema, "The post an appeal is about, for its author"),
    ...readErrors,
    404: errorResponse("The post has no removal to appeal"),
  },
});
export const reviewAppealRoute = createRoute({
  method: "post",
  path: "/api/v1/appeals/{appealId}/reviews",
  operationId: "reviewAppeal",
  tags,
  request: {
    params: z.object({ appealId: z.uuid() }),
    body: body(appealReviewInput.omit({ appealId: true }), "Uphold or overturn"),
  },
  responses: { 200: jsonResponse(reviewAppealResultSchema, "Appeal reviewed"), ...writeErrors },
});

export const listCasesRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/cases",
  operationId: "listModerationCases",
  tags,
  request: { query: pageQuery },
  responses: {
    200: jsonResponse(moderationQueueSchema, "Unresolved reports merged with open appeals"),
    ...readErrors,
  },
});
export const getCaseRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/cases/{targetType}/{targetId}",
  operationId: "getModerationCase",
  tags,
  request: { params: caseParams },
  responses: {
    200: jsonResponse(moderationCaseSchema, "One case with its newest reports, appeals and target"),
    ...readErrors,
    404: errorResponse("No such target"),
  },
});
export const listCaseReportsRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/cases/{targetType}/{targetId}/reports",
  operationId: "listModerationCaseReports",
  tags,
  request: { params: caseParams, query: caseReportsQuery },
  responses: {
    200: jsonResponse(moderationCaseReportsSchema, "The reports of one case, newest first"),
    ...readErrors,
  },
});
export const resolveCaseRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/cases/{targetType}/{targetId}/resolutions",
  operationId: "resolveModerationCase",
  tags,
  request: {
    params: caseParams,
    body: body(z.object({ outcome: caseOutcome, note: noteInput }), "How the case ended"),
  },
  responses: { 200: jsonResponse(resolveCaseResultSchema, "Reports stamped"), ...writeErrors },
});

export const removePostRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/posts/{postId}/removals",
  operationId: "removePost",
  tags,
  request: { params: postParam, body: body(z.object({ reason: reasonInput }), "Why") },
  responses: { 200: jsonResponse(removePostResultSchema, "Post removed"), ...writeErrors },
});
export const restorePostRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/posts/{postId}/restorations",
  operationId: "restorePost",
  tags,
  request: { params: postParam, body: body(z.object({ note: noteInput }), "An optional note") },
  responses: { 200: jsonResponse(restorePostResultSchema, "Post restored"), ...writeErrors },
});
export const purgeLinkCardRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/link-card-purges",
  operationId: "purgeLinkCard",
  tags,
  request: { body: body(linkCardPurgeInput, "The card's URL and why") },
  responses: { 200: jsonResponse(purgeLinkCardResultSchema, "Card purged"), ...writeErrors },
});
export const suspendUserRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/users/{userId}/suspensions",
  operationId: "suspendUser",
  tags,
  request: {
    params: userParam,
    body: body(suspensionInput.omit({ userId: true }), "Why and for how long"),
  },
  responses: { 200: jsonResponse(suspendUserResultSchema, "User suspended"), ...writeErrors },
});
export const banUserRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/users/{userId}/bans",
  operationId: "banUser",
  tags,
  request: { params: userParam, body: body(z.object({ reason: reasonInput }), "Why") },
  responses: { 200: jsonResponse(banUserResultSchema, "User banned"), ...writeErrors },
});
export const unbanUserRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/users/{userId}/unbans",
  operationId: "unbanUser",
  tags,
  request: { params: userParam, body: body(z.object({ note: noteInput }), "An optional note") },
  responses: {
    200: jsonResponse(unbanUserResultSchema, "Ban or suspension lifted"),
    ...writeErrors,
  },
});
export const setRoleRoute = createRoute({
  method: "post",
  path: "/api/v1/moderation/users/{userId}/role-changes",
  operationId: "setUserRole",
  tags,
  request: { params: userParam, body: body(z.object({ role: roleInput }), "The new role") },
  responses: { 200: jsonResponse(setRoleResultSchema, "Role changed"), ...writeErrors },
});
export const listTeamRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/team-members",
  operationId: "listModerationTeam",
  tags,
  responses: { 200: jsonResponse(teamSchema, "Every account holding a role"), ...readErrors },
});
export const searchModerationUsersRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/users",
  operationId: "searchModerationUsers",
  tags,
  request: { query: searchUsersInput },
  responses: {
    200: jsonResponse(searchUsersResultSchema, "Accounts by handle or name, banned ones included"),
    ...readErrors,
  },
});
export const listAuditLogRoute = createRoute({
  method: "get",
  path: "/api/v1/moderation/actions",
  operationId: "listModerationActions",
  tags,
  request: { query: pageQuery },
  responses: { 200: jsonResponse(auditLogSchema, "The audit log, newest first"), ...readErrors },
});

export const moderationRoutes = [
  reportRoute,
  listBlockedRoute,
  blockUserRoute,
  unblockUserRoute,
  openAppealRoute,
  checkAppealRoute,
  previewAppealRoute,
  reviewAppealRoute,
  listCasesRoute,
  getCaseRoute,
  listCaseReportsRoute,
  resolveCaseRoute,
  removePostRoute,
  restorePostRoute,
  purgeLinkCardRoute,
  suspendUserRoute,
  banUserRoute,
  unbanUserRoute,
  setRoleRoute,
  listTeamRoute,
  searchModerationUsersRoute,
  listAuditLogRoute,
] as const;
