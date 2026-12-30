import { MessageAttachments } from "@/components/message-attachments";
import { Link } from "@tanstack/react-router";
import { useAtom, useAtomValue } from "jotai";
import {
  AlertCircle,
  Ban,
  CheckCheck,
  CircleCheck,
  ExternalLink,
  Flag,
  Gavel,
  History,
  Hourglass,
  Loader2,
  MailQuestion,
  MessageSquareReply,
  Pencil,
  Trash2,
  Undo2,
} from "lucide-react";
import { EDIT_HISTORY_CASE_LIMIT, MODERATION_NOTE_MAX_LENGTH } from "@my-tuums/api/constants";
import {
  appealReviewFamily,
  banUserAtom,
  caseAtom,
  caseBanReasonAtom,
  caseDismissNoteAtom,
  caseRemoveReasonAtom,
  caseReportsAtom,
  caseReviewNoteFamily,
  caseSuspendDurationAtom,
  caseSuspendReasonAtom,
  removePostAtom,
  resetCaseFormEffect,
  resolveAtom,
  restorePostAtom,
  suspendUserAtom,
  unbanUserAtom,
  type CaseRef,
} from "@/atoms/moderation";
import { isStaffAtom } from "@/atoms/session";
import { LinkedText } from "@/components/linked-text";
import { PostAttachmentGrid } from "@/components/post-attachment-grid";
import { PostTimestamps } from "@/components/post-timestamps";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "cn";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { DialogContent } from "@/components/dialog-content";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { reasonBadgeVariant, reasonLabel, roleLabel } from "@/components/moderation/labels";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { UserAvatar } from "@/components/user-avatar";
import { RelativeTime } from "@/components/relative-time";
import { formatDateTime, formatJoinDate } from "@/lib/format";
import type { ModerationCaseDetail } from "@/lib/api-types";
import { lostToError } from "@/lib/load-error";
import { messagePreview } from "@/lib/message-preview";
import { handleOf } from "@/lib/user";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** The suspension lengths the case dialog offers, seconds → label. */
const SUSPENSION_PRESETS: { seconds: number; label: string }[] = [
  { seconds: 60 * 60, label: m.moderation_duration_1h() },
  { seconds: 24 * 60 * 60, label: m.moderation_duration_24h() },
  { seconds: 7 * 24 * 60 * 60, label: m.moderation_duration_7d() },
  { seconds: 30 * 24 * 60 * 60, label: m.moderation_duration_30d() },
  { seconds: 365 * 24 * 60 * 60, label: m.moderation_duration_1y() },
];

/**
 * The same presets as a value → label map, for `SelectValue`: Base UI renders
 * the raw value ("86400") unless the root is told what each one is called.
 */
const SUSPENSION_LABELS: Record<string, string> = Object.fromEntries(
  SUSPENSION_PRESETS.map((preset) => [String(preset.seconds), preset.label]),
);

/**
 * One moderation case: its newest reports with the rest a page at a time, the
 * open appeals, and every action the viewer's rank allows. Mounted by the queue view
 * while a case is open (`caseDialogAtom`); the dialog's form fields reset per
 * open via `resetCaseFormEffect`, so a reopened case never shows stale drafts.
 *
 * Only the body scrolls, under a fixed header: a report history can be long,
 * and "which case am I acting on" is the one thing a moderator must
 * never lose while scrolling towards a destructive button.
 */
export function CaseDialog({ target, onClose }: { target: CaseRef; onClose: () => void }) {
  useAtomValue(resetCaseFormEffect);
  const caseQuery = useAtomValue(caseAtom(target));

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="flex max-h-[85dvh] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="border-border border-b px-6 pt-6 pr-14 pb-4">
          <DialogTitle className="flex items-center gap-2">
            <Gavel className="size-4" />
            {m.moderation_case_title()}
          </DialogTitle>
          <DialogDescription>
            {target.targetType === "post"
              ? m.moderation_case_target_post()
              : target.targetType === "message"
                ? m.moderation_case_target_message()
                : m.moderation_case_target_user()}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 overflow-y-auto px-6 py-5">
          {caseQuery.isPending ? (
            <CaseSkeleton />
          ) : (
            <>
              {caseQuery.isError && (
                <LoadErrorAlert
                  className="mb-4"
                  message={localizeApiError(caseQuery.error, m.moderation_case_error())}
                  query={caseQuery}
                />
              )}
              {caseQuery.data && !(caseQuery.isError && lostToError(caseQuery)) && (
                <CaseBody target={target} detail={caseQuery.data} />
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The shape of a loaded case, held while the query resolves. */
function CaseSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-28 w-full rounded-2xl motion-reduce:animate-none" />
      <Skeleton className="h-24 w-full rounded-2xl motion-reduce:animate-none" />
      <Skeleton className="h-40 w-full rounded-2xl motion-reduce:animate-none" />
    </div>
  );
}

/**
 * The data-backed half of the case dialog — mounted only once the case query
 * resolved, so its hooks are unconditional while the dialog stays closed.
 * Reads the case dialog's form atoms; the case identity lives in the parent.
 *
 * Reading order is the order a decision is made in: what was done, who
 * reported it and why, what the author says about it, and only then the
 * buttons that change something.
 */
function CaseBody({ target, detail }: { target: CaseRef; detail: ModerationCaseDetail }) {
  const targetPost = detail.target.kind === "post" ? detail.target : null;
  const targetUser = detail.target.kind === "user" ? detail.target : null;
  const targetMessage = detail.target.kind === "message" ? detail.target : null;

  return (
    <div className="space-y-4">
      {/* The target, with the moderator projection: raw content even when removed. */}
      {targetPost && <TargetPostCard target={targetPost} />}
      {targetUser && <TargetUserCard target={targetUser} />}
      {targetMessage && <TargetMessageCard target={targetMessage} />}
      {detail.target.kind === "unavailable" && (
        <Alert>
          <AlertCircle />
          <AlertDescription>{m.moderation_case_target_gone()}</AlertDescription>
        </Alert>
      )}

      <ReportsSection target={target} detail={detail} />

      {/* One section per open appeal. Two control families can be appealed
          against the same target at once (a ban and a role change), and each
          is reviewed on its own — rendering only one left the other
          unreachable from the case it belongs to. */}
      {detail.appeals.map((appeal) => (
        <AppealSection key={appeal.id} appeal={appeal} />
      ))}

      <ActionsSection detail={detail} />
    </div>
  );
}

/** Wraps rather than truncates: a moderator has to see exactly whose case this is. */
function TargetName({ name, handle }: { name?: string | null; handle: string | null }) {
  return (
    <span className="min-w-0 wrap-anywhere">
      <span dir="auto">{name || m.user_unknown()}</span>
      {handle && <span className="text-muted-foreground text-xs font-normal"> @{handle}</span>}
    </span>
  );
}

/** A phone has no room for the card's link beside the name: it goes below. */
const STACKED_ON_PHONES = "max-sm:flex max-sm:flex-col";

/**
 * The message being moderated (issue #408): the live row when it survives
 * (raw content — the moderator projection), plus the exchange the reporter's
 * evidence captured, both parties' handles included. There is deliberately no
 * moderator browse surface for conversations: what renders here came from a
 * user-submitted report, and nowhere else.
 */
function TargetMessageCard({
  target,
}: {
  target: Extract<ModerationCaseDetail["target"], { kind: "message" }>;
}) {
  const senderHandle = handleOf(target.sender);
  const locale = getLocale();
  const evidence = target.evidence[0]?.snapshot ?? null;

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          {target.sender ? (
            <UserAvatar
              user={target.sender}
              alt={target.sender.name || senderHandle || m.user_unknown()}
              className="size-8"
              fallbackClassName="text-xs"
            />
          ) : (
            <span className="bg-muted text-muted-foreground flex size-8 items-center justify-center rounded-full">
              <MailQuestion className="size-4" />
            </span>
          )}
          <TargetName name={target.sender?.name} handle={senderHandle} />
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-1.5">
          {target.message && (
            <span className="text-xs" title={formatDateTime(target.message.createdAt, locale)}>
              <RelativeTime date={target.message.createdAt} />
            </span>
          )}
          {target.message?.deletedAt && (
            <Badge variant="outline">{m.moderation_case_deleted_badge()}</Badge>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {target.message ? (
          <p
            dir="auto"
            className="text-foreground/90 text-sm leading-relaxed break-words whitespace-pre-line"
          >
            {target.message.body}
          </p>
        ) : (
          <p className="text-muted-foreground text-sm italic">{m.moderation_case_message_gone()}</p>
        )}
        {evidence && (
          <div className="border-border/60 bg-muted/30 space-y-1.5 rounded-lg border p-3">
            <p className="text-muted-foreground text-xs font-medium">
              {m.moderation_case_context_title()}
            </p>
            {evidence.messages.map((row) => (
              <div
                key={row.id}
                className={`text-sm leading-relaxed break-words ${
                  row.id === evidence.reportedMessageId
                    ? "text-foreground font-medium"
                    : "text-muted-foreground"
                }`}
              >
                <span className="text-xs font-normal">
                  {row.senderHandle ? `@${row.senderHandle}` : m.user_unknown()}
                  {": "}
                </span>
                <span dir="auto">{row.body}</span>
                {"attachments" in row && (
                  <MessageAttachments attachments={row.attachments} mine={false} />
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** The post being moderated: author, raw content, and the removal it already carries. */
function TargetPostCard({
  target,
}: {
  target: Extract<ModerationCaseDetail["target"], { kind: "post" }>;
}) {
  const authorHandle = handleOf(target.author);

  return (
    <Card size="sm">
      <CardHeader className={STACKED_ON_PHONES}>
        <CardTitle className="flex min-w-0 items-center gap-2">
          <UserAvatar
            user={target.author}
            alt={target.author.name || authorHandle || m.user_unknown()}
            className="size-8"
            fallbackClassName="text-xs"
          />
          <TargetName name={target.author.name} handle={authorHandle} />
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-1.5">
          {/* The shared timestamp + "Edited" marker, so the case view says a
              post was edited exactly like every public surface does. */}
          <PostTimestamps createdAt={target.createdAt} editedAt={target.editedAt} />
          {target.parentId && (
            <Badge variant="outline">
              <MessageSquareReply />
              {m.moderation_case_reply_badge()}
            </Badge>
          )}
        </CardDescription>
        <CardAction>
          {/* A new tab, not a navigation: reading the post in context must not
              cost the moderator the case they are half-way through. */}
          <Link
            to="/post/$postId"
            params={{ postId: target.id }}
            target="_blank"
            rel="noreferrer"
            className={cn(buttonVariants({ variant: "ghost", size: "xs" }))}
          >
            <ExternalLink />
            {m.moderation_case_open_post()}
          </Link>
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-3">
        {/* An image-only post carries `content: ""` (issue #202); omitting the
            paragraph keeps the card free of a blank block above the grid. */}
        {target.content && (
          <p dir="auto" className="text-sm break-words whitespace-pre-line">
            <LinkedText text={target.content} />
          </p>
        )}
        <PostAttachmentGrid attachments={target.attachments} />
        {/* Every superseded version of the text (issue #264). Editing stays
            open while a case is pending, so the current content above may
            have been rewritten after the reports below were filed — this is
            the moderator's only record of what those reports were raised
            against. Newest first, matching the reports section. */}
        {target.editHistory.length > 0 && (
          <EditHistorySection
            history={target.editHistory}
            truncated={target.editHistoryTruncated}
          />
        )}
        {/* The quoted post (issue #261), with the moderator's raw-content
            projection — the evidence rule the target's own content follows
            above. A removed or deleted quoted original renders its stub
            markers rather than disappearing: the moderator needs to see what
            the quote amplified, including its tombstones. The quoted
            original's own edit history rides along (its author can rewrite it
            after being quoted, and the report snapshots below captured the
            quoter's text, not the original's — the history is the only record
            of the wording that was amplified). */}
        {target.quoted && (
          <div className="border-border space-y-2 rounded-lg border p-3">
            <p className="text-muted-foreground text-xs font-medium">
              {m.moderation_case_quoted_label()}
            </p>
            <div className="flex min-w-0 items-center gap-2">
              <UserAvatar
                user={target.quoted.author}
                alt={target.quoted.author.name || m.user_unknown()}
                className="size-6"
                fallbackClassName="text-[10px]"
              />
              <span dir="auto" className="truncate text-sm font-medium">
                {target.quoted.author.name || m.user_unknown()}
              </span>
              {handleOf(target.quoted.author) && (
                <span className="text-muted-foreground truncate text-xs">
                  @{handleOf(target.quoted.author)}
                </span>
              )}
            </div>
            {target.quoted.content && (
              <p dir="auto" className="text-sm break-words whitespace-pre-line">
                <LinkedText text={target.quoted.content} />
              </p>
            )}
            <PostAttachmentGrid attachments={target.quoted.attachments} />
            {target.quoted.removed && (
              <p className="text-muted-foreground text-xs">
                {m.moderation_post_removed_stub()}
                {target.quoted.removedReason
                  ? ` — ${m.moderation_post_removed_reason({ reason: target.quoted.removedReason })}`
                  : ""}
              </p>
            )}
            {target.quoted.deleted && (
              <p className="text-muted-foreground text-xs">{m.post_deleted_stub()}</p>
            )}
            {target.quoted.editHistory.length > 0 && (
              <EditHistorySection
                history={target.quoted.editHistory}
                truncated={target.quoted.editHistoryTruncated}
              />
            )}
          </div>
        )}
        {target.removedAt && (
          <Alert variant="destructive">
            <Trash2 />
            <AlertTitle>{m.moderation_case_removed_badge()}</AlertTitle>
            {target.removedReason && (
              <AlertDescription>
                {m.moderation_post_removed_reason({ reason: target.removedReason })}
              </AlertDescription>
            )}
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The superseded versions of a post's text, newest first (issue #264).
 * Rendered inside the card whose text it explains — the target post's own, or
 * the quoted original's inside the quote box — rather than as its own: the
 * versions are part of what is being judged, not metadata about it.
 *
 * Each row says what the text said and when it stopped saying it — the edit
 * that replaced it — because that pairing is what tells a moderator whether a
 * rewrite landed before or after the reports were filed.
 */
function EditHistorySection({
  history,
  truncated,
}: {
  history: ReadonlyArray<{ content: string; createdAt: Date }>;
  truncated: boolean;
}) {
  const locale = getLocale();

  return (
    <div className="space-y-2">
      <Separator />
      <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
        <History className="size-3.5" />
        {m.moderation_case_edit_history_title()}
      </p>
      {/* `role="listitem"` on each row: `ItemGroup` renders `role="list"`, the
          same aria-required-children rule the reports section follows. */}
      <ItemGroup className="gap-1.5">
        {history.map((version) => (
          <Item
            key={String(version.createdAt.getTime()) + version.content}
            role="listitem"
            variant="muted"
            size="xs"
          >
            <ItemContent className="space-y-0.5">
              <p dir="auto" className="text-sm break-words whitespace-pre-line">
                <LinkedText text={version.content} />
              </p>
              <ItemTitle>
                <span
                  className="text-muted-foreground text-xs font-normal"
                  title={formatDateTime(version.createdAt, locale)}
                >
                  <RelativeTime
                    date={version.createdAt}
                    sentence={(time) => m.moderation_case_edit_history_replaced({ time })}
                  />
                </span>
              </ItemTitle>
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
      {truncated && (
        <p className="text-muted-foreground text-xs">
          {m.moderation_case_edit_history_truncated({ count: EDIT_HISTORY_CASE_LIMIT })}
        </p>
      )}
    </div>
  );
}

/** The user being moderated: identity, rank, and the sentence they are already under. */
function TargetUserCard({
  target,
}: {
  target: Extract<ModerationCaseDetail["target"], { kind: "user" }>;
}) {
  const userHandle = handleOf(target);
  const locale = getLocale();

  return (
    <Card size="sm">
      <CardHeader className={STACKED_ON_PHONES}>
        <CardTitle className="flex min-w-0 items-center gap-2">
          <UserAvatar
            user={target}
            alt={target.name || userHandle || m.user_unknown()}
            className="size-8"
            fallbackClassName="text-xs"
          />
          <TargetName name={target.name} handle={userHandle} />
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{roleLabel(target.role ?? "user")}</Badge>
          {target.banned &&
            (target.banExpires ? (
              <Badge variant="destructive">
                <Hourglass />
                {m.moderation_case_suspended_until({
                  date: formatDateTime(target.banExpires, locale),
                })}
              </Badge>
            ) : (
              <Badge variant="destructive">
                <Ban />
                {m.moderation_case_banned_badge()}
              </Badge>
            ))}
          <span>
            {m.moderation_case_joined({ date: formatJoinDate(target.createdAt, locale) })}
          </span>
        </CardDescription>
        {userHandle && (
          <CardAction>
            <Link
              to="/@{$username}"
              params={{ username: userHandle }}
              target="_blank"
              rel="noreferrer"
              className={cn(buttonVariants({ variant: "ghost", size: "xs" }))}
            >
              <ExternalLink />
              {m.moderation_case_view_profile()}
            </Link>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {target.bio && (
          <p dir="auto" className="text-muted-foreground text-sm break-words whitespace-pre-line">
            <LinkedText text={target.bio} />
          </p>
        )}
        {target.banned && target.banReason && (
          <Alert variant="destructive">
            <Ban />
            <AlertTitle>
              {m.moderation_case_sanction_reason({ reason: target.banReason })}
            </AlertTitle>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The reports against the target, newest first, with resolved state. A case opens
 * with one page of them, so the count of open ones comes from the server.
 *
 * A post-target report also carries what it was raised against: the
 * post's content snapshot taken at report time. It is quoted on the row
 * whenever it differs from what currently stands — the reporter's own
 * evidence, not a reconstruction from the edit history's timestamps —
 * beside an "edited after this report" badge when the last edit landed
 * after the report was filed. A message report always quotes the reported
 * message: each reporter sent a copy, and the card above shows only the newest.
 * User-target reports carry no snapshot and no edit axis, so neither renders
 * there.
 */
function ReportsSection({ target, detail }: { target: CaseRef; detail: ModerationCaseDetail }) {
  const locale = getLocale();
  const older = useAtomValue(caseReportsAtom(target));
  const targetPost = detail.target.kind === "post" ? detail.target : null;
  const targetEditedAt = targetPost?.editedAt ?? null;
  const currentContent = targetPost?.content ?? null;
  const reports = [...detail.reports, ...(older.data?.pages.flatMap((page) => page.items) ?? [])];
  const hasMore = older.data ? older.hasNextPage : detail.reportsNextCursor !== null;

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Flag className="size-4" />
          {m.moderation_case_reports_title()}
          {detail.openReportCount > 0 && (
            <Badge variant="secondary">{detail.openReportCount.toLocaleString(locale)}</Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {reports.length === 0 ? (
          <p className="text-muted-foreground text-sm">{m.moderation_case_reports_empty()}</p>
        ) : (
          /* `role="listitem"` on each row: `ItemGroup` renders `role="list"`,
             and a list whose children carry no list role is an
             aria-required-children violation, not a cosmetic one. */
          <ItemGroup className="gap-1.5">
            {reports.map((report) => (
              <Item key={report.reporterId} role="listitem" variant="muted" size="xs">
                <ItemContent className="space-y-0.5">
                  <ItemTitle>
                    <Badge variant={reasonBadgeVariant(report.reason)}>
                      {reasonLabel(report.reason)}
                    </Badge>
                    <span
                      className="text-muted-foreground text-xs font-normal"
                      title={formatDateTime(report.createdAt, locale)}
                    >
                      <RelativeTime date={report.createdAt} />
                    </span>
                    {targetEditedAt && targetEditedAt > report.createdAt && (
                      <Badge variant="secondary">
                        <Pencil />
                        {m.moderation_case_edited_after_report()}
                      </Badge>
                    )}
                  </ItemTitle>
                  {/* The snapshot is quoted only when it no longer matches the
                      live text: an unedited post needs no quote — the content
                      card above already says exactly what was reported. */}
                  {report.snapshotContent !== null && report.snapshotContent !== currentContent && (
                    <ReportQuote
                      words={report.snapshotContent}
                      mediaKind={report.snapshotMediaKind}
                      isMessage={detail.targetType === "message"}
                    />
                  )}
                </ItemContent>
                {report.resolvedAt && (
                  <ItemActions>
                    <Badge variant="outline">
                      <CheckCheck />
                      {report.resolvedOutcome === "actioned"
                        ? m.moderation_report_resolved_actioned()
                        : m.moderation_report_resolved_dismissed()}
                    </Badge>
                  </ItemActions>
                )}
              </Item>
            ))}
          </ItemGroup>
        )}
        {/* Stays once all are loaded: unmounted, the final count would never be announced. */}
        {(hasMore || older.data) && (
          <div className="mt-3 flex flex-col items-center gap-2 text-center">
            <p role="status" className="text-muted-foreground text-xs tabular-nums">
              {m.moderation_case_reports_shown({
                shown: reports.length.toLocaleString(locale),
                total: detail.reportCount.toLocaleString(locale),
              })}
            </p>
            {older.isError ? (
              <LoadErrorAlert
                className="w-full"
                message={localizeApiError(older.error, m.moderation_case_reports_more_error())}
                query={older}
              />
            ) : (
              hasMore && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={older.isFetchingNextPage}
                  focusableWhenDisabled
                  // Wraps: the French label is wider than the card on the narrowest phones.
                  // Still focusable, so not `:disabled`: dim it through the ARIA state.
                  className="h-auto min-h-8 max-w-full whitespace-normal aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  onClick={() => void older.fetchNextPage()}
                >
                  {older.isFetchingNextPage && (
                    <Loader2
                      className="animate-spin motion-reduce:animate-none"
                      data-icon="inline-start"
                    />
                  )}
                  {m.moderation_case_reports_load_more()}
                </Button>
              )
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * What one report was raised against. A message sent without words is quoted as
 * the media that reporter's copy holds, or not at all once both were erased.
 */
function ReportQuote({
  words,
  mediaKind,
  isMessage,
}: {
  words: string;
  mediaKind: string | null;
  isMessage: boolean;
}) {
  if (isMessage && !words && !mediaKind) return null;

  return (
    <div>
      <p className="text-muted-foreground text-xs font-medium">
        {m.moderation_case_report_snapshot_title()}
      </p>
      <p dir="auto" className="text-sm break-words whitespace-pre-line">
        {!words && mediaKind ? (
          <span className="text-muted-foreground italic">
            {messagePreview({ body: words, mediaKind })}
          </span>
        ) : (
          <LinkedText text={words} />
        )}
      </p>
    </div>
  );
}

/**
 * The appeal, and — while it is open — the two-way decision on it. Ringed in
 * the primary colour rather than sitting in the same neutral card as the rest:
 * an open appeal is someone waiting on a reply, and it is the one thing on
 * this dialog with a person on the other end of it.
 */
function AppealSection({ appeal }: { appeal: ModerationCaseDetail["appeals"][number] }) {
  // Per-appeal state, not per dialog: a case can carry two open appeals (one
  // per control family), and a shared note draft or shared mutation slot
  // would leak one section's text and status into the other.
  const appealReview = useAtomValue(appealReviewFamily(appeal.id));
  const [reviewNote, setReviewNote] = useAtom(caseReviewNoteFamily(appeal.id));
  const isOpen = appeal.status === "open";
  const locale = getLocale();
  // Unique per appeal: two open sections render two note fields at once.
  const noteFieldId = `case-review-note-${appeal.id}`;

  return (
    <Card size="sm" className={isOpen ? "ring-primary/30" : undefined}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Gavel className="size-4" />
          {m.moderation_case_appeal_title()}
        </CardTitle>
        {!isOpen && (
          <CardAction>
            <Badge variant="secondary">
              {appeal.status === "overturned"
                ? m.moderation_appeal_status_overturned()
                : m.moderation_appeal_status_upheld()}
            </Badge>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p dir="auto" className="text-sm break-words whitespace-pre-line">
          {appeal.reason}
        </p>
        <p
          className="text-muted-foreground text-xs"
          title={formatDateTime(appeal.createdAt, locale)}
        >
          <RelativeTime date={appeal.createdAt} />
        </p>
        {isOpen && (
          <>
            <Separator />
            <Field>
              <FieldLabel htmlFor={noteFieldId}>{m.moderation_case_appeal_note_label()}</FieldLabel>
              <Textarea
                id={noteFieldId}
                value={reviewNote}
                onChange={(event) => setReviewNote(event.target.value)}
                placeholder={m.moderation_case_appeal_note_placeholder()}
                maxLength={MODERATION_NOTE_MAX_LENGTH}
                className="min-h-16"
              />
              <FieldDescription className="text-right tabular-nums">
                <CharacterCount value={reviewNote} />
              </FieldDescription>
              {appealReview.isError && (
                <FieldError>
                  {localizeApiError(appealReview.error, m.moderation_case_appeal_error())}
                </FieldError>
              )}
            </Field>
            {appealReview.isSuccess && (
              <Alert>
                <CircleCheck />
                <AlertTitle>{m.moderation_case_appeal_done()}</AlertTitle>
              </Alert>
            )}
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1"
                disabled={appealReview.isPending}
                onClick={() =>
                  appealReview.mutate({
                    appealId: appeal.id,
                    outcome: "upheld",
                    note: reviewNote.trim() || undefined,
                  })
                }
              >
                <CheckCheck />
                {m.moderation_case_appeal_uphold()}
              </Button>
              <Button
                variant="destructive"
                className="flex-1"
                disabled={appealReview.isPending}
                onClick={() =>
                  appealReview.mutate({
                    appealId: appeal.id,
                    outcome: "overturned",
                    note: reviewNote.trim() || undefined,
                  })
                }
              >
                <Undo2 />
                {m.moderation_case_appeal_overturn()}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Everything that changes something, in one card: the target-specific action
 * first, then the always-available way out of the case (dismiss) behind a
 * separator so the two are never mistaken for each other.
 *
 * The card itself is never withheld: the post/user sentence and its inverse
 * (Restore, Unban/Unsuspend) are report-independent — they change the target,
 * not the reports — so a case with no open reports still has live actions.
 * Only the dismiss is gated on open reports, because it is the one action
 * whose whole job is stamping them (issue #59's no-op resolve).
 */
function ActionsSection({ detail }: { detail: ModerationCaseDetail }) {
  const targetPost = detail.target.kind === "post" ? detail.target : null;
  const targetUser = detail.target.kind === "user" ? detail.target : null;
  const targetMessage = detail.target.kind === "message" ? detail.target : null;
  const hasOpenReports = detail.openReportCount > 0;

  // A gone target has no target actions, so once its reports are closed the
  // card would be an empty shell.
  if (detail.target.kind === "unavailable" && !hasOpenReports) return null;

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{m.moderation_actions_title()}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {targetPost && <PostActions target={targetPost} />}
        {targetUser && <UserActions target={targetUser} />}
        {/* Sanctions for a message case are sender-side by design (issue
            #408): no per-message removal exists, so the actions are the
            sender's own suspend/ban controls. */}
        {targetMessage?.sender && (
          <UserActions
            target={{
              id: targetMessage.sender.id,
              banned: targetMessage.senderBanned,
              banExpires: targetMessage.senderBanExpires,
            }}
          />
        )}
        {hasOpenReports && (
          <>
            <Separator />
            <DismissAction detail={detail} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Remove the post, or — once it carries a tombstone — put it back. */
function PostActions({
  target,
}: {
  target: Extract<ModerationCaseDetail["target"], { kind: "post" }>;
}) {
  const removePost = useAtomValue(removePostAtom);
  const restorePost = useAtomValue(restorePostAtom);
  const [removeReason, setRemoveReason] = useAtom(caseRemoveReasonAtom);

  if (target.removedAt) {
    return (
      <div className="space-y-2">
        {restorePost.isError && (
          <FieldError>
            {localizeApiError(restorePost.error, m.moderation_restore_error())}
          </FieldError>
        )}
        <Button
          variant="outline"
          className="w-full"
          disabled={restorePost.isPending}
          onClick={() => restorePost.mutate({ postId: target.id })}
        >
          <Undo2 />
          {m.moderation_restore_post()}
        </Button>
      </div>
    );
  }

  return (
    <FieldGroup className="gap-4">
      <Field>
        <FieldLabel htmlFor="case-remove-reason">{m.moderation_remove_reason_label()}</FieldLabel>
        <Textarea
          id="case-remove-reason"
          value={removeReason}
          onChange={(event) => setRemoveReason(event.target.value)}
          placeholder={m.moderation_remove_reason_placeholder()}
          maxLength={MODERATION_NOTE_MAX_LENGTH}
          className="min-h-16"
        />
        <FieldDescription className="text-right tabular-nums">
          <CharacterCount value={removeReason} />
        </FieldDescription>
        {removePost.isError && (
          <FieldError>{localizeApiError(removePost.error, m.moderation_remove_error())}</FieldError>
        )}
      </Field>
      <Button
        variant="destructive"
        className="w-full"
        disabled={!removeReason.trim() || removePost.isPending}
        onClick={() => removePost.mutate({ postId: target.id, reason: removeReason.trim() })}
      >
        <Trash2 />
        {m.moderation_remove_submit()}
      </Button>
    </FieldGroup>
  );
}

/**
 * Suspend, ban (staff), or lift whatever the account is already under.
 *
 * The lift is staff-only, matching the unban route's own gate
 * (`packages/api/src/rest/moderation/routes.ts`) — the same reasoning as Ban
 * below: a moderator who saw the button would have it 403 on click.
 */
function UserActions({
  target,
}: {
  // `banned` is nullable on the user row; null reads as not banned below.
  target: { id: string; banned: boolean | null; banExpires: Date | null };
}) {
  const isStaff = useAtomValue(isStaffAtom);
  const suspendUser = useAtomValue(suspendUserAtom);
  const banUser = useAtomValue(banUserAtom);
  const unbanUser = useAtomValue(unbanUserAtom);
  const [suspendReason, setSuspendReason] = useAtom(caseSuspendReasonAtom);
  const [suspendDuration, setSuspendDuration] = useAtom(caseSuspendDurationAtom);
  const [banReason, setBanReason] = useAtom(caseBanReasonAtom);

  if (target.banned) {
    if (!isStaff) return null;
    return (
      <div className="space-y-2">
        {unbanUser.isError && (
          <FieldError>
            {localizeApiError(
              unbanUser.error,
              target.banExpires ? m.moderation_unsuspend_error() : m.moderation_unban_error(),
            )}
          </FieldError>
        )}
        <Button
          variant="outline"
          className="w-full"
          disabled={unbanUser.isPending}
          onClick={() => unbanUser.mutate({ userId: target.id })}
        >
          <Undo2 />
          {target.banExpires ? m.moderation_unsuspend() : m.moderation_unban()}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Both groups label their box "Reason", because both of those reasons
          are quoted verbatim to the user — the legend is what says which
          sentence the moderator is writing. */}
      <FieldSet>
        <FieldLegend variant="label">{m.moderation_actions_suspend_title()}</FieldLegend>
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor="case-suspend-duration">{m.moderation_duration_label()}</FieldLabel>
            <Select
              items={SUSPENSION_LABELS}
              value={String(suspendDuration)}
              onValueChange={(value) => setSuspendDuration(Number(value))}
            >
              <SelectTrigger id="case-suspend-duration" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SUSPENSION_PRESETS.map((preset) => (
                  <SelectItem key={preset.seconds} value={String(preset.seconds)}>
                    {preset.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor="case-suspend-reason">
              {m.moderation_suspend_reason_label()}
            </FieldLabel>
            <Textarea
              id="case-suspend-reason"
              value={suspendReason}
              onChange={(event) => setSuspendReason(event.target.value)}
              placeholder={m.moderation_suspend_reason_placeholder()}
              maxLength={MODERATION_NOTE_MAX_LENGTH}
              className="min-h-16"
            />
            <FieldDescription className="text-right tabular-nums">
              <CharacterCount value={suspendReason} />
            </FieldDescription>
            {suspendUser.isError && (
              <FieldError>
                {localizeApiError(suspendUser.error, m.moderation_suspend_error())}
              </FieldError>
            )}
          </Field>
          <Button
            variant="destructive"
            className="w-full"
            disabled={!suspendReason.trim() || suspendUser.isPending}
            onClick={() =>
              suspendUser.mutate({
                userId: target.id,
                reason: suspendReason.trim(),
                durationSeconds: suspendDuration,
              })
            }
          >
            <Hourglass />
            {m.moderation_suspend()}
          </Button>
        </FieldGroup>
      </FieldSet>

      {isStaff && (
        <>
          <Separator />
          <FieldSet>
            <FieldLegend variant="label">{m.moderation_actions_ban_title()}</FieldLegend>
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor="case-ban-reason">{m.moderation_ban_reason_label()}</FieldLabel>
                <Textarea
                  id="case-ban-reason"
                  value={banReason}
                  onChange={(event) => setBanReason(event.target.value)}
                  placeholder={m.moderation_ban_reason_placeholder()}
                  maxLength={MODERATION_NOTE_MAX_LENGTH}
                  className="min-h-16"
                />
                <FieldDescription className="text-right tabular-nums">
                  <CharacterCount value={banReason} />
                </FieldDescription>
                {banUser.isError && (
                  <FieldError>
                    {localizeApiError(banUser.error, m.moderation_ban_error())}
                  </FieldError>
                )}
              </Field>
              <Button
                variant="destructive"
                className="w-full"
                disabled={!banReason.trim() || banUser.isPending}
                onClick={() => banUser.mutate({ userId: target.id, reason: banReason.trim() })}
              >
                <Ban />
                {m.moderation_ban()}
              </Button>
            </FieldGroup>
          </FieldSet>
        </>
      )}
    </div>
  );
}

/**
 * Closing the case without acting on the target. The success line is not
 * decoration: a dismissal changes nothing visible on the target itself, so
 * without it the only feedback is a button that stops doing anything.
 */
function DismissAction({ detail }: { detail: ModerationCaseDetail }) {
  // A message case resolves by its message id, which survives the live row:
  // the reports' snapshots carry it as their reportedMessageId.
  const caseTargetId =
    detail.target.kind === "message"
      ? (detail.target.message?.id ?? detail.target.evidence[0]?.snapshot.reportedMessageId ?? null)
      : detail.targetId;
  const resolve = useAtomValue(resolveAtom);
  const [dismissNote, setDismissNote] = useAtom(caseDismissNoteAtom);

  return (
    <FieldSet>
      <FieldLegend variant="label">{m.moderation_dismiss_title()}</FieldLegend>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor="case-dismiss-note">{m.moderation_dismiss_note_label()}</FieldLabel>
          <Textarea
            id="case-dismiss-note"
            value={dismissNote}
            onChange={(event) => setDismissNote(event.target.value)}
            placeholder={m.moderation_dismiss_note_placeholder()}
            maxLength={MODERATION_NOTE_MAX_LENGTH}
            className="min-h-16"
          />
          <FieldDescription className="text-right tabular-nums">
            <CharacterCount value={dismissNote} />
          </FieldDescription>
          {resolve.isError && (
            <FieldError>{localizeApiError(resolve.error, m.moderation_dismiss_error())}</FieldError>
          )}
        </Field>
        {resolve.isSuccess && (
          <Alert>
            <CircleCheck />
            <AlertTitle>{m.moderation_dismiss_done()}</AlertTitle>
          </Alert>
        )}
        <Button
          variant="outline"
          className="w-full"
          disabled={resolve.isPending || caseTargetId === null}
          onClick={() => {
            if (caseTargetId === null) return;
            resolve.mutate({
              targetType: detail.targetType,
              targetId: caseTargetId,
              outcome: "dismissed",
              note: dismissNote.trim() || undefined,
            });
          }}
        >
          <CheckCheck />
          {m.moderation_dismiss()}
        </Button>
      </FieldGroup>
    </FieldSet>
  );
}

/**
 * "142/500" under a reason box. Every one of these fields is capped by
 * `MODERATION_NOTE_MAX_LENGTH` and `maxLength` silently swallows the
 * keystrokes past it — a moderator writing a considered reason deserves to
 * see the ceiling coming rather than discover it mid-word.
 */
function CharacterCount({ value }: { value: string }) {
  return (
    <>
      {String(value.length)}/{String(MODERATION_NOTE_MAX_LENGTH)}
    </>
  );
}
