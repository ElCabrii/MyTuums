import { z } from "zod";
import {
  accountDeletionReminderEmail,
  accountDeletionScheduledEmail,
  moderationBanEmail,
  moderationCaseResolutionEmail,
  moderationRemovalEmail,
  moderationResolutionEmail,
  moderationRestoreEmail,
  moderationRoleEmail,
  moderationSuspensionEmail,
  moderationUnbanEmail,
  moderationUnsuspensionEmail,
  type EmailLocale,
  type OutgoingEmail,
} from "@my-tuums/auth/email";
import { APPEAL_TOKEN_TTL_MS } from "./appeal-token.js";

const APPEAL_DAYS = APPEAL_TOKEN_TTL_MS / (24 * 60 * 60 * 1000);

/** Fixed by the decision's statement. Optional: a row queued by the previous release has none. */
const reported = z.boolean().optional();

/** Serializable notice content captured by the moderation transaction. */
export const moderationEmailContent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("post_removed"),
    postText: z.string(),
    attachmentCount: z.number().int().nonnegative(),
    reason: z.string(),
    reported,
  }),
  z.object({ kind: z.literal("post_restored") }),
  z.object({
    kind: z.literal("user_suspended"),
    reason: z.string(),
    expiresAt: z.number().int().positive(),
    reported,
  }),
  z.object({ kind: z.literal("user_banned"), reason: z.string(), reported }),
  z.object({ kind: z.literal("user_unbanned") }),
  z.object({ kind: z.literal("user_unsuspended") }),
  z.object({ kind: z.literal("role_changed"), role: z.string(), reason: z.string().nullable() }),
  z.object({
    kind: z.literal("case_resolved"),
    outcome: z.enum(["actioned", "dismissed"]),
    note: z.string().nullable(),
  }),
  // Account deletion rides the same durable outbox (docs/product.md); the date is epoch ms.
  z.object({ kind: z.literal("account_deletion_scheduled"), scheduledFor: z.number().int() }),
  z.object({ kind: z.literal("account_deletion_reminder"), scheduledFor: z.number().int() }),
  z.object({
    kind: z.literal("appeal_resolved"),
    outcome: z.enum(["upheld", "overturned"]),
    note: z.string().nullable(),
  }),
]);

export type ModerationEmailContent = z.infer<typeof moderationEmailContent>;

/** Recovery and immediate delivery render the same committed snapshot. */
export async function renderModerationEmail(
  content: ModerationEmailContent,
  context: {
    webOrigin: string;
    locale: EmailLocale;
    appealUrl(): Promise<string>;
  },
): Promise<Omit<OutgoingEmail, "to">> {
  const { webOrigin, locale } = context;
  switch (content.kind) {
    case "post_removed":
      return moderationRemovalEmail(
        webOrigin,
        {
          postText: content.postText,
          attachmentCount: content.attachmentCount,
          reason: content.reason,
          reported: content.reported,
          appealDays: APPEAL_DAYS,
          appealUrl: await context.appealUrl(),
        },
        locale,
      );
    case "post_restored":
      return moderationRestoreEmail(webOrigin, locale);
    case "user_suspended":
      return moderationSuspensionEmail(
        webOrigin,
        {
          reason: content.reason,
          expiresAt: new Date(content.expiresAt),
          reported: content.reported,
          appealDays: APPEAL_DAYS,
          appealUrl: await context.appealUrl(),
        },
        locale,
      );
    case "user_banned":
      return moderationBanEmail(
        webOrigin,
        {
          reason: content.reason,
          reported: content.reported,
          appealDays: APPEAL_DAYS,
          appealUrl: await context.appealUrl(),
        },
        locale,
      );
    case "user_unbanned":
      return moderationUnbanEmail(webOrigin, locale);
    case "user_unsuspended":
      return moderationUnsuspensionEmail(webOrigin, locale);
    case "role_changed":
      return moderationRoleEmail(
        webOrigin,
        { role: content.role, reason: content.reason ?? undefined },
        locale,
      );
    case "case_resolved":
      return moderationCaseResolutionEmail(
        webOrigin,
        { outcome: content.outcome, note: content.note ?? undefined },
        locale,
      );
    case "account_deletion_scheduled":
      return accountDeletionScheduledEmail(webOrigin, new Date(content.scheduledFor), locale);
    case "account_deletion_reminder":
      return accountDeletionReminderEmail(webOrigin, new Date(content.scheduledFor), locale);
    case "appeal_resolved":
      return moderationResolutionEmail(
        webOrigin,
        { outcome: content.outcome, note: content.note ?? undefined },
        locale,
      );
  }
}
