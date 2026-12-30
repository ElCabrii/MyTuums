import { AppError } from "./errors.js";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import {
  appeal,
  message,
  moderationAction,
  post,
  postEdit,
  report,
  user,
} from "@my-tuums/db/schema";
import type { EmailLocale } from "@my-tuums/auth";
import { EDIT_HISTORY_CASE_LIMIT, MODERATION_CASE_REPORTS_PAGE_SIZE } from "./constants.js";
import { createCursorCodec } from "./cursor.js";
import { moderationEmailInsert } from "./moderation-email.js";
import type { ModerationContext } from "./moderation-actions.js";
import {
  messageCaseSender,
  parseStoredMessageReportSnapshot,
  refreshMessageReportVideos,
  type StoredMessageReportSnapshot,
} from "./message-report.js";
import { keysetPage } from "./pagination.js";
import { postAttachmentsSelection, outerPost, type PostAttachment } from "./post-media.js";
import { runSql, textIn } from "./sql.js";
import { publicUserColumns, userCardColumns } from "./users.js";
import { requireRole } from "./moderation.js";
import { effectivelyBanned } from "./visibility.js";
import { lockUserState, withTransactionRetry } from "./transactions.js";
import { z } from "zod";
import { roleAtLeast } from "./roles.js";

/**
 * The merged queue, the case view and case resolution. The queue merges two
 * bounded queries in JS; the case view is the moderator projection (raw content, tombstones
 * included).
 */

const caseCursor = createCursorCodec(z.string().min(1));
const caseReportCursor = createCursorCodec(z.string().min(1));

type ReportGroupRow = {
  target_type: "post" | "user" | "message";
  target_id: string;
  newest_at: Date | string;
  report_count: number;
  reasons: string[];
};

type OpenAppealRow = {
  id: string;
  reason: string;
  created_at: Date | string;
  target_type: "post" | "user" | "message";
  target_id: string;
};

type MergedCase = {
  targetType: "post" | "user" | "message";
  targetId: string;
  newestAt: Date;
  reportCount: number;
  reasons: string[];
  appeals: { id: string; reason: string; createdAt: Date }[];
};

const QUEUE_EXCERPT_LENGTH = 140;

function excerptOf(content: string) {
  const points = [...content];
  if (points.length <= QUEUE_EXCERPT_LENGTH) return { excerpt: content, truncated: false };
  return { excerpt: points.slice(0, QUEUE_EXCERPT_LENGTH).join(""), truncated: true };
}

type PreviewPerson = {
  id: string;
  name: string;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
};

type CasePreview =
  | {
      kind: "post";
      excerpt: string;
      truncated: boolean;
      isReply: boolean;
      removed: boolean;
      author: PreviewPerson;
      attachments: PostAttachment[];
    }
  | {
      kind: "user";
      user: PreviewPerson;
      banned: boolean;
      banExpires: Date | null;
    }
  | {
      kind: "message";
      excerpt: string;
      truncated: boolean;
      deleted: boolean;
      sender: PreviewPerson;
    };

/**
 * One page of unresolved reports merged with open appeals. The viewer's own
 * cases (`caseSubjectId`) are left out of both halves before their limits, so
 * a moderator learns nothing about them and a page still fills.
 */
export async function listModerationQueue(
  db: Pick<PgDatabase, "select" | "execute">,
  args: { viewerId: string; cursor?: string; limit: number },
) {
  await requireRole(db, args.viewerId, "moderator");
  const decoded = args.cursor ? caseCursor.decode(args.cursor) : undefined;
  const limit = args.limit;

  // A reported message keeps its row for as long as its reports (content-retention.ts).
  const notAboutViewer = sql`and ${report.targetId} <> ${args.viewerId}
    and not exists (select 1 from ${post}
      where ${post.id} = ${report.targetId} and ${post.authorId} = ${args.viewerId})
    and not exists (select 1 from ${message}
      where ${message.id} = ${report.targetId} and ${message.senderId} = ${args.viewerId})`;
  const reportSideExclusion = decoded
    ? sql`and not exists (
        select 1 from ${appeal}
        inner join ${moderationAction} on ${moderationAction.id} = ${appeal.actionId}
        where ${appeal.status} = 'open'
          and ${moderationAction.targetType} = ${report.targetType}
          and ${moderationAction.targetId} = ${report.targetId}
          and (${appeal.createdAt}, ${moderationAction.targetId})
              >= (${sql.param(decoded.createdAt, appeal.createdAt)}, ${sql.param(decoded.id, report.targetId)})
      )`
    : sql``;
  const appealSideExclusion = decoded
    ? sql`and not exists (
        select 1 from ${report}
        where ${report.resolvedAt} is null
          and ${report.targetType} = ${moderationAction.targetType}
          and ${report.targetId} = ${moderationAction.targetId}
        group by ${report.targetType}, ${report.targetId}
        having (max(${report.createdAt}), ${report.targetId})
            >= (${sql.param(decoded.createdAt, appeal.createdAt)}, ${sql.param(decoded.id, moderationAction.targetId)})
      )`
    : sql``;

  const reportGroups = await runSql<ReportGroupRow>(
    db,
    // The reasons are read after the limit, for the page's cases only and through
    // `report_target_idx`: collecting them for every open report spilled to disk.
    sql`
      with report_cases as (
        select ${report.targetType} as target_type,
               ${report.targetId} as target_id,
               max(${report.createdAt}) as newest_at,
               count(*) as report_count
        from ${report}
        where ${report.resolvedAt} is null ${notAboutViewer} ${reportSideExclusion}
        group by ${report.targetType}, ${report.targetId}
        ${
          decoded
            ? sql`having (max(${report.createdAt}), ${report.targetId}) < (${sql.param(decoded.createdAt, report.createdAt)}, ${sql.param(decoded.id, report.targetId)})`
            : sql``
        }
        order by newest_at desc, ${report.targetId} desc
        limit ${limit + 1}
      )
      select report_cases.*,
             array(
               select ${report.reason} from ${report}
               where ${report.targetType} = report_cases.target_type
                 and ${report.targetId} = report_cases.target_id
                 and ${report.resolvedAt} is null
               group by ${report.reason}
               order by min(${report.createdAt}), ${report.reason}
             ) as reasons
      from report_cases`,
  );

  const openAppeals = await runSql<OpenAppealRow>(
    db,
    sql`
      with appeal_cases as (
        select ${moderationAction.targetType} as target_type,
               ${moderationAction.targetId} as target_id,
               max(${appeal.createdAt}) as newest_at
        from ${appeal}
        inner join ${moderationAction} on ${moderationAction.id} = ${appeal.actionId}
        where ${appeal.status} = 'open' and ${appeal.appellantId} <> ${args.viewerId}
          ${appealSideExclusion}
        group by ${moderationAction.targetType}, ${moderationAction.targetId}
        ${
          decoded
            ? sql`having (max(${appeal.createdAt}), ${moderationAction.targetId}) < (${sql.param(decoded.createdAt, appeal.createdAt)}, ${sql.param(decoded.id, moderationAction.targetId)})`
            : sql``
        }
        order by newest_at desc, target_id desc
        limit ${limit + 1}
      )
      select ${appeal.id} as id,
             ${appeal.reason} as reason,
             ${appeal.createdAt} as created_at,
             appeal_cases.target_type,
             appeal_cases.target_id
      from ${appeal}
      inner join ${moderationAction} on ${moderationAction.id} = ${appeal.actionId}
      inner join appeal_cases
        on appeal_cases.target_type = ${moderationAction.targetType}
        and appeal_cases.target_id = ${moderationAction.targetId}
      where ${appeal.status} = 'open'
      order by appeal_cases.newest_at desc,
               appeal_cases.target_id desc,
               ${appeal.createdAt} desc,
               ${appeal.id} desc`,
  );

  const byKey = new Map<string, MergedCase>();
  for (const group of reportGroups) {
    byKey.set(`${group.target_type}:${group.target_id}`, {
      targetType: group.target_type,
      targetId: group.target_id,
      newestAt: new Date(group.newest_at),
      reportCount: group.report_count,
      reasons: group.reasons,
      appeals: [],
    });
  }
  for (const open of openAppeals) {
    const key = `${open.target_type}:${open.target_id}`;
    const createdAt = new Date(open.created_at);
    const entry = byKey.get(key) ?? {
      targetType: open.target_type,
      targetId: open.target_id,
      newestAt: createdAt,
      reportCount: 0,
      reasons: [],
      appeals: [],
    };
    entry.appeals.push({ id: open.id, reason: open.reason, createdAt });
    if (createdAt.getTime() > entry.newestAt.getTime()) entry.newestAt = createdAt;
    byKey.set(key, entry);
  }

  const sorted = [...byKey.values()].sort((a, b) => {
    const byTime = b.newestAt.getTime() - a.newestAt.getTime();
    if (byTime !== 0) return byTime;
    if (a.targetId < b.targetId) return 1;
    if (a.targetId > b.targetId) return -1;
    return 0;
  });
  const hasMore = sorted.length > limit;
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  const previews = await loadPreviews(db, items);
  return {
    items: items.map((item) => ({
      ...item,
      preview: previews.get(`${item.targetType}:${item.targetId}`) ?? null,
    })),
    nextCursor: hasMore && last ? caseCursor.encode(last.newestAt, last.targetId) : null,
  };
}

async function loadPreviews(
  db: Pick<PgDatabase, "select">,
  cases: readonly MergedCase[],
): Promise<Map<string, CasePreview>> {
  const postIds = cases.filter((item) => item.targetType === "post").map((item) => item.targetId);
  const messageIds = cases
    .filter((item) => item.targetType === "message")
    .map((item) => item.targetId);
  const userIds = cases.filter((item) => item.targetType === "user").map((item) => item.targetId);
  const previews = new Map<string, CasePreview>();

  if (postIds.length > 0) {
    const rows = await db
      .select({
        id: post.id,
        content: post.content,
        parentId: post.parentId,
        removedAt: post.removedAt,
        attachments: postAttachmentsSelection(true),
        author: userCardColumns(),
      })
      .from(post)
      .innerJoin(user, eq(user.id, post.authorId))
      .where(textIn(post.id, postIds));
    for (const row of rows) {
      previews.set(`post:${row.id}`, {
        kind: "post",
        ...excerptOf(row.content),
        isReply: row.parentId !== null,
        removed: row.removedAt !== null,
        attachments: row.attachments,
        author: row.author,
      });
    }
  }
  if (messageIds.length > 0) {
    const rows = await db
      .select({
        id: message.id,
        body: message.body,
        deletedAt: message.deletedAt,
        sender: userCardColumns(),
      })
      .from(message)
      .innerJoin(user, eq(user.id, message.senderId))
      .where(textIn(message.id, messageIds));
    for (const row of rows) {
      previews.set(`message:${row.id}`, {
        kind: "message",
        ...excerptOf(row.body),
        deleted: row.deletedAt !== null,
        sender: row.sender,
      });
    }
  }
  if (userIds.length > 0) {
    const rows = await db
      .select({
        ...userCardColumns(),
        banned: effectivelyBanned,
        banExpires: user.banExpires,
      })
      .from(user)
      .where(textIn(user.id, userIds));
    for (const row of rows) {
      previews.set(`user:${row.id}`, {
        kind: "user",
        user: {
          id: row.id,
          name: row.name,
          username: row.username,
          displayUsername: row.displayUsername,
          image: row.image,
        },
        banned: row.banned,
        banExpires: row.banExpires,
      });
    }
  }
  return previews;
}

interface CaseEditHistory {
  editHistory: { content: string; createdAt: Date }[];
  editHistoryTruncated: boolean;
}

const EMPTY_CASE_HISTORY: CaseEditHistory = { editHistory: [], editHistoryTruncated: false };

async function caseEditHistory(db: Pick<PgDatabase, "select">, postId: string) {
  const rows = await db
    .select({ content: postEdit.content, createdAt: postEdit.createdAt })
    .from(postEdit)
    .where(eq(postEdit.postId, postId))
    .orderBy(desc(postEdit.createdAt), desc(postEdit.id))
    .limit(EDIT_HISTORY_CASE_LIMIT + 1);
  const truncated = rows.length > EDIT_HISTORY_CASE_LIMIT;
  return {
    editHistory: truncated ? rows.slice(0, -1) : rows,
    editHistoryTruncated: truncated,
  };
}

const quotedPost = alias(post, "quoted_post");
const quotedAuthor = alias(user, "quoted_author");

interface QuotedEvidence {
  id: string;
  content: string;
  removed: boolean;
  deleted: boolean;
  removedReason: string | null;
  attachments: PostAttachment[];
  author: PreviewPerson;
}

function quotedEvidence() {
  return sql<QuotedEvidence | null>`(
    select jsonb_build_object(
      'id', ${quotedPost.id},
      'content', ${quotedPost.content},
      'removed', ${quotedPost.removedAt} is not null,
      'deleted', ${quotedPost.deletedAt} is not null,
      'removedReason', ${quotedPost.removedReason},
      'attachments', ${postAttachmentsSelection(true, {
        id: quotedPost.id,
        removedAt: quotedPost.removedAt,
        deletedAt: quotedPost.deletedAt,
      })},
      'author', jsonb_build_object(
        'id', ${quotedAuthor.id},
        'name', ${quotedAuthor.name},
        'username', ${quotedAuthor.username},
        'displayUsername', ${quotedAuthor.displayUsername},
        'image', ${quotedAuthor.image}
      )
    )
    from ${post} as quoted_post
    inner join ${user} as quoted_author on ${quotedAuthor.id} = ${quotedPost.authorId}
    where ${quotedPost.id} = ${outerPost("quoted_post_id")}
    limit 1
  )`;
}

async function caseSubjectId(
  db: Pick<PgDatabase, "select">,
  targetType: "post" | "user" | "message",
  targetId: string,
) {
  if (targetType === "user") return targetId;
  if (targetType === "message") return messageCaseSender(db, targetId);
  const [row] = await db
    .select({ authorId: post.authorId })
    .from(post)
    .where(eq(post.id, targetId))
    .limit(1);
  return row?.authorId ?? null;
}

type CaseTargetRef = { targetType: "post" | "user" | "message"; targetId: string };

async function requireCaseAccess(
  db: Pick<PgDatabase, "select">,
  target: CaseTargetRef,
  viewerId: string,
) {
  await requireRole(db, viewerId, "moderator");
  if ((await caseSubjectId(db, target.targetType, target.targetId)) === viewerId) {
    throw new AppError("FORBIDDEN", { message: "You can't resolve a case about yourself." });
  }
}

const reportsAbout = (target: CaseTargetRef) =>
  and(eq(report.targetType, target.targetType), eq(report.targetId, target.targetId));

/** One page of a case's reports, newest first. `snapshotJson` is null unless asked for. */
function caseReportsPage(
  db: Pick<PgDatabase, "select">,
  target: CaseTargetRef,
  page: { cursor?: string; limit: number; withSnapshots: boolean },
) {
  const selection = {
    reporterId: report.reporterId,
    reason: report.reason,
    // A message's copy ends with the reported message (`buildMessageReportSnapshot`).
    // A post reported again after an edit: both texts, numbered in the order they were reported.
    snapshotContent: sql<string | null>`case
      when ${report.targetType} = 'message' then ${report.snapshotJson} #>> '{messages,-1,body}'
      when ${report.snapshotJson} ->> 'firstText' is not null
        then '[1] ' || (${report.snapshotJson} ->> 'firstText')
          || E'\\n\\n[2] ' || ${report.snapshotText}
      else ${report.snapshotText} end`,
    // What stands for a message sent without words; null for every other target.
    snapshotMediaKind: sql<
      string | null
    >`${report.snapshotJson} #>> '{messages,-1,attachments,0,kind}'`,
    snapshotJson: page.withSnapshots
      ? sql<StoredMessageReportSnapshot>`${report.snapshotJson}`
      : sql<StoredMessageReportSnapshot>`null`,
    createdAt: report.createdAt,
    resolvedAt: report.resolvedAt,
    resolvedBy: report.resolvedBy,
    resolvedOutcome: report.resolvedOutcome,
    resolutionNote: report.resolutionNote,
  };
  return keysetPage({
    codec: caseReportCursor,
    cursor: page.cursor,
    limit: page.limit,
    selection,
    createdAt: report.createdAt,
    createdAtField: "createdAt",
    id: report.reporterId,
    idField: "reporterId",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(report)
        .where(and(reportsAbout(target), cursorFilter))
        .orderBy(desc(report.createdAt), desc(report.reporterId))
        .limit(page.limit + 1),
  });
}

/** The reports behind a case's first page (`reportsNextCursor`), under the same access rule. */
export async function listModerationCaseReports(
  db: Pick<PgDatabase, "select">,
  args: CaseTargetRef & { viewerId: string; cursor?: string; limit: number },
) {
  await requireCaseAccess(db, args, args.viewerId);
  return caseReportsPage(db, args, {
    cursor: args.cursor,
    limit: args.limit,
    withSnapshots: false,
  });
}

/**
 * One moderation case with its newest reports, the counts of all of them, its
 * open appeals and the target projection.
 */
export async function getModerationCase(
  db: Pick<PgDatabase, "select">,
  args: CaseTargetRef,
  viewerId: string,
) {
  await requireCaseAccess(db, args, viewerId);
  const { items: reports, nextCursor: reportsNextCursor } = await caseReportsPage(db, args, {
    limit: MODERATION_CASE_REPORTS_PAGE_SIZE,
    withSnapshots: args.targetType === "message",
  });
  const [{ reportCount, openReportCount }] = await db
    .select({
      reportCount: count(),
      openReportCount: sql<number>`count(*) filter (where ${report.resolvedAt} is null)`,
    })
    .from(report)
    .where(reportsAbout(args));

  const openAppeals = await db
    .select({
      id: appeal.id,
      reason: appeal.reason,
      createdAt: appeal.createdAt,
      status: appeal.status,
    })
    .from(appeal)
    .innerJoin(moderationAction, eq(moderationAction.id, appeal.actionId))
    .where(
      and(
        eq(appeal.status, "open"),
        eq(moderationAction.targetType, args.targetType),
        args.targetType === "message" ? sql`false` : eq(moderationAction.targetId, args.targetId),
      ),
    )
    .orderBy(desc(appeal.createdAt), desc(appeal.id));

  const target = await (async () => {
    if (args.targetType === "message") {
      if (reportCount === 0) {
        throw new AppError("NOT_FOUND", { message: "This message doesn't exist." });
      }
      const [row] = await db
        .select({
          id: message.id,
          conversationId: message.conversationId,
          body: message.body,
          createdAt: message.createdAt,
          deletedAt: message.deletedAt,
          sender: userCardColumns(),
          senderBanned: effectivelyBanned,
          senderBanExpires: user.banExpires,
        })
        .from(message)
        .innerJoin(user, eq(user.id, message.senderId))
        .where(eq(message.id, args.targetId))
        .limit(1);
      const evidence: {
        reporterId: string;
        snapshot: NonNullable<StoredMessageReportSnapshot>;
      }[] = [];
      for (const row of reports) {
        const snapshot = parseStoredMessageReportSnapshot(row.snapshotJson);
        if (snapshot) {
          evidence.push({ reporterId: row.reporterId, snapshot });
        }
      }
      return {
        kind: "message" as const,
        message: row ?? null,
        sender: row?.sender ?? null,
        senderBanned: row?.senderBanned ?? false,
        senderBanExpires: row?.senderBanExpires ?? null,
        evidence: await refreshMessageReportVideos(db, evidence),
      };
    } else if (args.targetType === "post") {
      const [targetPost] = await db
        .select({
          id: post.id,
          content: post.content,
          createdAt: post.createdAt,
          parentId: post.parentId,
          quotedPostId: post.quotedPostId,
          quoted: quotedEvidence(),
          removedAt: post.removedAt,
          removedBy: post.removedBy,
          removedReason: post.removedReason,
          editedAt: post.editedAt,
          attachments: postAttachmentsSelection(true),
          author: userCardColumns(),
        })
        .from(post)
        .innerJoin(user, eq(user.id, post.authorId))
        .where(eq(post.id, args.targetId))
        .limit(1);
      if (!targetPost) {
        // No row, or an account tombstone (no author): the reports outlive the
        // target and must stay readable and closable (docs/product.md,
        // "Moderation records").
        if (reportCount === 0) {
          throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
        }
        return { kind: "unavailable" as const };
      }
      const history = await caseEditHistory(db, args.targetId);
      const quoted = targetPost.quoted;
      const quotedHistory = quoted ? await caseEditHistory(db, quoted.id) : EMPTY_CASE_HISTORY;
      return {
        kind: "post" as const,
        ...targetPost,
        quoted: quoted ? { ...quoted, ...quotedHistory } : null,
        ...history,
      };
    } else {
      const [targetUser] = await db
        .select({
          ...publicUserColumns,
          role: user.role,
          banned: effectivelyBanned,
          banExpires: user.banExpires,
          banReason: user.banReason,
        })
        .from(user)
        .where(eq(user.id, args.targetId))
        .limit(1);
      if (!targetUser) {
        if (reportCount === 0) {
          throw new AppError("NOT_FOUND", { message: "This account doesn't exist." });
        }
        return { kind: "unavailable" as const };
      }
      return { kind: "user" as const, ...targetUser };
    }
  })();

  return {
    targetType: args.targetType,
    targetId: args.targetId,
    reports: reports.map(({ snapshotJson, ...row }) => {
      void snapshotJson;
      return row;
    }),
    reportCount,
    openReportCount,
    reportsNextCursor,
    appeals: openAppeals,
    target,
  };
}

/**
 * Resolve a case without acting on the target: stamp its open reports and log it.
 * The reporters' emails commit with it and the minute Cron sends them, so the
 * moderator does not wait for one delivery per reporter.
 */
export async function resolveModerationCase(
  context: Pick<ModerationContext, "db">,
  args: {
    targetType: "post" | "user" | "message";
    targetId: string;
    outcome: "actioned" | "dismissed";
    note?: string;
    actorId: string;
    emailLocale: EmailLocale;
  },
) {
  const db = context.db;
  await requireRole(db, args.actorId, "moderator");
  const subject = await caseSubjectId(db, args.targetType, args.targetId);
  if (subject === args.actorId) {
    throw new AppError("FORBIDDEN", { message: "You can't resolve a case about yourself." });
  }
  // A post's author can be gone; its reports must still be closable.
  if (!subject && args.targetType === "message") {
    throw new AppError("NOT_FOUND", { message: "This message doesn't exist." });
  }

  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await lockUserState(tx, subject ? [args.actorId, subject] : [args.actorId]);
      if (!roleAtLeast(locked.byId.get(args.actorId)?.role ?? "user", "moderator")) {
        throw new AppError("FORBIDDEN");
      }
      const lockedReports = await tx.execute<{ reporter_id: string }>(sql`
        select reporter_id from report
        where target_type = ${args.targetType} and target_id = ${args.targetId}
          and resolved_at is null
        for update`);
      if (lockedReports.rows.length === 0) {
        throw new AppError("BAD_REQUEST", {
          message: "This case has no open reports to resolve.",
        });
      }
      const actionId = crypto.randomUUID();
      const actionTargetType = args.targetType === "message" ? "user" : args.targetType;
      const actionTargetId = args.targetType === "message" && subject ? subject : args.targetId;
      type CaseResolutionDetails = {
        outcome: string;
        reporterCount: number;
        messageTargetId?: string;
      };
      const details: CaseResolutionDetails = {
        outcome: args.outcome,
        reporterCount: lockedReports.rows.length,
      };
      if (args.targetType === "message") details.messageTargetId = args.targetId;
      await tx.insert(moderationAction).values({
        id: actionId,
        action: "case_resolved",
        actorId: args.actorId,
        targetType: actionTargetType,
        targetId: actionTargetId,
        note: args.note ?? null,
        details,
        createdAt: sql`date_trunc('milliseconds', clock_timestamp())`,
      });
      await moderationEmailInsert(tx, {
        sourceId: actionId,
        recipientIds: lockedReports.rows.map((row) => row.reporter_id),
        fallbackLocale: args.emailLocale,
        content: {
          kind: "case_resolved",
          outcome: args.outcome,
          note: args.note ?? null,
        },
      });
      const stamped = await tx
        .update(report)
        .set({
          resolvedAt: sql`date_trunc('milliseconds', clock_timestamp())`,
          resolvedBy: args.actorId,
          resolvedOutcome: args.outcome,
          resolutionNote: args.note ?? null,
        })
        .where(
          and(
            eq(report.targetType, args.targetType),
            eq(report.targetId, args.targetId),
            sql`${report.resolvedAt} is null`,
            sql`${report.reporterId} = any(${sql.param(
              lockedReports.rows.map((row) => row.reporter_id),
            )})`,
          ),
        )
        .returning({ reporterId: report.reporterId });
      if (stamped.length !== lockedReports.rows.length) {
        throw new AppError("BAD_REQUEST", {
          message: "This case has no open reports to resolve.",
        });
      }
      return {
        targetType: args.targetType,
        targetId: args.targetId,
        resolved: stamped.length,
      };
    }),
  );
}
