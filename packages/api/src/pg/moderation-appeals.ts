import { ORPCError } from "@orpc/server";
import { and, desc, eq } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { moderationAction, post } from "@my-tuums/db/pg/schema";
import type { AppealTokenSigner } from "../appeal-token.js";
import { postAttachmentsSelection } from "./post-media.js";

const APPEAL_LINK_INVALID = "This appeal link is no longer valid.";

export interface AppealActionRow {
  id: string;
  action: string;
  actorId: string | null;
  targetType: string;
  targetId: string;
  details: unknown;
  createdAt: Date;
}

export async function appealActionTargetUser(
  db: Pick<PgDatabase, "select">,
  action: Pick<AppealActionRow, "targetType" | "targetId">,
): Promise<string | null> {
  if (action.targetType === "user") return action.targetId;
  const [target] = await db
    .select({ authorId: post.authorId })
    .from(post)
    .where(eq(post.id, action.targetId))
    .limit(1);
  return target?.authorId ?? null;
}

async function previewActionId(
  db: Pick<PgDatabase, "select">,
  appealToken: AppealTokenSigner,
  input: { token?: string; postId?: string },
): Promise<string> {
  if ((input.token ? 1 : 0) + (input.postId ? 1 : 0) !== 1) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Provide either an appeal link or the removed post.",
    });
  }
  if (input.token) {
    const payload = await appealToken.verify(input.token);
    if (!payload) {
      throw new ORPCError("BAD_REQUEST", {
        message: "This appeal link is invalid or has expired.",
      });
    }
    return payload.actionId;
  }
  const [removal] = await db
    .select({ id: moderationAction.id })
    .from(moderationAction)
    .where(
      and(
        eq(moderationAction.targetType, "post"),
        eq(moderationAction.action, "post_removed"),
        eq(moderationAction.targetId, input.postId!),
      ),
    )
    .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    .limit(1);
  if (!removal) {
    throw new ORPCError("NOT_FOUND", { message: "This post has no removal to appeal." });
  }
  return removal.id;
}

/** The author-gated preview of the post an appeal is about. */
export async function previewAppeal(
  db: Pick<PgDatabase, "select">,
  appealToken: AppealTokenSigner,
  viewerId: string,
  input: { token?: string; postId?: string },
) {
  const actionId = await previewActionId(db, appealToken, input);
  const [action] = await db
    .select({
      id: moderationAction.id,
      action: moderationAction.action,
      actorId: moderationAction.actorId,
      targetType: moderationAction.targetType,
      targetId: moderationAction.targetId,
      details: moderationAction.details,
      createdAt: moderationAction.createdAt,
    })
    .from(moderationAction)
    .where(eq(moderationAction.id, actionId))
    .limit(1);
  if (!action) throw new ORPCError("BAD_REQUEST", { message: APPEAL_LINK_INVALID });
  const targetUserId = await appealActionTargetUser(db, action);
  if (!targetUserId || targetUserId !== viewerId) {
    throw new ORPCError("BAD_REQUEST", { message: APPEAL_LINK_INVALID });
  }
  if (action.targetType !== "post") return { post: null };
  const [target] = await db
    .select({
      id: post.id,
      content: post.content,
      createdAt: post.createdAt,
      removedReason: post.removedReason,
      attachments: postAttachmentsSelection(true),
    })
    .from(post)
    .where(eq(post.id, action.targetId))
    .limit(1);
  return { post: target ?? null };
}
