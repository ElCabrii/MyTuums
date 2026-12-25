import { beforeEach, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { quoteDialogAtom } from "@/atoms/dialog-targets";
import { quoteDraftAtom } from "@/atoms/quote-composer";
import { clearVideoDraft, selectVideoAtomFamily, videoDraftAtomFamily } from "@/atoms/video-upload";
import { QuoteDialog } from "@/components/quote-dialog";
import { queryClient } from "@/lib/query-client";
import { store } from "@/lib/store";
import { installPostRest, postRest } from "@/test/post-rest";
import { makeAuthor, makePost } from "@/test/factories";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const cancelVideo = vi.fn(() => Promise.resolve({}));
installPostRest((url, init) => {
  if (url.includes("/search/")) {
    const game = {
      slug: "hades",
      hashtagKey: "hades",
      name: "Hades",
      coverMediaPath: null,
      firstReleaseYear: 2020,
    };
    return Promise.resolve({ users: [], games: [game], posts: [] });
  }
  if (url === "/api/v1/videos") return Promise.resolve({ id: "video-1" });
  if (url === "/api/v1/videos/video-1")
    return init.method === "DELETE"
      ? cancelVideo()
      : Promise.resolve({ byteSize: 4, state: "uploaded", uploadUrl: null });
  return Promise.reject(new Error(`Unexpected request ${url}`));
});

// The selected video's preview watches its place on screen.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:quote-video");
vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

// The app's own store: closing the dialog discards the draft through it.
beforeEach(() => {
  queryClient.clear();
  postRest.create.mockReset();
  cancelVideo.mockClear();
  store.set(quoteDialogAtom, null);
  store.set(quoteDraftAtom, "");
  clearVideoDraft("quote-composer");
});

async function openQuote(post = makePost()) {
  await renderWithProviders(<QuoteDialog />, { store, queryClient, signedInAs: true });
  act(() => store.set(quoteDialogAtom, post));
  return screen.findByRole("textbox");
}

// Pasted text comes without key events, and React then reports its caret late:
// on the Escape itself, which used to open the list again.
it.each([
  ["typed", (user: UserEvent, field: HTMLElement) => user.type(field, "Back to #hades")],
  [
    "pasted",
    async (user: UserEvent, field: HTMLElement) => {
      await user.click(field);
      await user.paste("Back to #hades");
    },
  ],
])(
  "a first Escape closes only the suggestions for a %s tag, and keeps the draft",
  async (_how, enter) => {
    const user = userEvent.setup();
    const field = await openQuote();
    await enter(user, field);
    await screen.findByRole("option", { name: /Hades/ });

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(field).toHaveValue("Back to #hades");

    await user.keyboard("{Escape}");
    expect(store.get(quoteDialogAtom)).toBeNull();
    expect(store.get(quoteDraftAtom)).toBe("");
  },
);

it("opens ready to type, even over a quoted image", async () => {
  const image = {
    id: "image-1",
    url: "/media/posts/post-1/image.png",
    contentType: "image/png",
    byteSize: 100,
    width: 2,
    height: 2,
    position: 0,
  };
  const field = await openQuote(makePost({ attachments: [image] }));
  await waitFor(() => expect(field).toHaveFocus());
});

// Wave 11A: only the feed laid out Arabic and Hebrew right to left.
it("lets the quoted name and text, and the text being written, each choose their own direction", async () => {
  const author = makeAuthor({ name: "ليلى الفارسي" });
  const field = await openQuote(makePost({ content: "שלום @alice", author }));

  expect(field).toHaveAttribute("dir", "auto");
  expect(screen.getByText("ليلى الفارسي")).toHaveAttribute("dir", "auto");
  expect(screen.getByText("שלום @alice")).toHaveAttribute("dir", "auto");
});

it.each([
  ["keeps", "waiting for the network", true, 0],
  ["cancels", "abandoned", false, 1],
])("%s the video of a quote %s when the dialog closes", async (_what, _state, publish, cancels) => {
  const user = userEvent.setup();
  await openQuote();
  const clip = new File([new Uint8Array(4)], "clip.mp4", { type: "video/mp4" });
  await act(async () => {
    await store.set(selectVideoAtomFamily("quote-composer"), clip, () =>
      Promise.resolve({ ok: true }),
    );
  });
  await waitFor(() =>
    expect(store.get(videoDraftAtomFamily("quote-composer"))?.status).toBe("uploaded"),
  );
  onlineManager.setOnline(false);
  try {
    if (publish) await user.click(screen.getByRole("button", { name: m.quote_action() }));
    await user.keyboard("{Escape}");
    expect(store.get(quoteDialogAtom)).toBeNull();
    expect(cancelVideo).toHaveBeenCalledTimes(cancels);
  } finally {
    onlineManager.setOnline(true);
  }
});
