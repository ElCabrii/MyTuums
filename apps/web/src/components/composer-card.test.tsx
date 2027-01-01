import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RestApiError } from "@/api/rest-client";
import { composerDraftAtom } from "@/atoms/composer";
import {
  clearPostCardDrafts,
  postCardDraftAtomFamily,
  publishPost,
  type PostCardDraft,
} from "@/atoms/post-card-draft";
import { videoDraftAtomFamily } from "@/atoms/video-upload";
import { PostComposer } from "@/components/post-composer";
// The picker loads these on demand. Loaded here, their compilation is not timed as part of a test.
import "@/components/composer-steam-games";
import "@/components/cs2-matches";
import "@/components/dota2-matches";
import "@/components/riot-matches";
import { queryClient } from "@/lib/query-client";
import { store } from "@/lib/store";
import { m } from "@/paraglide/messages.js";
import { cs2Match, dota2Match, lolMatch, postCs2Match, postMatch } from "@/test/match-fixtures";
import { steamGame } from "@/test/steam-fixtures";
import { installPostRest, postRest } from "@/test/post-rest";
import { renderWithProviders } from "@/test/render";

// The selected video's preview watches its place on screen.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

/** What the gaming routes answer in this file, and what they were asked. */
let accounts: {
  linkId: string;
  provider: "steam" | "riot" | "faceit";
  displayName: string;
  syncDota2?: boolean;
}[];
let asked: string[];
let mint: () => Promise<object>;
let minted: { url: string; body: RequestInit["body"] }[];

installPostRest((url, { method, body }) => {
  if (url.endsWith("/me/gaming-accounts")) return Promise.resolve({ items: accounts });
  if (url.includes("/me/gaming-accounts/matches"))
    return Promise.resolve({
      status: "ok",
      items: [{ linkId: "link-1", card: lolMatch() }],
      nextCursor: null,
    });
  if (url.includes("/me/gaming-accounts/cs2-matches"))
    return Promise.resolve({
      status: "ok",
      items: [{ linkId: "link-4", card: cs2Match() }],
      nextCursor: null,
    });
  if (url.includes("/me/gaming-accounts/dota2-matches"))
    return Promise.resolve({
      status: "ok",
      items: [{ linkId: "link-2", card: dota2Match() }],
      nextCursor: null,
    });
  if (url.includes("/steam-library")) {
    asked.push(url);
    return Promise.resolve({
      items: [{ ...steamGame(), playtime2wMinutes: 0, lastPlayedAt: null }],
      nextCursor: null,
      sync: { status: "ok", lastSyncedAt: null, nextRefreshAt: null },
    });
  }
  if (method === "POST" && /\/(match|cs2-match|dota2-match|steam-game)-cards$/.test(url)) {
    minted.push({ url, body });
    return mint();
  }
  return Promise.resolve({ items: [] });
});

const RIOT = { linkId: "link-1", provider: "riot", displayName: "Faker#KR1" } as const;
const STEAM = { linkId: "link-2", provider: "steam", displayName: "Gordon" } as const;

const refused = (subject = "match", reason = "MATCH_CARD_INVALID") =>
  new RestApiError(400, {
    code: "BAD_REQUEST",
    message: `This ${subject} can no longer be posted. Choose it again.`,
    details: { reason },
  });

beforeEach(() => {
  accounts = [RIOT];
  asked = [];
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
    clearPostCardDrafts();
    store.set(composerDraftAtom, "");
    store.set(videoDraftAtomFamily("post"), null);
  });
});

const renderComposer = () =>
  renderWithProviders(<PostComposer />, { store, queryClient, signedInAs: true });
const addMatch = () => screen.findByRole("button", { name: m.composer_match_add() });
const publishButton = () => screen.getByRole("button", { name: m.post_action() });
const sentTokens = () => postRest.create.mock.calls.map(([{ body }]) => body["matchCardToken"]);

/** Pasted, not typed: each key re-renders the whole composer, and no test here is about keys. */
async function write(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.click(screen.getByRole("textbox"));
  await user.paste(text);
}

async function chooseMatch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await addMatch());
  const dialog = await screen.findByRole("dialog", { name: m.composer_match_add() });
  await user.click(await within(dialog).findByRole("button", { name: /Wukong/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("a match in the composer", () => {
  it("is offered only to someone who linked a Riot account", async () => {
    accounts = [STEAM];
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

    await write(user, "What a game");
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
    await write(user, "Just words");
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
    await write(user, "Slow typing");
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
    await write(user, "Still here");
    await user.click(publishButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(m.composer_match_dropped());
    expect(sentTokens()).toEqual(tokens);
    expect(screen.queryByText("Wukong")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("Still here");
  });

  const draftOf = (token: string): PostCardDraft => ({
    linkId: "link-1",
    token,
    matchCard: postMatch(lolMatch()),
  });
  it.each([
    ["removed", null, () => store.set(postCardDraftAtomFamily("post"), null)],
    [
      "replaced",
      "token-other",
      () => store.set(postCardDraftAtomFamily("post"), draftOf("token-other")),
    ],
    [
      "dropped by a sign-out, with the next person's in its place",
      "token-other",
      () => {
        clearPostCardDrafts();
        store.set(postCardDraftAtomFamily("post"), draftOf("token-other"));
      },
    ],
  ])("is not renewed over one that was %s meanwhile", async (_name, left, change) => {
    const publish = () => publishPost("post", { content: "Slow", matchCardToken: "token-old" });
    const current = () => store.get(postCardDraftAtomFamily("post"))?.token ?? null;

    // While the new token is on its way, whether it arrives or not.
    for (const renewed of [{ ...draftOf("token-new"), expiresAt: "" }, null]) {
      store.set(postCardDraftAtomFamily("post"), draftOf("token-old"));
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
    store.set(postCardDraftAtomFamily("post"), draftOf("token-old"));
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

describe("a CS2 match in the composer", () => {
  it("is chosen from its own list, travels as a match token, and is renewed once", async () => {
    accounts = [RIOT, { linkId: "link-4", provider: "faceit", displayName: "gordon_cs" }];
    mint = () =>
      Promise.resolve({
        token: `token-${minted.length}`,
        expiresAt: "2026-12-26T00:10:00.000Z",
        cs2MatchCard: postCs2Match(cs2Match()),
      });
    postRest.create.mockRejectedValueOnce(refused());
    await renderComposer();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: m.composer_cs2_add() }));
    const dialog = await screen.findByRole("dialog", { name: m.composer_cs2_add() });
    await user.click(await within(dialog).findByRole("button", { name: /Mirage/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Mirage")).toBeInTheDocument();
    // A link would leave the draft behind.
    expect(screen.queryByRole("link", { name: new RegExp(m.faceit_view_match()) })).toBeNull();
    expect(screen.getByText(m.composer_match_needs_body())).toBeInTheDocument();

    await write(user, "Ace");
    await user.click(publishButton());
    await waitFor(() => expect(screen.queryByText("Mirage")).toBeNull());
    expect(sentTokens()).toEqual(["token-1", "token-2"]);
    expect(minted).toEqual(
      Array.from({ length: 2 }, () => ({
        url: "/api/v1/me/gaming-accounts/link-4/cs2-match-cards",
        body: JSON.stringify({ matchId: "1-cs2" }),
      })),
    );
  });
});

describe("a Dota 2 match in the composer", () => {
  it("is offered beside the games of an account that has it on, and is renewed once", async () => {
    accounts = [{ ...STEAM, syncDota2: true }];
    mint = () =>
      Promise.resolve({
        token: `token-${minted.length}`,
        expiresAt: "2026-12-26T00:10:00.000Z",
        dota2MatchCard: { card: dota2Match() },
      });
    postRest.create.mockRejectedValueOnce(refused());
    await renderComposer();
    const user = userEvent.setup();
    expect(await screen.findByRole("button", { name: m.composer_steam_add() })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: m.composer_dota2_add() }));
    const dialog = await screen.findByRole("dialog", { name: m.composer_dota2_add() });
    expect(within(dialog).getByText(m.composer_dota2_description())).toBeVisible();
    await user.click(await within(dialog).findByRole("button", { name: /Keeper of the Light/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Keeper of the Light")).toBeInTheDocument();
    expect(screen.getByText(m.composer_match_needs_body())).toBeInTheDocument();

    await write(user, "Blinded");
    await user.click(publishButton());
    await waitFor(() => expect(screen.queryByText("Keeper of the Light")).toBeNull());
    expect(sentTokens()).toEqual(["token-1", "token-2"]);
    expect(minted).toEqual(
      Array.from({ length: 2 }, () => ({
        url: "/api/v1/me/gaming-accounts/link-2/dota2-match-cards",
        body: JSON.stringify({ matchId: "8612345678" }),
      })),
    );
  });

  it("is not offered for a Steam account that has it off", async () => {
    accounts = [STEAM];
    await renderComposer();
    await screen.findByRole("button", { name: m.composer_steam_add() });
    expect(screen.queryByRole("button", { name: m.composer_dota2_add() })).toBeNull();
  });
});

describe("a Steam game in the composer", () => {
  const addGame = () => screen.findByRole("button", { name: m.composer_steam_add() });
  const mintGame = () =>
    Promise.resolve({
      token: `token-${minted.length}`,
      expiresAt: "2026-12-26T00:10:00.000Z",
      steamGameCard: steamGame(),
    });
  const sentGameTokens = () =>
    postRest.create.mock.calls.map(([{ body }]) => body["steamGameCardToken"]);

  async function chooseGame(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await addGame());
    const dialog = await screen.findByRole("dialog", { name: m.composer_steam_add() });
    const row = await within(dialog).findByRole("button", { name: /Half-Life/ });
    // The consent this choice is: in view, and read out with the row.
    expect(within(dialog).getByText(m.composer_steam_consent(), { exact: false })).toBeVisible();
    expect(within(dialog).getByRole("link", { name: m.legal_privacy_policy() })).toBeVisible();
    expect(row).toHaveAccessibleDescription(
      `${m.composer_steam_consent()} ${m.legal_privacy_policy()}`,
    );
    await user.click(row);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  it("is offered only to someone who linked a Steam account", async () => {
    await renderComposer();
    await addMatch();
    expect(screen.queryByRole("button", { name: m.composer_steam_add() })).toBeNull();
  });

  it("asks which account only when there are several, and lists its latest games", async () => {
    accounts = [STEAM, { ...STEAM, linkId: "link-3", displayName: "Alyx" }];
    await renderComposer();
    const user = userEvent.setup();
    await user.click(await addGame());
    const account = await screen.findByRole("combobox", { name: m.composer_steam_account() });
    await screen.findByRole("button", { name: /Half-Life/ });
    await user.click(account);
    await user.click(await screen.findByRole("option", { name: "Alyx" }));
    await waitFor(() => expect(asked).toHaveLength(2));
    for (const [index, linkId] of ["link-2", "link-3"].entries()) {
      expect(asked[index]).toContain(`linkId=${linkId}&sort=recent`);
    }
  });

  it("takes the place of a match, travels as a token, and is renewed once when refused", async () => {
    accounts = [RIOT, STEAM];
    postRest.create.mockRejectedValueOnce(refused("game", "STEAM_GAME_CARD_INVALID"));
    await renderComposer();
    const user = userEvent.setup();
    await chooseMatch(user);
    mint = mintGame;
    await chooseGame(user);
    expect(screen.queryByText("Wukong")).toBeNull();
    // A link would change the page behind the draft.
    expect(screen.queryByRole("link", { name: "Half-Life" })).toBeNull();
    expect(screen.getByText(m.composer_steam_needs_body())).toBeInTheDocument();

    await write(user, "Again");
    await user.click(publishButton());
    await waitFor(() => expect(screen.queryByText("Half-Life")).toBeNull());
    expect(sentGameTokens()).toEqual(["token-2", "token-3"]);
    expect(sentTokens()).toEqual([undefined, undefined]);
    expect(minted.slice(1)).toEqual(
      Array.from({ length: 2 }, () => ({
        url: "/api/v1/me/gaming-accounts/link-2/steam-game-cards",
        body: JSON.stringify({ appId: 70 }),
      })),
    );
  });
});
