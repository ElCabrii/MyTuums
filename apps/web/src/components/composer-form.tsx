import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { AlertCircle, ChevronLeft, ChevronRight, Loader2, Send, X } from "lucide-react";
import {
  POST_ATTACHMENT_MAX_COUNT,
  POST_ATTACHMENT_MAX_TOTAL_BYTES,
  POST_MAX_LENGTH,
} from "@my-tuums/api/constants";
import type { ComposerAttachment } from "@/atoms/composer";
import { postCardDraftAtomFamily, postCardToken } from "@/atoms/post-card-draft";
import {
  draftGuard,
  selectVideoAtomFamily,
  videoDraftAtomFamily,
  type VideoSelectionVerdict,
} from "@/atoms/video-upload";
import { ComposerCardDialog } from "@/components/composer-card-dialog";
import { ComposerMediaDialog } from "@/components/composer-media-dialog";
import { ComposerVideo } from "@/components/composer-video";
import { PostCs2MatchCard, PostDota2MatchCard, PostMatchCard } from "@/components/match-summary";
import { PostSteamGameCard } from "@/components/post-steam-game-card";
import { UserAvatar } from "@/components/user-avatar";
import { Button } from "@/components/ui/button";
import { MentionTextarea } from "@/components/mention-textarea";
import { stageImages } from "@/lib/media";
import { preflightVideo, videoRejectionMessage, type VideoVerifier } from "@/lib/video-preflight";
import { m } from "@/paraglide/messages.js";

/** jsdom has no object-URL implementation; browsers do. */
function previewUrlFor(file: File): string {
  try {
    return URL.createObjectURL(file);
  } catch {
    return "";
  }
}

/**
 * The composer chrome — avatar, textarea, remaining-character counter, error
 * and submit — shared by the home composer and the thread page's reply box.
 *
 * Drafts and mutations live in atoms; this form owns transient validation. Which
 * atoms differ per caller (`composerDraftAtom` is one persisted draft, while
 * replies are an in-memory family keyed by parent). Passing them in keeps the
 * one thing that genuinely differs — where the text goes — at the call site,
 * and the length rule, which must not differ, here.
 *
 * `@handle` completion is delegated to `MentionTextarea`, the shared seam the
 * bio editor also mounts; `mentionScope` keeps each editor's transient
 * highlight state apart.
 */
export function ComposerForm({
  author,
  value,
  onValueChange,
  onSubmit,
  isPending,
  errorMessage,
  placeholder,
  submitLabel,
  rows = 2,
  header,
  toolbarExtra,
  mentionScope = "composer",
  attachments = [],
  onAttachmentsChange,
  existingAttachmentCount = 0,
  verifyVideo = preflightVideo,
}: {
  author: { name: string; image?: string | null };
  value: string;
  onValueChange: (next: string) => void;
  /** Called with the trimmed body, only when it is submittable. */
  onSubmit: (
    content: string,
    attachments?: ComposerAttachment[],
    extra?: { videoId?: string; matchCardToken?: string; steamGameCardToken?: string },
  ) => void;
  isPending: boolean;
  /** Null when the last attempt didn't fail. */
  errorMessage: string | null;
  placeholder: string;
  submitLabel: string;
  rows?: number;
  /** Rendered above the textarea — the reply box's "Replying to @x" line. */
  header?: ReactNode;
  /** Additional draft actions beside the media picker, before the submit controls. */
  toolbarExtra?: ReactNode;
  /** Primitive key for transient mention state owned beside each draft atom. */
  mentionScope?: string;
  /** Optional image state; omitted only by callers that intentionally disable attachments. */
  attachments?: ComposerAttachment[];
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  /**
   * Images the submission rides on that this form cannot show or change —
   * the edit dialog's post already carries them. Their existence satisfies
   * the "text, images, or both" rule, so the caller may legally save an
   * empty text; zero (the default) keeps every other caller unchanged.
   */
  existingAttachmentCount?: number;
  /**
   * The local video preflight (issue #404). An injection point with the real
   * default: jsdom decodes no video, so tests substitute verdicts through
   * this interface instead of module mocks.
   */
  verifyVideo?: VideoVerifier;
}) {
  /** The images being prepared, and whether the draft they were picked for still stands. */
  const stagingRef = useRef<{ controller: AbortController; isSameDraft: () => boolean }>(null);
  const [staging, setStaging] = useState<{ position: number; total: number } | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [videoIsValidating, setVideoIsValidating] = useState(false);
  const attachmentsAreValidating = videoIsValidating || staging !== null;
  const videoDraft = useAtomValue(videoDraftAtomFamily(mentionScope));
  const selectedVideo = onAttachmentsChange ? videoDraft : null;
  const [cardDraft, setCardDraft] = useAtom(postCardDraftAtomFamily(mentionScope));
  const card = onAttachmentsChange ? cardDraft : null;
  const selectVideo = useSetAtom(selectVideoAtomFamily(mentionScope));
  const removeCard = card?.steamGameCard ? m.composer_steam_remove() : m.composer_match_remove();
  const trimmed = value.trim();
  const remaining = POST_MAX_LENGTH - value.length;
  const isTooLong = remaining < 0;
  // The same cross-field rule `POST /api/v1/posts` enforces (issue #202): text,
  // images, or both — never neither. "Images" counts the ones this form is
  // choosing plus the ones the target already carries
  // (`existingAttachmentCount`). Attachment validation/pending state still
  // blocks until the selected files are known-good.
  // A match or a Steam game does not count: it is deleted with its link, which would leave an empty post.
  const hasBody =
    trimmed.length > 0 ||
    attachments.length > 0 ||
    existingAttachmentCount > 0 ||
    selectedVideo !== null;
  const canSubmit =
    hasBody &&
    !isTooLong &&
    !isPending &&
    !attachmentsAreValidating &&
    (!selectedVideo || selectedVideo.status === "uploaded");
  const previewUrls = useMemo(
    () =>
      attachments.map(({ id, file }) => ({
        id,
        url: previewUrlFor(file),
      })),
    [attachments],
  );

  useEffect(
    () => () => {
      for (const preview of previewUrls) {
        if (preview.url) URL.revokeObjectURL(preview.url);
      }
    },
    [previewUrls],
  );

  // After each change and on leaving: images whose draft was discarded have nowhere to
  // go, so stop preparing them. Navigation keeps the draft, and they still join it.
  useEffect(() => () => {
    const current = stagingRef.current;
    if (current && !current.isSameDraft()) current.controller.abort();
  });

  const cancelStaging = () => {
    stagingRef.current?.controller.abort();
    stagingRef.current = null;
    setStaging(null);
  };

  const updateAttachments = (next: ComposerAttachment[]) => {
    onAttachmentsChange?.(next);
    setAttachmentError(null);
  };

  const handleAttachmentSelection = async (files: File[]) => {
    if (!onAttachmentsChange || selectedVideo || isPending || attachmentsAreValidating) return;
    const video = files.find((file) => file.type.startsWith("video/"));
    if (video) {
      if (files.length !== 1 || attachments.length > 0) {
        setAttachmentError(m.post_media_hint());
        return;
      }
      if (card) {
        setAttachmentError(
          card.steamGameCard ? m.composer_steam_no_video() : m.composer_match_no_video(),
        );
        return;
      }
      // Local metadata is inspected between selection and acceptance; the
      // validating state keeps the submit control honest and blocks a second
      // selection while this one is being judged (issue #404). The draft and
      // the upload transport start only after every check passes.
      setAttachmentError(null);
      setVideoIsValidating(true);
      let verdict: VideoSelectionVerdict;
      try {
        verdict = await selectVideo(video, verifyVideo);
      } finally {
        setVideoIsValidating(false);
      }
      setAttachmentError(verdict.accepted ? null : videoRejectionMessage(verdict.reason));
      return;
    }
    const current = { controller: new AbortController(), isSameDraft: draftGuard(mentionScope) };
    stagingRef.current = current;
    setAttachmentError(null);

    const { next, error } = await stageImages(
      files,
      attachments,
      { maxCount: POST_ATTACHMENT_MAX_COUNT, maxTotalBytes: POST_ATTACHMENT_MAX_TOTAL_BYTES },
      {
        signal: current.controller.signal,
        onProgress: (position) => setStaging({ position, total: files.length }),
      },
    );

    // Cancelled, and another selection may be under way.
    if (stagingRef.current !== current) return;
    stagingRef.current = null;
    setStaging(null);
    if (!current.isSameDraft()) return;
    if (error)
      setAttachmentError(error === "limit" ? m.post_image_limit() : m.post_image_invalid());
    if (next.length !== attachments.length) onAttachmentsChange(next);
  };

  const moveAttachment = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    if (target < 0 || target >= attachments.length) return;
    const next = [...attachments];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    updateAttachments(next);
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        // It would hide the answer to this submission.
        setAttachmentError(null);
        if (selectedVideo?.status === "uploaded" && selectedVideo.videoId)
          onSubmit(trimmed, [], {
            videoId: selectedVideo.videoId,
          });
        else if (card) onSubmit(trimmed, attachments, postCardToken(card));
        else if (attachments.length > 0) onSubmit(trimmed, attachments);
        else onSubmit(trimmed);
      }}
      className="border-border bg-card space-y-3 rounded-xl border p-4 shadow-sm"
    >
      {header}

      <div className="flex gap-3">
        <UserAvatar
          user={author}
          className="bg-background h-10 w-10"
          fallbackClassName="bg-primary text-primary-foreground font-bold text-xs"
        />
        <MentionTextarea
          value={value}
          onValueChange={onValueChange}
          mentionScope={mentionScope}
          enableGameSuggestions
          placeholder={placeholder}
          rows={rows}
          disabled={isPending}
          wrapperClassName="min-w-0 flex-1"
          className="placeholder:text-muted-foreground max-h-64 min-h-[3.5rem] w-full resize-none rounded-none border-none bg-transparent p-0 text-sm focus-visible:ring-0 disabled:opacity-60"
        />
      </div>

      {/*
        Attachments surface only once there is something to show: before a
        selection the image affordance lives in the footer's action row (see
        below), and the size/count hint only matters while managing images.
      */}
      {onAttachmentsChange && attachments.length > 0 && (
        <div className="space-y-2">
          <p className="text-muted-foreground text-xs">{m.post_images_hint()}</p>
          <ol className="grid grid-cols-2 gap-2" aria-label={m.post_images_hint()}>
            {attachments.map((attachment, index) => {
              const preview = previewUrls.find(({ id }) => id === attachment.id);
              return (
                <li key={attachment.id} className="bg-muted/30 relative overflow-hidden rounded-lg">
                  {preview?.url ? (
                    <img
                      src={preview.url}
                      alt={attachment.file.name}
                      className="aspect-square w-full object-cover"
                    />
                  ) : (
                    <div className="text-muted-foreground flex aspect-square items-center justify-center p-2 text-center text-xs">
                      {attachment.file.name}
                    </div>
                  )}
                  <div className="absolute top-1 right-1 left-1 flex justify-between gap-1">
                    <div className="flex gap-1">
                      <button
                        type="button"
                        aria-label={m.post_image_move_left({ name: attachment.file.name })}
                        title={m.post_image_move_left({ name: attachment.file.name })}
                        disabled={index === 0 || isPending || attachmentsAreValidating}
                        onClick={() => moveAttachment(index, -1)}
                        className="bg-background/90 text-foreground hover:bg-background rounded-full p-1 shadow disabled:opacity-40"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={m.post_image_move_right({ name: attachment.file.name })}
                        title={m.post_image_move_right({ name: attachment.file.name })}
                        disabled={
                          index === attachments.length - 1 || isPending || attachmentsAreValidating
                        }
                        onClick={() => moveAttachment(index, 1)}
                        className="bg-background/90 text-foreground hover:bg-background rounded-full p-1 shadow disabled:opacity-40"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <button
                      type="button"
                      aria-label={m.post_image_remove({ name: attachment.file.name })}
                      title={m.post_image_remove({ name: attachment.file.name })}
                      disabled={isPending || attachmentsAreValidating}
                      onClick={() =>
                        updateAttachments(attachments.filter(({ id }) => id !== attachment.id))
                      }
                      className="bg-background/90 text-foreground hover:bg-background rounded-full p-1 shadow disabled:opacity-40"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {onAttachmentsChange && selectedVideo && (
        <ComposerVideo scope={mentionScope} disabled={isPending} />
      )}

      {card && (
        <div className="space-y-2">
          <div className="relative">
            {card.matchCard ? (
              <PostMatchCard card={card.matchCard.card} className="pr-11" />
            ) : card.cs2MatchCard ? (
              <PostCs2MatchCard card={card.cs2MatchCard.card} isLinked={false} className="pr-11" />
            ) : card.dota2MatchCard ? (
              <PostDota2MatchCard card={card.dota2MatchCard.card} className="pr-11" />
            ) : (
              <PostSteamGameCard card={card.steamGameCard} isLinked={false} className="pr-11" />
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute top-1.5 right-1.5"
              aria-label={removeCard}
              title={removeCard}
              disabled={isPending}
              onClick={() => setCardDraft(null)}
            >
              <X />
            </Button>
          </div>
          {!hasBody && (
            <p className="text-muted-foreground text-xs">
              {card.steamGameCard ? m.composer_steam_needs_body() : m.composer_match_needs_body()}
            </p>
          )}
        </div>
      )}

      {onAttachmentsChange && (
        // Always there: a screen reader can miss a status that arrives with its text.
        <div className={staging ? "flex items-center gap-2" : "sr-only"}>
          <p
            role="status"
            className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 text-xs"
          >
            {staging && (
              <>
                <Loader2
                  className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                {staging.total === 1
                  ? m.post_image_preparing()
                  : m.post_images_preparing({
                      position: String(staging.position),
                      total: String(staging.total),
                    })}
              </>
            )}
          </p>
          {staging && (
            <Button type="button" variant="ghost" size="sm" onClick={cancelStaging}>
              {m.common_cancel()}
            </Button>
          )}
        </div>
      )}

      {(attachmentError || errorMessage) && (
        <div
          role="alert"
          className="bg-destructive/10 border-destructive/20 text-destructive flex items-start gap-2 rounded-lg border p-2.5 text-xs"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{attachmentError || errorMessage}</span>
        </div>
      )}

      <div className="border-border flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {onAttachmentsChange && (
            <ComposerMediaDialog
              disabled={
                isPending ||
                selectedVideo !== null ||
                attachmentsAreValidating ||
                attachments.length >= POST_ATTACHMENT_MAX_COUNT
              }
              onSelect={(files) => void handleAttachmentSelection(files)}
            />
          )}
          {onAttachmentsChange &&
            (["matchCard", "cs2MatchCard", "dota2MatchCard", "steamGameCard"] as const).map(
              (kind) => (
                <ComposerCardDialog
                  key={kind}
                  kind={kind}
                  disabled={isPending}
                  hasVideo={selectedVideo !== null || videoIsValidating}
                  onSelect={(next) => {
                    setCardDraft(next);
                    setAttachmentError(null);
                  }}
                />
              ),
            )}
          {toolbarExtra}
        </div>
        <div className="ml-auto flex items-center gap-3">
          <span
            // Read out only once it matters, not at every key.
            aria-live={remaining <= 50 ? "polite" : "off"}
            className={`text-xs tabular-nums ${
              isTooLong
                ? "text-destructive font-semibold"
                : remaining <= 50
                  ? "text-foreground"
                  : "text-muted-foreground"
            }`}
          >
            {remaining}
          </span>
          <Button
            type="submit"
            size="sm"
            disabled={!canSubmit}
            className="gap-1.5 rounded-full px-4"
          >
            {isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{submitLabel}</span>
          </Button>
        </div>
      </div>
    </form>
  );
}
