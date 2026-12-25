import { useAtom, type PrimitiveAtom } from "jotai";
import {
  reportDialogAtom,
  blockDialogAtom,
  deletePostDialogAtom,
  deleteMessageDialogAtom,
  editPostDialogAtom,
  quoteDialogAtom,
} from "@/atoms/dialog-targets";
import { shareDialogAtom } from "@/atoms/share-dialog";
import { LazyErrorBoundary, LazyLoadError } from "@/components/lazy-error-boundary";
import { lazy, Suspense, useState, type ReactNode, type ComponentType } from "react";

const ReportDialog = lazy(() =>
  import("@/components/moderation/report-dialog").then((mod) => ({ default: mod.ReportDialog })),
);
const BlockDialog = lazy(() =>
  import("@/components/moderation/block-dialog").then((mod) => ({ default: mod.BlockDialog })),
);
const DeletePostDialog = lazy(() =>
  import("@/components/delete-post-dialog").then((mod) => ({ default: mod.DeletePostDialog })),
);
const DeleteMessageDialog = lazy(() =>
  import("@/components/delete-message-dialog").then((mod) => ({
    default: mod.DeleteMessageDialog,
  })),
);
const EditPostDialog = lazy(() =>
  import("@/components/edit-post-dialog").then((mod) => ({ default: mod.EditPostDialog })),
);
const QuoteDialog = lazy(() =>
  import("@/components/quote-dialog").then((mod) => ({ default: mod.QuoteDialog })),
);
const ShareDialog = lazy(() =>
  import("@/components/share-dialog").then((mod) => ({ default: mod.ShareDialog })),
);

const defaultDialogs = {
  ReportDialog,
  BlockDialog,
  DeletePostDialog,
  DeleteMessageDialog,
  EditPostDialog,
  QuoteDialog,
  ShareDialog,
};

/** One instance per global dialog, loaded only when its shared target is requested. */
export function GlobalDialogs({
  dialogs = defaultDialogs,
}: {
  dialogs?: { [Name in keyof typeof defaultDialogs]: ComponentType };
}) {
  const {
    ReportDialog,
    BlockDialog,
    DeletePostDialog,
    DeleteMessageDialog,
    EditPostDialog,
    QuoteDialog,
    ShareDialog,
  } = dialogs;

  return (
    <>
      <RequestedDialog target={reportDialogAtom}>
        <ReportDialog />
      </RequestedDialog>
      <RequestedDialog target={blockDialogAtom}>
        <BlockDialog />
      </RequestedDialog>
      <RequestedDialog target={deletePostDialogAtom}>
        <DeletePostDialog />
      </RequestedDialog>
      <RequestedDialog target={deleteMessageDialogAtom}>
        <DeleteMessageDialog />
      </RequestedDialog>
      <RequestedDialog target={editPostDialogAtom}>
        <EditPostDialog />
      </RequestedDialog>
      <RequestedDialog target={quoteDialogAtom}>
        <QuoteDialog />
      </RequestedDialog>
      <RequestedDialog target={shareDialogAtom}>
        <ShareDialog />
      </RequestedDialog>
    </>
  );
}

function RequestedDialog<Target>({
  target,
  children,
}: {
  target: PrimitiveAtom<Target | null>;
  children: ReactNode;
}) {
  const [requested, setRequested] = useAtom(target);
  const [hasRequested, setHasRequested] = useState(false);
  if (requested !== null && !hasRequested) setHasRequested(true);

  // Keep the wrapper mounted after first use: its own closed-state render
  // owns focus restoration, exit behavior, and body/mutation cleanup. Each
  // boundary suspends independently so one slow import cannot hide another.
  if (!hasRequested) return null;
  return (
    <LazyErrorBoundary
      fallback={
        requested !== null && (
          <div className="bg-background fixed inset-x-4 bottom-20 z-50 mx-auto max-w-sm rounded-2xl shadow-lg">
            <LazyLoadError onClose={() => setRequested(null)} />
          </div>
        )
      }
    >
      <Suspense fallback={null}>{children}</Suspense>
    </LazyErrorBoundary>
  );
}
