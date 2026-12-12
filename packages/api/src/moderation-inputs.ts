import { z } from "zod";
import { textInput } from "./text-input.js";
import { APPEAL_TOKEN_MAX_LENGTH } from "./appeal-token.js";
import { USER_ROLES } from "./roles.js";
import {
  APPEAL_REASON_MAX_LENGTH,
  APPEAL_REASON_MIN_LENGTH,
  LINK_CARD_URL_MAX_LENGTH,
  MODERATION_NOTE_MAX_LENGTH,
  MODERATION_PAGE_SIZE,
  MODERATION_PAGE_SIZE_MAX,
  CURSOR_MAX_ENCODED_LENGTH,
  POST_REPORT_REASONS,
  SEARCH_QUERY_MAX_LENGTH,
  SUSPENSION_MAX_SECONDS,
  SUSPENSION_MIN_SECONDS,
  USER_REPORT_REASONS,
} from "./constants.js";

/**
 * The two input schemas the moderation router files share.
 *
 * They live in their own leaf module so the router files never import each
 * other: `moderation.ts` assembles the router from `moderation-queue.ts` and
 * `moderation-appeals.ts`, so a shared schema imported from `moderation.ts`
 * would make those files import the module that imports them — a cycle that
 * fails at module evaluation (imports are hoisted, so the shared `const`
 * would still be in the temporal dead zone when the importing file's body
 * runs).
 */

/** A moderator's stated reason or note on an action. */
export const noteInput = textInput(z.string().trim().max(MODERATION_NOTE_MAX_LENGTH)).optional();

/** The cursor + limit pair every paginated moderation list takes. */
export const queueInput = z.object({
  cursor: z.string().min(1).max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(MODERATION_PAGE_SIZE_MAX).default(MODERATION_PAGE_SIZE),
});

/** A user id as the moderation calls take it: any non-empty id. */
export const userIdInput = z.string().min(1);

/** A moderator's required reason on an action. */
export const reasonInput = textInput(z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH));

/** Reports a post, user or message; the reason codes differ per kind. */
export const reportInput = z.discriminatedUnion("targetType", [
  z.object({
    targetType: z.literal("post"),
    targetId: z.uuid(),
    reason: z.enum(POST_REPORT_REASONS),
  }),
  z.object({
    targetType: z.literal("user"),
    targetId: userIdInput,
    reason: z.enum(USER_REPORT_REASONS),
  }),
  z.object({
    targetType: z.literal("message"),
    targetId: z.uuid(),
    reason: z.enum(POST_REPORT_REASONS),
  }),
]);

export const suspensionInput = z.object({
  userId: userIdInput,
  reason: reasonInput,
  durationSeconds: z.number().int().min(SUSPENSION_MIN_SECONDS).max(SUSPENSION_MAX_SECONDS),
});

export const linkCardPurgeInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
  reason: reasonInput,
});

/** The case a moderator opens; a post or message id is a uuid, a user id is not. */
export const caseTargetInput = z.discriminatedUnion("targetType", [
  z.object({ targetType: z.literal("post"), targetId: z.uuid() }),
  z.object({ targetType: z.literal("user"), targetId: userIdInput }),
  z.object({ targetType: z.literal("message"), targetId: z.uuid() }),
]);

export const caseOutcome = z.enum(["actioned", "dismissed"]);

export const resolveInput = z.discriminatedUnion("targetType", [
  z.object({
    targetType: z.literal("post"),
    targetId: z.uuid(),
    outcome: caseOutcome,
    note: noteInput,
  }),
  z.object({
    targetType: z.literal("user"),
    targetId: userIdInput,
    outcome: caseOutcome,
    note: noteInput,
  }),
  z.object({
    targetType: z.literal("message"),
    targetId: z.uuid(),
    outcome: caseOutcome,
    note: noteInput,
  }),
]);

const appealToken = z.string().min(1).max(APPEAL_TOKEN_MAX_LENGTH);

/** Opens an appeal from the emailed capability (`token`) or the signed-in author's removed post. */
export const appealOpenInput = z.object({
  token: appealToken.optional(),
  postId: z.uuid().optional(),
  reason: textInput(z.string().trim().min(APPEAL_REASON_MIN_LENGTH).max(APPEAL_REASON_MAX_LENGTH)),
});

export const appealPreviewInput = z.object({
  token: appealToken.optional(),
  postId: z.uuid().optional(),
});

export const appealOutcome = z.enum(["upheld", "overturned"]);

export const appealReviewInput = z.object({
  appealId: z.uuid(),
  outcome: appealOutcome,
  note: noteInput,
});

export const roleInput = z.enum(USER_ROLES);
export const searchUsersInput = z.object({
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH),
});
