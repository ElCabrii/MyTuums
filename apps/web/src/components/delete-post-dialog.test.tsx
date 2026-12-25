import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { deletePostDialogAtom } from "@/atoms/dialog-targets";

import { renderWithProviders } from "@/test/render";
import { DeletePostDialog } from "@/components/delete-post-dialog";
import { m } from "@/paraglide/messages.js";
import { POST_CACHE_KEYS } from "@/lib/post-cache";
import { installPostRest, postRest } from "@/test/post-rest";

installPostRest();

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DeletePostDialog", () => {
  it("submits the targeted post id and closes once the server confirms", async () => {
    postRest.delete.mockResolvedValue({ postId: "post-1", deletedAt: new Date() });
    const store = createStore();
    store.set(deletePostDialogAtom, "post-1");
    await renderWithProviders(<DeletePostDialog />, { store });

    expect(await screen.findByRole("heading", { name: m.post_delete_title() })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.post_delete_submit() }));

    await waitFor(() =>
      expect(postRest.delete).toHaveBeenCalledWith(
        expect.objectContaining({ params: { postId: "post-1" } }),
      ),
    );
    await waitFor(() => expect(store.get(deletePostDialogAtom)).toBeNull());
  });

  it("refetches every cached copy of the post — feeds, threads and post search", async () => {
    postRest.delete.mockResolvedValue({ postId: "post-1", deletedAt: new Date() });
    const store = createStore();
    store.set(deletePostDialogAtom, "post-1");
    const { queryClient } = await renderWithProviders(<DeletePostDialog />, { store });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.post_delete_submit() }));

    // A post is cached in three structurally different shapes at once (see
    // `lib/post-cache.ts`); missing one leaves a stale live copy on screen.
    // Asserted against that module's own inventory rather than a second copy
    // of the list, so a cache added there is a failure here until it is swept.
    await waitFor(() => {
      for (const queryKey of POST_CACHE_KEYS) {
        expect(invalidate).toHaveBeenCalledWith({ queryKey });
      }
    });
    expect(invalidate).toHaveBeenCalledTimes(POST_CACHE_KEYS.length);
  });

  it("stays open with an error when the delete fails — the card behind it still shows the post", async () => {
    postRest.delete.mockRejectedValue(new Error("nope"));
    const store = createStore();
    store.set(deletePostDialogAtom, "post-1");
    await renderWithProviders(<DeletePostDialog />, { store });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.post_delete_submit() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.post_delete_error());
    expect(store.get(deletePostDialogAtom)).toBe("post-1");
  });

  // Wave 9B: the button was disabled while it waited, which drops the focus.
  it("keeps the focus on Delete, so a refusal can be retried from the keyboard", async () => {
    let refuse!: () => void;
    postRest.delete
      .mockImplementationOnce(
        () => new Promise((_, reject) => (refuse = () => reject(new Error("nope")))),
      )
      .mockResolvedValueOnce({ postId: "post-1", deletedAt: new Date() });
    const store = createStore();
    store.set(deletePostDialogAtom, "post-1");
    await renderWithProviders(<DeletePostDialog />, { store });
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: m.post_delete_submit() });
    await user.click(button);
    await waitFor(() => expect(postRest.delete).toHaveBeenCalledOnce());

    // jsdom leaves the focus on a disabled button where a browser does not, so
    // this is the assertion that catches it. Waiting still sends nothing twice.
    expect(button).toBeEnabled();
    await user.keyboard("{Enter}");
    expect(postRest.delete).toHaveBeenCalledOnce();

    act(() => refuse());
    expect(await screen.findByRole("alert")).toHaveTextContent(m.post_delete_error());
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(store.get(deletePostDialogAtom)).toBeNull());
  });
});
