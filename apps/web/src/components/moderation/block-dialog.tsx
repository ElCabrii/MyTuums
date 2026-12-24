import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { useEffect, useState } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import { blockAtom } from "@/atoms/moderation";
import { blockDialogAtom } from "@/atoms/dialog-targets";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { m } from "@/paraglide/messages.js";

/**
 * The block confirmation, one dialog app-wide — the mirror of `ReportDialog`:
 * mounted at the root layout and bound to the shared `blockDialogAtom`, so the
 * kebab on any card and the profile menu open the same instance.
 *
 * The body lives in `BlockDialogBody`, mounted only while a target is set:
 * the mutation atom is read there, so closing the dialog unmounts its last
 * subscriber and the mutation observer resets — a failed block's error never
 * surfaces on the next open, for a possibly different user.
 */
export function BlockDialog() {
  const target = useAtomValue(blockDialogAtom);
  const setTarget = useSetAtom(blockDialogAtom);
  // Closing drops the answer with the body, an error included: wait for it. Offline
  // (`isPaused`) the request itself waits, and an answer may never come.
  const [isPending, setIsPending] = useState(false);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !isPending) setTarget(null);
      }}
    >
      {target && <BlockDialogBody target={target} onPendingChange={setIsPending} />}
    </Dialog>
  );
}

/** The confirmation half of the block dialog — mounted only while a target is set. */
function BlockDialogBody({
  target,
  onPendingChange,
}: {
  target: { userId: string; handle: string };
  onPendingChange: (isPending: boolean) => void;
}) {
  const setTarget = useSetAtom(blockDialogAtom);
  const block = useAtomValue(blockAtom);
  useEffect(() => {
    onPendingChange(block.isPending && !block.isPaused);
  }, [block.isPending, block.isPaused, onPendingChange]);

  return (
    <ResponsiveDialogContent className="max-w-md">
      <DialogHeader>
        <DialogTitle>{m.moderation_block_title({ handle: target.handle })}</DialogTitle>
        <DialogDescription>{m.moderation_block_body()}</DialogDescription>
      </DialogHeader>
      <div>
        {block.isError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {m.moderation_block_error()}
          </p>
        )}
        <Button
          variant="destructive"
          className="w-full"
          disabled={block.isPending}
          onClick={() => {
            block.mutate(
              { userId: target.userId },
              { onSuccess: () => setTarget((current) => (current === target ? null : current)) },
            );
          }}
        >
          {m.moderation_block_submit()}
        </Button>
      </div>
    </ResponsiveDialogContent>
  );
}
