import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RestApiError } from "@/api/rest-client";
import { composerDraftAtom } from "@/atoms/composer";
import {
  clearMatchDrafts,
  matchDraftAtomFamily,
  publishPost,
  type MatchDraft,
} from "@/atoms/match-draft";
import { videoDraftAtomFamily } from "@/atoms/video-upload";
import { PostComposer } from "@/components/post-composer";
import { queryClient } from "@/lib/query-client";
import { store } from "@/lib/store";
import { m } from "@/paraglide/messages.js";
import { lolMatch, postMatch } from "@/test/match-fixtures";
import { installPostRest, postRest } from "@/test/post-rest";
import { renderWithProviders } from "@/test/render";

/** What the gaming routes answer in this file, and what they were asked. */
let provider: "steam" | "riot";
let mint: () => Promise<object>;
let minted: { url: string; body: RequestInit["body"] }[];

installPostRest((url, { method, body }) => {
  if (url.endsWith("/me/gaming-accounts"))
    return Promise.resolve({ items: [{ linkId: "link-1", provider, displayName: "Faker#KR1" }] });
  if (url.includes("/me/gaming-accounts/matches"))
    return Promise.resolve({
      status: "ok",
      items: [{ linkId: "link-1", card: lolMatch() }],
      nextCursor: null,
    });
  if (method === "POST" && url.endsWith("/match-cards")) {
    minted.push({ url, body });
    return mint();
  }
  return Promise.resolve({ items: [] });
});

const refused = () =>
  new RestApiError(400, {
    code: "BAD_REQUEST",
    message: "This match can no longer be posted. Choose it again.",
    details: { reason: "MATCH_CARD_INVALID" },
  });

beforeEach(() => {
  provider = "riot";
  minted = [];
  mint = () =>
    Promise.resolve({
      token: `token-${minted.length}`,
      expiresAt: "2026-12-26T00:10:00.000Z",
      matchCard: postMatch(lolMatch()),
    });
  queryClient.clear();
  postRest.create.mockReset();
  postRest.create.mockResolvedValue({ id: "new-post" });
});
// The app's own store, which publishing clears the draft through.
afterEach(() => {
  act(() => {
    clearMatchDrafts();
    store.set(composerDraftAtom, "");
    store.set(videoDraftAtomFamily("post"), null);
  });
});

const renderComposer = () =>
  renderWithProviders(<PostComposer />, { store, queryClient, signedInAs: true });
const addMatch = () => screen.findByRole("button", { name: m.composer_match_add() });
const publishButton = () => screen.getByRole("button", { name: m.post_action() });
const sentTokens = () => postRest.create.mock.calls.map(([{ body }]) => body["matchCardToken"]);

async function chooseMatch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await addMatch());
  const dialog = await screen.findByRole("dialog", { name: m.composer_match_add() });
  await user.click(await within(dialog).findByRole("button", { name: /Wukong/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("a match in the composer", () => {
  it("is offered only to someone who linked a Riot account", async () => {
    provider = "steam";
    await renderComposer();
    await waitFor(() =>
      expect(queryClient.getQueryData(["/api/v1/me/gaming-accounts"])).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: m.composer_match_add() })).toBeNull();
  });

  it("cannot join a video, and says why", async () => {
    await renderComposer();
    const button = await addMatch();
    expect(button).toBeEnabled();
    act(() =>
      store.set(videoDraftAtomFamily("post"), {
        selectionId: "s",
        videoId: "v",
        status: "uploaded",
        bytes: 1,
        file: new File(["v"], "clip.mp4", { type: "video/mp4" }),
        controller: new AbortController(),
      }),
    );
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(m.composer_match_no_video());
  });

  it("needs a text beside it, travels as a token, and leaves with the published draft", async () => {
    await renderComposer();
    const user = userEvent.setup();
    await chooseMatch(user);
    expect(minted).toEqual([
      {
        url: "/api/v1/me/gaming-accounts/link-1/match-cards",
        body: JSON.stringify({ matchId: "EUW1_1" }),
      },
    ]);
    expect(screen.getByText("Wukong")).toBeInTheDocument();
    expect(publishButton()).toBeDisabled();
    expect(screen.getByText(m.composer_match_needs_body())).toBeInTheDocument();

    await user.type(screen.getByRole("textbox"), "What a game");
    expect(screen.queryByText(m.composer_match_needs_body())).toBeNull();
    await user.click(publishButton());
    await waitFor(() => expect(screen.queryByText("Wukong")).toBeNull());
    expect(postRest.create.mock.calls[0]?.[0].body).toMatchObject({
      content: "What a game",
      matchCardToken: "token-1",
    });
  });

  it("is removed by its button", async () => {
    await renderComposer();
    const user = userEvent.setup();
    await chooseMatch(user);
    await user.type(screen.getByRole("textbox"), "Just words");
    await user.click(screen.getByRole("button", { name: m.composer_match_remove() }));
    expect(screen.queryByText("Wukong")).toBeNull();
    await user.click(publishButton());
    await waitFor(() => expect(sentTokens()).toEqual([undefined]));
  });

  it("gets one new token when the first one is refused", async () => {
    postRest.create.mockRejectedValueOnce(refused());
    await renderComposer();
    const user = userEvent.setup();
    await chooseMatch(user);
    await user.type(screen.getByRole("textbox"), "Slow typing");
    await user.click(publishButton());
    await waitFor(() => expect(screen.queryByText("Wukong")).toBeNull());
    expect(sentTokens()).toEqual(["token-1", "token-2"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["the new token is refused too", () => {}, ["token-1", "token-2"]],
    [
      "no new token is to be had",
      () => {
        mint = () => Promise.reject(new Error("gone"));
      },
      ["token-1"],
    ],
  ])("leaves the draft when %s, and the words stay", async (_name, then, tokens) => {
    postRest.create.mockRejectedValue(refused());
    await renderComposer();
    const user = userEvent.setup();
    await chooseMatch(user);
    then();
    await user.type(screen.getByRole("textbox"), "Still here");
    await user.click(publishButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(m.composer_match_dropped());
    expect(sentTokens()).toEqual(tokens);
    expect(screen.queryByText("Wukong")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("Still here");
  });

  const draftOf = (token: string): MatchDraft => ({
    linkId: "link-1",
    token,
    matchCard: postMatch(lolMatch()),
  });
  it.each([
    ["removed", null, () => store.set(matchDraftAtomFamily("post"), null)],
    [
      "replaced",
      "token-other",
      () => store.set(matchDraftAtomFamily("post"), draftOf("token-other")),
    ],
    [
      "dropped by a sign-out, with the next person's in its place",
      "token-other",
      () => {
        clearMatchDrafts();
        store.set(matchDraftAtomFamily("post"), draftOf("token-other"));
      },
    ],
  ])("is not renewed over one that was %s meanwhile", async (_name, left, change) => {
    const publish = () => publishPost("post", { content: "Slow", matchCardToken: "token-old" });
    const current = () => store.get(matchDraftAtomFamily("post"))?.token ?? null;

    // While the new token is on its way, whether it arrives or not.
    for (const renewed of [{ ...draftOf("token-new"), expiresAt: "" }, null]) {
      store.set(matchDraftAtomFamily("post"), draftOf("token-old"));
      postRest.create.mockClear();
      postRest.create.mockRejectedValueOnce(refused());
      let answer = () => {};
      minted = [];
      mint = () =>
        new Promise((resolve, reject) => {
          answer = () => (renewed ? resolve(renewed) : reject(new Error("gone")));
        });
      const published = publish();
      const outcome = expect(published).rejects.toThrow(RestApiError);
      await waitFor(() => expect(minted).toHaveLength(1));
      change();
      answer();
      await outcome;
      expect(current()).toBe(left);
      expect(sentTokens()).toEqual(["token-old"]);
    }

    // While the post itself was on its way: no token is asked for.
    store.set(matchDraftAtomFamily("post"), draftOf("token-old"));
    minted = [];
    postRest.create.mockImplementationOnce(() => {
      change();
      return Promise.reject(refused());
    });
    await expect(publish()).rejects.toThrow(RestApiError);
    expect(minted).toEqual([]);
    expect(current()).toBe(left);
  });
});
