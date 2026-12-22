import { beforeEach, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { quoteDialogAtom } from "@/atoms/dialog-targets";
import { quoteDraftAtom } from "@/atoms/quote-composer";
import { PostComposer } from "@/components/post-composer";
import { QuoteDialog } from "@/components/quote-dialog";
import { ReplyComposer } from "@/components/reply-composer";
import { queryClient } from "@/lib/query-client";
import { store } from "@/lib/store";
import { installPostRest, postRest } from "@/test/post-rest";
import { makePost } from "@/test/factories";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

// Leaving the page while a post publishes used to re-enable the button on
// return, and a second press published it twice. The app's own store: success
// clears drafts through it.
installPostRest((url) =>
  url.includes("/videos") ? Promise.resolve({ items: [] }) : Promise.reject(new Error(url)),
);

let publish!: () => void;

beforeEach(() => {
  queryClient.clear();
  postRest.create.mockReset();
  postRest.create.mockImplementation(
    () =>
      new Promise((resolve) => {
        publish = () => resolve({ id: "new-post" });
      }),
  );
});

function Leavable({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setShown(!shown)}>
        leave or return
      </button>
      {shown && children}
    </>
  );
}

it.each([
  ["post", <PostComposer key="post" />, m.post_action()],
  ["reply", <ReplyComposer key="reply" parentId="parent" replyingTo={null} />, m.reply_action()],
])("a %s still publishing stays locked after leaving and returning", async (_kind, ui, label) => {
  const user = userEvent.setup();
  await renderWithProviders(<Leavable>{ui}</Leavable>, { store, queryClient, signedInAs: true });
  await user.type(screen.getByRole("textbox"), "Once only");
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(postRest.create).toHaveBeenCalledOnce());

  await user.click(screen.getByText("leave or return"));
  await user.click(screen.getByText("leave or return"));
  expect(screen.getByRole("button", { name: label })).toBeDisabled();

  // Published while away or not, the composer unlocks empty.
  await user.click(screen.getByText("leave or return"));
  act(() => publish());
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  await user.click(screen.getByText("leave or return"));
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled());
  expect(screen.getByRole("textbox")).toHaveValue("");
  expect(postRest.create).toHaveBeenCalledOnce();
});

it("a reply still publishing does not lock the reply box of another post", async () => {
  const user = userEvent.setup();
  await renderWithProviders(
    <>
      <ReplyComposer parentId="one" replyingTo={null} />
      <ReplyComposer parentId="two" replyingTo={null} />
    </>,
    { store, queryClient, signedInAs: true },
  );
  const [first, second] = screen.getAllByRole("textbox");
  await user.type(first, "Reply");
  await user.click(screen.getAllByRole("button", { name: m.reply_action() })[0]);

  await waitFor(() => expect(first).toBeDisabled());
  expect(second).toBeEnabled();
});

it("a quote dialog closed and reopened while publishing stays locked, and only its own success closes it", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<QuoteDialog />, { store, queryClient, signedInAs: true });
  act(() => store.set(quoteDialogAtom, makePost({ id: "quoted-1" })));
  await user.type(await screen.findByRole("textbox"), "Quote");
  await user.click(screen.getByRole("button", { name: m.quote_action() }));
  await waitFor(() => expect(postRest.create).toHaveBeenCalledOnce());

  await user.keyboard("{Escape}");
  act(() => store.set(quoteDialogAtom, makePost({ id: "quoted-2" })));
  expect(await screen.findByRole("textbox")).toBeDisabled();

  act(() => publish());
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled());
  expect(store.get(quoteDialogAtom)?.id).toBe("quoted-2");
  act(() => {
    store.set(quoteDialogAtom, null);
    store.set(quoteDraftAtom, "");
  });
});
