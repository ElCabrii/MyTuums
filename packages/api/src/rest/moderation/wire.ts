import type {
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  searchModerationUsers,
} from "../../moderation.js";
import type { previewAppeal } from "../../moderation-appeals.js";
import type {
  getModerationCase,
  listModerationCaseReports,
  listModerationQueue,
} from "../../moderation-queue.js";
import { wireAttachment } from "../posts/wire.js";
import { wireUserCard } from "../user-card.js";

/**
 * Every response field named, never spread: the REST wire is exactly what the
 * schemas in ./contract.ts describe, with Dates as ISO text.
 */

const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => date?.toISOString() ?? null;

type Roster = Awaited<ReturnType<typeof listModerationTeam | typeof searchModerationUsers>>;

export function wireRoster(result: Roster) {
  return { items: result.items.map((item) => ({ ...wireUserCard(item), role: item.role })) };
}

export function wireBlocked(result: Awaited<ReturnType<typeof listBlockedUsers>>) {
  return {
    items: result.items.map((item) => ({
      ...wireUserCard(item),
      bio: item.bio,
      bannerImage: item.bannerImage,
      createdAt: iso(item.createdAt),
      isPrivate: item.isPrivate,
      blockedAt: iso(item.blockedAt),
    })),
  };
}

export function wireAuditLog(page: Awaited<ReturnType<typeof listAuditLog>>) {
  return {
    items: page.items.map((item) => ({
      id: item.id,
      action: item.action,
      actorId: item.actorId,
      targetType: item.targetType,
      targetPostId: item.targetPostId,
      targetUserId: item.targetUserId,
      reason: item.reason,
      note: item.note,
      details: {
        oldRole: item.details.oldRole,
        newRole: item.details.newRole,
        durationSeconds: item.details.durationSeconds,
        outcome: item.details.outcome,
        reporterCount: item.details.reporterCount,
      },
      createdAt: iso(item.createdAt),
      actor: item.actor?.id ? wireUserCard(item.actor) : null,
      targetUser: item.targetUser?.id ? wireUserCard(item.targetUser) : null,
    })),
    nextCursor: page.nextCursor,
  };
}

type Queue = Awaited<ReturnType<typeof listModerationQueue>>;
type Preview = NonNullable<Queue["items"][number]["preview"]>;

function wirePreview(preview: Preview | null) {
  if (!preview) return null;
  switch (preview.kind) {
    case "post":
      return {
        kind: preview.kind,
        excerpt: preview.excerpt,
        truncated: preview.truncated,
        isReply: preview.isReply,
        removed: preview.removed,
        author: wireUserCard(preview.author),
        attachments: preview.attachments.map(wireAttachment),
      };
    case "user":
      return {
        kind: preview.kind,
        user: wireUserCard(preview.user),
        banned: preview.banned,
        banExpires: isoOrNull(preview.banExpires),
      };
    case "message":
      return {
        kind: preview.kind,
        excerpt: preview.excerpt,
        truncated: preview.truncated,
        deleted: preview.deleted,
        sender: wireUserCard(preview.sender),
      };
  }
}

export function wireQueue(page: Queue) {
  return {
    items: page.items.map((item) => ({
      targetType: item.targetType,
      targetId: item.targetId,
      newestAt: iso(item.newestAt),
      reportCount: item.reportCount,
      reasons: item.reasons,
      appeals: item.appeals.map((appeal) => ({
        id: appeal.id,
        reason: appeal.reason,
        createdAt: iso(appeal.createdAt),
      })),
      preview: wirePreview(item.preview),
    })),
    nextCursor: page.nextCursor,
  };
}

type Case = Awaited<ReturnType<typeof getModerationCase>>;
type CaseTarget = Case["target"];
type CasePost = Extract<CaseTarget, { kind: "post" }>;

function wireEditHistory(item: { editHistory: { content: string; createdAt: Date }[] }) {
  return item.editHistory.map((edit) => ({
    content: edit.content,
    createdAt: iso(edit.createdAt),
  }));
}

function wireQuoted(quoted: NonNullable<CasePost["quoted"]>) {
  return {
    id: quoted.id,
    content: quoted.content,
    removed: quoted.removed,
    deleted: quoted.deleted,
    removedReason: quoted.removedReason,
    attachments: quoted.attachments.map(wireAttachment),
    author: wireUserCard(quoted.author),
    editHistory: wireEditHistory(quoted),
    editHistoryTruncated: quoted.editHistoryTruncated,
  };
}

function wireCaseTarget(target: CaseTarget) {
  switch (target.kind) {
    case "message":
      return {
        kind: target.kind,
        message: target.message && {
          id: target.message.id,
          conversationId: target.message.conversationId,
          body: target.message.body,
          createdAt: iso(target.message.createdAt),
          deletedAt: isoOrNull(target.message.deletedAt),
          sender: wireUserCard(target.message.sender),
          senderBanned: target.message.senderBanned,
          senderBanExpires: isoOrNull(target.message.senderBanExpires),
        },
        sender: target.sender && wireUserCard(target.sender),
        senderBanned: target.senderBanned,
        senderBanExpires: isoOrNull(target.senderBanExpires),
        evidence: target.evidence,
      };
    case "post":
      return {
        kind: target.kind,
        id: target.id,
        content: target.content,
        createdAt: iso(target.createdAt),
        parentId: target.parentId,
        quotedPostId: target.quotedPostId,
        quoted: target.quoted && wireQuoted(target.quoted),
        removedAt: isoOrNull(target.removedAt),
        removedBy: target.removedBy,
        removedReason: target.removedReason,
        editedAt: isoOrNull(target.editedAt),
        attachments: target.attachments.map(wireAttachment),
        author: wireUserCard(target.author),
        editHistory: wireEditHistory(target),
        editHistoryTruncated: target.editHistoryTruncated,
      };
    case "user":
      return {
        kind: target.kind,
        ...wireUserCard(target),
        bio: target.bio,
        bannerImage: target.bannerImage,
        createdAt: iso(target.createdAt),
        isPrivate: target.isPrivate,
        role: target.role,
        banned: target.banned,
        banExpires: isoOrNull(target.banExpires),
        banReason: target.banReason,
      };
    case "unavailable":
      return { kind: target.kind };
  }
}

function wireCaseReport(report: Case["reports"][number]) {
  return {
    reporterId: report.reporterId,
    reason: report.reason,
    snapshotContent: report.snapshotContent,
    snapshotMediaKind: report.snapshotMediaKind,
    createdAt: iso(report.createdAt),
    resolvedAt: isoOrNull(report.resolvedAt),
    resolvedBy: report.resolvedBy,
    resolvedOutcome: report.resolvedOutcome,
    resolutionNote: report.resolutionNote,
  };
}

export function wireCaseReports(page: Awaited<ReturnType<typeof listModerationCaseReports>>) {
  return { items: page.items.map(wireCaseReport), nextCursor: page.nextCursor };
}

export function wireCase(result: Case) {
  return {
    targetType: result.targetType,
    targetId: result.targetId,
    reports: result.reports.map(wireCaseReport),
    reportCount: result.reportCount,
    openReportCount: result.openReportCount,
    reportsNextCursor: result.reportsNextCursor,
    appeals: result.appeals.map((appeal) => ({
      id: appeal.id,
      reason: appeal.reason,
      createdAt: iso(appeal.createdAt),
      status: appeal.status,
    })),
    target: wireCaseTarget(result.target),
  };
}

export function wireAppealPreview(result: Awaited<ReturnType<typeof previewAppeal>>) {
  return {
    post: result.post && {
      id: result.post.id,
      content: result.post.content,
      createdAt: iso(result.post.createdAt),
      removedReason: result.post.removedReason,
      attachments: result.post.attachments.map(wireAttachment),
    },
  };
}
