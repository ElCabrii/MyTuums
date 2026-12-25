import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { useEffect, useState } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { deletePostAtom } from "@/atoms/post-delete";
import { deletePostDialogAtom } from "@/atoms/dialog-targets";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { m } from "@/paraglide/messages.js";

/**
 * The delete confirmation for the viewer's own post, one dialog app-wide —
 * built like `BlockDialog`: mounted at the root layout and bound to the shared
 * `deletePostDialogAtom`, so the kebab on any card opens the same instance.
 *
 * The body lives in `DeletePostDialogBody`, mounted only while a target is
 * set: the mutation atom is read there, so closing the dialog unmounts its
 * last subscriber and the mutation observer resets — a failed delete's error
 * never surfaces on the next open, for a different post.
 */
export function DeletePostDialog() {
  const postId = useAtomValue(deletePostDialogAtom);
  const setPostId = useSetAtom(deletePostDialogAtom);
  // Closing drops the answer with the body, an error included: wait for it. Offline
  // (`isPaused`) the request itself waits, and an answer may never come.
  const [isPending, setIsPending] = useState(false);

  return (
    <Dialog
      open={postId !== null}
      onOpenChange={(next) => {
        if (!next && !isPending) setPostId(null);
      }}
    >
      {postId !== null && <DeletePostDialogBody postId={postId} onPendingChange={setIsPending} />}
    </Dialog>
  );
}

/** The confirmation half of the delete dialog — mounted only while a target is set. */
function DeletePostDialogBody({
  postId,
  onPendingChange,
}: {
  postId: string;
  onPendingChange: (isPending: boolean) => void;
}) {
  const setPostId = useSetAtom(deletePostDialogAtom);
  const deletePost = useAtomValue(deletePostAtom);
  useEffect(() => {
    onPendingChange(deletePost.isPending && !deletePost.isPaused);
  }, [deletePost.isPending, deletePost.isPaused, onPendingChange]);

  // Closing on success rather than on click, unlike `BlockDialog`: a delete
  // that fails has to leave its dialog standing with the error, because the
  // card behind it still shows the post and nothing else would say the delete
  // did not happen. The success path is what dismisses it.
  useEffect(() => {
    if (deletePost.isSuccess) setPostId(null);
  }, [deletePost.isSuccess, setPostId]);

  return (
    <ResponsiveDialogContent className="max-w-md">
      <DialogHeader>
        <DialogTitle>{m.post_delete_title()}</DialogTitle>
        <DialogDescription>{m.post_delete_body()}</DialogDescription>
      </DialogHeader>
      <div>
        {deletePost.isError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {m.post_delete_error()}
          </p>
        )}
        <Button
          variant="destructive"
          // Keeps focus while it waits, so a refusal can be retried from the keyboard.
          focusableWhenDisabled
          className="w-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
          disabled={deletePost.isPending}
          onClick={() => {
            deletePost.mutate({ postId });
          }}
        >
          {m.post_delete_submit()}
        </Button>
      </div>
    </ResponsiveDialogContent>
  );
}
