import { Link } from "@tanstack/react-router";
import { useAtom, useAtomValue } from "jotai";
import { useIsMutating } from "@tanstack/react-query";
import { PendingVideos } from "@/components/pending-videos";
import { ComposerForm } from "@/components/composer-form";
import {
  createReplyAtomFamily,
  createReplyKey,
  replyAttachmentsAtomFamily,
  replyDraftAtomFamily,
} from "@/atoms/reply-composer";
import { viewerAtom } from "@/atoms/session";
import { m } from "@/paraglide/messages.js";

/**
 * The thread page's reply box — a `ComposerForm` bound to the per-parent reply
 * draft and mutation atoms, with a "Replying to @x" header.
 */
export function ReplyComposer({
  parentId,
  replyingTo,
}: {
  parentId: string;
  /** The handle being replied to, for the line above the box. Null if the author has none. */
  replyingTo: string | null;
}) {
  const user = useAtomValue(viewerAtom);
  const [content, setContent] = useAtom(replyDraftAtomFamily(parentId));
  const [attachments, setAttachments] = useAtom(replyAttachmentsAtomFamily(parentId));
  const createReply = useAtomValue(createReplyAtomFamily(parentId));
  const isPending = useIsMutating({ mutationKey: createReplyKey(parentId) }) > 0;

  if (!user) return null;

  return (
    <div className="space-y-4">
      <ComposerForm
        author={user}
        value={content}
        onValueChange={setContent}
        onSubmit={(body, selectedAttachments, video) => {
          createReply.mutate({
            content: body,
            parentId,
            ...video,
            attachments: selectedAttachments?.map(({ file }) => file) ?? [],
          });
        }}
        isPending={isPending}
        errorMessage={
          createReply.isError ? createReply.error.message || m.reply_publish_error() : null
        }
        placeholder={m.reply_placeholder()}
        submitLabel={m.reply_action()}
        mentionScope={`reply:${parentId}`}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        header={
          replyingTo ? (
            <p className="text-muted-foreground text-xs">
              {m.reply_replying_to()}{" "}
              <Link
                to="/@{$username}"
                params={{ username: replyingTo }}
                className="text-link font-medium hover:underline"
              >
                @{replyingTo}
              </Link>
            </p>
          ) : undefined
        }
      />
      <PendingVideos parentId={parentId} />
    </div>
  );
}
