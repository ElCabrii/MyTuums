import { lazy, type ComponentType } from "react";
import { ShareDialog } from "@/components/share-dialog";
import { expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installTestRestFetch } from "@/api/rest-client";
import { renderWithProviders } from "@/test/render";
import { GlobalDialogs } from "@/components/global-dialogs";
import { shareDialogAtom } from "@/atoms/share-dialog";
import {
  reportDialogAtom,
  blockDialogAtom,
  deletePostDialogAtom,
  editPostDialogAtom,
  quoteDialogAtom,
} from "@/atoms/dialog-targets";
import { reportReasonAtom } from "@/atoms/moderation";
import { makePost } from "@/test/factories";
import { m } from "@/paraglide/messages.js";

it("#355 loads no global dialog at startup and opens only the requested dialog", async () => {
  const loaded = new Set<string>();
  let resolveShare!: () => void;
  const shareModule = new Promise<void>((resolve) => {
    resolveShare = resolve;
  });
  function deferredDialog(name: string, Component: ComponentType = () => null) {
    return lazy(async () => {
      loaded.add(name);
      if (name === "share") await shareModule;
      return { default: Component };
    });
  }
  const dialogs = {
    ReportDialog: deferredDialog("report"),
    BlockDialog: deferredDialog("block"),
    DeletePostDialog: deferredDialog("delete"),
    EditPostDialog: deferredDialog("edit"),
    QuoteDialog: deferredDialog("quote"),
    ShareDialog: deferredDialog("share", ShareDialog),
  };
  const { store } = await renderWithProviders(<GlobalDialogs dialogs={dialogs} />);
  expect([...loaded]).toEqual([]);

  act(() => {
    store.set(shareDialogAtom, makePost({ content: "The first requested post" }));
  });
  await waitFor(() => expect([...loaded]).toEqual(["share"]));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  // A slow first import must read the current target, not capture the first click.
  await act(async () => {
    store.set(shareDialogAtom, makePost({ content: "The current requested post" }));
    resolveShare();
    await shareModule;
  });
  expect(await screen.findByText("The current requested post")).toBeInTheDocument();
  expect([...loaded]).toEqual(["share"]);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);

  act(() => {
    store.set(shareDialogAtom, null);
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  act(() => {
    store.set(shareDialogAtom, makePost({ content: "Reopened target" }));
  });
  expect(await screen.findByText("Reopened target")).toBeInTheDocument();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);

  // Other loaders remain independent of Share and of each other.
  act(() => {
    store.set(reportDialogAtom, { targetType: "user", targetId: "reported" });
  });
  await waitFor(() => expect([...loaded]).toEqual(["share", "report"]));
  act(() => {
    store.set(blockDialogAtom, { userId: "blocked", handle: "blocked" });
  });
  await waitFor(() => expect([...loaded]).toEqual(["share", "report", "block"]));
  act(() => {
    store.set(deletePostDialogAtom, "deleted");
  });
  await waitFor(() => expect([...loaded]).toEqual(["share", "report", "block", "delete"]));
  act(() => {
    store.set(editPostDialogAtom, { postId: "edited", content: "Draft", attachmentCount: 0 });
  });
  await waitFor(() => expect([...loaded]).toEqual(["share", "report", "block", "delete", "edit"]));
  act(() => {
    store.set(quoteDialogAtom, makePost());
  });
  await waitFor(() =>
    expect([...loaded]).toEqual(["share", "report", "block", "delete", "edit", "quote"]),
  );
});

type Store = Awaited<ReturnType<typeof renderWithProviders>>["store"];

// Closing used to drop the answer, so a refused edit, deletion, block or report
// looked done.
it.each([
  {
    dialog: "Edit",
    open: (store: Store) =>
      store.set(editPostDialogAtom, { postId: "post-1", content: "Fixed", attachmentCount: 0 }),
    submit: m.post_edit_submit(),
    error: m.post_edit_error(),
  },
  {
    dialog: "Delete",
    open: (store: Store) => store.set(deletePostDialogAtom, "post-1"),
    submit: m.post_delete_submit(),
    error: m.post_delete_error(),
  },
  {
    dialog: "Block",
    open: (store: Store) => store.set(blockDialogAtom, { userId: "user-1", handle: "alex" }),
    submit: m.moderation_block_submit(),
    error: m.moderation_block_error(),
  },
  {
    dialog: "Report",
    open: (store: Store) => store.set(reportDialogAtom, { targetType: "user", targetId: "user-1" }),
    submit: m.moderation_report_submit(),
    error: m.moderation_report_error(),
  },
])("$dialog stays open until its request is answered", async ({ open, submit, error }) => {
  let refuse: (() => void) | undefined;
  const send = vi.fn(
    () => new Promise<object>((_, reject) => (refuse = () => reject(new Error("Refused.")))),
  );
  installTestRestFetch(send);
  const user = userEvent.setup();
  const { store } = await renderWithProviders(<GlobalDialogs />, { signedInAs: true });
  act(() => open(store));
  const button = await screen.findByRole("button", { name: submit });
  act(() => store.set(reportReasonAtom, "spam"));
  await user.click(button);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());

  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  act(() => refuse?.());
  expect(await screen.findByRole("alert")).toHaveTextContent(error);

  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});
