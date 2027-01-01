import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { useRef } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useQueryClient } from "@tanstack/react-query";
import type { Post } from "@/lib/api-types";
import { ComposerForm } from "@/components/composer-form";
import { PostAttachmentGrid } from "@/components/post-attachment-grid";
import {
  createQuoteAtom,
  createQuoteKey,
  quoteAttachmentsAtom,
  quoteDraftAtom,
} from "@/atoms/quote-composer";
import { quoteDialogAtom } from "@/atoms/dialog-targets";
import { clearPostCardDraft } from "@/atoms/post-card-draft";
import { clearVideoDraft } from "@/atoms/video-upload";
import { PostCs2MatchCard, PostDota2MatchCard, PostMatchCard } from "@/components/match-summary";
import { PostSteamGameCard } from "@/components/post-steam-game-card";
import { usePublishState } from "@/hooks/use-publish-state";
import { viewerAtom } from "@/atoms/session";
import { handleOf } from "@/lib/user";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * The app-wide quote composer (issue #261), one dialog mounted at the root —
 * the same identity-atom shape as `DeletePostDialog`: any card's Quote button
 * only sets the target, so two buttons cannot stack two dialogs.
 *
 * The body is mounted only while a target is set, so the mutation atom (and
 * its error state) resets when the dialog closes.
 */
export function QuoteDialog() {
  const quoted = useAtomValue(quoteDialogAtom);
  const setQuoted = useSetAtom(quoteDialogAtom);
  const setDraft = useSetAtom(quoteDraftAtom);
  const setAttachments = useSetAtom(quoteAttachmentsAtom);
  const mutations = useQueryClient().getMutationCache();

  return (
    <Dialog
      open={quoted !== null}
      onOpenChange={(next) => {
        if (next) return;
        // Closing discards the draft, which a quote on its way needs back if it fails:
        // wait for the answer. Offline (`isPaused`) one may never come.
        const pending = mutations.findAll({ mutationKey: createQuoteKey, status: "pending" });
        if (pending.some(({ state }) => !state.isPaused)) return;
        // Cancel means discard this quote attempt. Success resets the same
        // atoms in `createQuoteAtom`; resetting here prevents a canceled
        // draft or its selected files appearing against a different post.
        setDraft("");
        setAttachments([]);
        // A quote still to be sent owns its video: cancelling the upload would delete it.
        clearVideoDraft("quote-composer", pending.length === 0);
        clearPostCardDraft("quote-composer");
        for (const failed of mutations.findAll({ mutationKey: createQuoteKey, status: "error" }))
          mutations.remove(failed);
        setQuoted(null);
      }}
    >
      {quoted !== null && <QuoteDialogBody quoted={quoted} />}
    </Dialog>
  );
}

function QuoteDialogBody({ quoted }: { quoted: Post }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const user = useAtomValue(viewerAtom);
  const [content, setContent] = useAtom(quoteDraftAtom);
  const [attachments, setAttachments] = useAtom(quoteAttachmentsAtom);
  const createQuote = useAtomValue(createQuoteAtom);
  // Closing discards the draft and its error (above), so an error found here is
  // about this post and was never shown.
  const { isPending, error } = usePublishState(
    createQuoteKey,
    (body) => body.quotedPostId === quoted.id,
  );

  if (!user) return null;

  const quotedHandle = handleOf(quoted.author);
  const quotedName = quoted.author.name || quotedHandle || m.user_unknown();

  return (
    <ResponsiveDialogContent
      className="sm:max-w-lg"
      // The quoted post's images come first, and would take the focus.
      initialFocus={() => bodyRef.current?.querySelector("textarea") ?? true}
    >
      <DialogHeader>
        <DialogTitle>{m.quote_dialog_title()}</DialogTitle>
        <DialogDescription>{m.quote_dialog_description()}</DialogDescription>
      </DialogHeader>
      <div ref={bodyRef} className="min-w-0 pb-2 sm:px-2">
        {/* The post being quoted, previewed as it will embed, but as plain
            text: a link would change the page behind the open dialog.
            Tombstoned originals stay quotable (removal is not invisibility),
            so preview what they are now — a stub — rather than what they were. */}
        {quoted.removed || quoted.deleted ? (
          <div className="border-border/60 bg-muted/30 mb-3 rounded-lg border p-3">
            <p className="text-muted-foreground text-sm">
              {quoted.removed ? m.moderation_post_removed_stub() : m.post_deleted_stub()}
            </p>
            {quoted.removedReason && (
              <p className="text-foreground/80 mt-1 text-sm">
                {m.moderation_post_removed_reason({ reason: quoted.removedReason })}
              </p>
            )}
          </div>
        ) : (
          <div className="border-border bg-muted/20 mb-3 rounded-lg border p-3">
            <div className="mb-1 flex items-center gap-1.5">
              <span dir="auto" className="text-foreground truncate text-sm font-bold">
                {quotedName}
              </span>
              {quotedHandle && (
                <span className="text-muted-foreground shrink-0 text-xs">@{quotedHandle}</span>
              )}
            </div>
            {quoted.content && (
              <p
                dir="auto"
                className="text-foreground/90 text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-pre-line"
              >
                {quoted.content}
              </p>
            )}
            <PostAttachmentGrid attachments={quoted.attachments} />
            {quoted.matchCard && <PostMatchCard card={quoted.matchCard.card} className="mt-2" />}
            {quoted.cs2MatchCard && (
              <PostCs2MatchCard card={quoted.cs2MatchCard.card} isLinked={false} className="mt-2" />
            )}
            {quoted.dota2MatchCard && (
              <PostDota2MatchCard card={quoted.dota2MatchCard.card} className="mt-2" />
            )}
            {quoted.steamGameCard && (
              <PostSteamGameCard card={quoted.steamGameCard} isLinked={false} className="mt-2" />
            )}
          </div>
        )}

        <ComposerForm
          author={user}
          value={content}
          onValueChange={setContent}
          onSubmit={(body, selectedAttachments, extra) => {
            createQuote.mutate({
              content: body,
              quotedPostId: quoted.id,
              ...extra,
              attachments: selectedAttachments?.map(({ file }) => file) ?? [],
            });
          }}
          isPending={isPending}
          errorMessage={error && localizeApiError(error, m.quote_publish_error())}
          placeholder={m.quote_placeholder()}
          submitLabel={m.quote_action()}
          mentionScope="quote-composer"
          attachments={attachments}
          onAttachmentsChange={setAttachments}
        />
      </div>
    </ResponsiveDialogContent>
  );
}
