import { beforeEach, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { RestApiError } from "@/api/rest-client";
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
let refuse!: () => void;

beforeEach(() => {
  queryClient.clear();
  postRest.create.mockReset();
  postRest.create.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        publish = () => resolve({ id: "new-post" });
        refuse = () =>
          reject(new RestApiError(429, { code: "TOO_MANY_REQUESTS", message: "Slow down." }));
      }),
  );
});

/** Pasted, not typed: each key re-renders the whole composer, and no test here is about keys. */
async function write(user: UserEvent, field: HTMLElement, text: string) {
  await user.click(field);
  await user.paste(text);
}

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
  await write(user, screen.getByRole("textbox"), "Once only");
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

it.each([
  ["post", <PostComposer key="post" />, m.post_action()],
  ["reply", <ReplyComposer key="reply" parentId="failed" replyingTo={null} />, m.reply_action()],
])(
  "a %s that failed while away says so on return, until it is dealt with",
  async (_kind, ui, label) => {
    const user = userEvent.setup();
    await renderWithProviders(<Leavable>{ui}</Leavable>, { store, queryClient, signedInAs: true });
    const leaveAndReturn = async (meanwhile?: () => void) => {
      await user.click(screen.getByText("leave or return"));
      if (meanwhile) act(meanwhile);
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await user.click(screen.getByText("leave or return"));
    };
    await write(user, screen.getByRole("textbox"), "Try me");
    await user.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(postRest.create).toHaveBeenCalledOnce());
    await leaveAndReturn(refuse);

    expect(screen.getByRole("alert")).toHaveTextContent(m.api_error_too_fast());
    expect(screen.getByRole("textbox")).toHaveValue("Try me");

    // The same composer, now holding something else, is not what failed.
    await user.clear(screen.getByRole("textbox"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await write(user, screen.getByRole("textbox"), "Try me");

    // A success is the latest word, even for the very same text typed again.
    await user.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(postRest.create).toHaveBeenCalledTimes(2));
    await leaveAndReturn(publish);
    await write(user, screen.getByRole("textbox"), "Try me");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.clear(screen.getByRole("textbox"));
  },
);

it("a quote that failed while its dialog was closed says so for that post only, once", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<QuoteDialog />, { store, queryClient, signedInAs: true });
  const open = async (id: string) => {
    act(() => store.set(quoteDialogAtom, makePost({ id })));
    await screen.findByRole("textbox");
  };
  await open("quoted-1");
  await write(user, screen.getByRole("textbox"), "Quote");
  await user.click(screen.getByRole("button", { name: m.quote_action() }));
  await waitFor(() => expect(postRest.create).toHaveBeenCalledOnce());
  await user.keyboard("{Escape}");
  act(() => refuse());
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));

  await open("quoted-1");
  expect(screen.getByRole("alert")).toHaveTextContent(m.api_error_too_fast());
  act(() => store.set(quoteDialogAtom, makePost({ id: "quoted-2" })));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await open("quoted-1");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  act(() => store.set(quoteDialogAtom, null));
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
  await write(user, first, "Reply");
  await user.click(screen.getAllByRole("button", { name: m.reply_action() })[0]);

  await waitFor(() => expect(first).toBeDisabled());
  expect(second).toBeEnabled();
});

it("a quote dialog closed and reopened while publishing stays locked, and only its own success closes it", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<QuoteDialog />, { store, queryClient, signedInAs: true });
  act(() => store.set(quoteDialogAtom, makePost({ id: "quoted-1" })));
  await write(user, await screen.findByRole("textbox"), "Quote");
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
