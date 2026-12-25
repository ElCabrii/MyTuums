import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { useEffect, useState } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { deleteMessageAtom } from "@/atoms/messages";
import { deleteMessageDialogAtom } from "@/atoms/dialog-targets";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { m } from "@/paraglide/messages.js";

/** The confirmation before the viewer's own message is deleted, built like `DeletePostDialog`. */
export function DeleteMessageDialog() {
  const messageId = useAtomValue(deleteMessageDialogAtom);
  const setMessageId = useSetAtom(deleteMessageDialogAtom);
  // Closing drops the answer with the body, an error included: wait for it. Offline
  // (`isPaused`) the request itself waits, and an answer may never come.
  const [isPending, setIsPending] = useState(false);

  return (
    <Dialog
      open={messageId !== null}
      onOpenChange={(next) => {
        if (!next && !isPending) setMessageId(null);
      }}
    >
      {messageId !== null && (
        <DeleteMessageDialogBody messageId={messageId} onPendingChange={setIsPending} />
      )}
    </Dialog>
  );
}

/** Mounted only while a target is set, so an error never shows for the next message. */
function DeleteMessageDialogBody({
  messageId,
  onPendingChange,
}: {
  messageId: string;
  onPendingChange: (isPending: boolean) => void;
}) {
  const setMessageId = useSetAtom(deleteMessageDialogAtom);
  const deleteMessage = useAtomValue(deleteMessageAtom);
  useEffect(() => {
    onPendingChange(deleteMessage.isPending && !deleteMessage.isPaused);
  }, [deleteMessage.isPending, deleteMessage.isPaused, onPendingChange]);

  useEffect(() => {
    if (deleteMessage.isSuccess) setMessageId(null);
  }, [deleteMessage.isSuccess, setMessageId]);

  return (
    <ResponsiveDialogContent
      className="max-w-md"
      // Deleting removes the button that opened this, and a refusal draws a new one:
      // go to the message's row then. `true` is the usual return to that button.
      finalFocus={() => deleteMessage.isIdle || document.getElementById(`message-${messageId}`)}
    >
      <DialogHeader>
        <DialogTitle>{m.messages_delete_title()}</DialogTitle>
        <DialogDescription>{m.messages_delete_body()}</DialogDescription>
      </DialogHeader>
      <div>
        {deleteMessage.isError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {m.messages_delete_error()}
          </p>
        )}
        <Button
          variant="destructive"
          // Keeps focus while it waits, so a refusal can be retried from the keyboard.
          focusableWhenDisabled
          className="w-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
          disabled={deleteMessage.isPending}
          onClick={() => {
            deleteMessage.mutate({ messageId });
          }}
        >
          {m.messages_delete_submit()}
        </Button>
      </div>
    </ResponsiveDialogContent>
  );
}
