import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import type { GetFollowedGamePlayers200, GetOwnGameData200 } from "@/api/generated/model";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { toggleFollowAtomFamily } from "@/atoms/follow";
import { blockAtom, unblockAtom } from "@/atoms/moderation";
import { sessionAtom } from "@/atoms/session";
import { GameFollowedPlayers } from "@/components/game-followed-players";
import { GamePage } from "@/components/game-page";
import {
  followedGamePlayersQueryOptions,
  ownGameDataQueryOptions,
  profileQueryKey,
} from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeGamePageData, makeProfile } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";

type Player = GetFollowedGamePlayers200["items"][number];
type Store = ReturnType<typeof createStore>;

const player = (id: string, overrides: Partial<Player> = {}): Player => ({
  user: { id, name: `Name ${id}`, username: id, displayUsername: id, image: null },
  playtimeMinutes: 8_550,
  achievements: { unlocked: 12, total: 50 },
  ...overrides,
});
const page = (items: Player[], rest: Partial<GetFollowedGamePlayers200> = {}) => ({
  status: "ok" as const,
  items,
  total: items.length,
  totalIsCapped: false,
  ...rest,
});

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});

const { queryKey } = followedGamePlayersQueryOptions("hades");
const ownKey = ownGameDataQueryOptions("hades").queryKey;
const region = () => screen.queryByRole("region", { name: m.game_following_title() });
const rows = () => screen.queryAllByRole("listitem").map((row) => row.textContent);

/** Signed in from the first render, so a seeded answer is not fetched again. */
function renderPlayers(answer?: GetFollowedGamePlayers200, queryClient = createTestQueryClient()) {
  if (answer) queryClient.setQueryData(queryKey, answer);
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<GameFollowedPlayers slug="hades" />, {
    queryClient,
    store,
    signedInAs: true,
  });
}

/** With the viewer's own accounts already answered. */
function settledClient() {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(ownKey, { status: "ok", items: [] });
  return queryClient;
}

describe("GameFollowedPlayers", () => {
  it("shows nothing while it loads", async () => {
    rest.mockReturnValue(new Promise(() => {}));
    await renderPlayers(undefined, settledClient());
    await waitFor(() => expect(rest).toHaveBeenCalledOnce());
    expect(region()).toBeNull();
  });

  it.each<[string, GetFollowedGamePlayers200]>([
    ["during an outage", page([], { status: "unavailable" })],
    ["when nobody has the game", page([])],
  ])("shows nothing %s", async (_case, answer) => {
    await renderPlayers(answer, settledClient());
    expect(region()).toBeNull();
  });

  it("waits for the viewer's own accounts, which come above it on a phone", async () => {
    let answerOwn: (answer: GetOwnGameData200) => void = () => {};
    rest.mockReturnValue(new Promise((resolve) => (answerOwn = resolve)));
    await renderPlayers(page([player("ada")]));
    await waitFor(() => expect(rest).toHaveBeenCalledOnce());
    expect(region()).toBeNull();
    act(() => answerOwn({ status: "unavailable", items: [] }));
    await waitFor(() => expect(region()).toBeInTheDocument());
  });

  it("names each person once, in one link, with what they have", async () => {
    await renderPlayers(
      page([
        player("ada"),
        // Steam answers 0 for a play time it hides, so this must not read "Never played".
        player("bo", { playtimeMinutes: 0, achievements: null }),
      ]),
      settledClient(),
    );
    const playtime = m.steam_summary_playtime({ time: "142.5 hr" });
    const achievements = m.steam_achievements_other({ unlocked: "12", total: "50" });
    expect(rows()).toEqual([
      expect.stringContaining(`Name ada@ada${playtime}${achievements}`),
      expect.stringContaining(`Name bo@bo${m.game_following_in_library()}`),
    ]);
    const [first] = screen.getAllByRole("listitem");
    expect(within(first).getByRole("link")).toHaveAttribute("href", "/@ada");
    expect(screen.queryByText(/ more$/)).toBeNull();
  });

  it.each([
    [2, false, m.game_following_more_one({ count: "1" })],
    [13, false, m.game_following_more_other({ count: "12" })],
    [200, true, m.game_following_more_other({ count: "199+" })],
  ])("counts the others of %i, capped: %s", async (total, totalIsCapped, text) => {
    await renderPlayers(page([player("ada")], { total, totalIsCapped }), settledClient());
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it.each<[string, (store: Store) => Promise<void> | void]>([
    ["unfollowing", (store) => store.set(toggleFollowAtomFamily("ada"))],
    [
      "blocking",
      async (store) => {
        await store.get(blockAtom).mutateAsync({ userId: "ada" });
      },
    ],
  ])(
    "drops the person at once after %s them, even if the new list never comes",
    async (_case, change) => {
      const queryClient = settledClient();
      // The follow button reads the direction of the click from here.
      queryClient.setQueryData(profileQueryKey("ada"), { id: "ada", viewerIsFollowing: true });
      const { store } = await renderPlayers(
        page([player("ada"), player("bo")], { total: 14 }),
        queryClient,
      );
      expect(rows()).toHaveLength(2);
      rest.mockImplementation((_url, { method }) =>
        method === "GET"
          ? Promise.reject(new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "down" }))
          : Promise.resolve({ userId: "ada", followerCount: 0, viewerIsFollowing: false }),
      );

      await act(async () => change(store));
      await waitFor(() => expect(rows()).toEqual([expect.stringContaining("@bo")]));
      expect(screen.getByText(m.game_following_more_other({ count: "12" }))).toBeInTheDocument();
      await waitFor(() =>
        expect(queryClient.getQueryState(queryKey)?.fetchFailureCount).toBeGreaterThan(0),
      );
      expect(rows()).toEqual([expect.stringContaining("@bo")]);
    },
  );

  it.each<[string, (store: Store) => Promise<void> | void]>([
    ["following", (store) => store.set(toggleFollowAtomFamily("ada"))],
    [
      "unblocking",
      async (store) => {
        await store.get(unblockAtom).mutateAsync({ userId: "ada" });
      },
    ],
  ])("asks again after %s somebody", async (_case, change) => {
    const { store } = await renderPlayers(page([player("bo")]), settledClient());
    rest.mockImplementation((url, { method }) =>
      Promise.resolve(
        method === "GET" && url.includes("/me/following/games/")
          ? page([player("bo"), player("ada")])
          : { userId: "ada", followerCount: 1, viewerIsFollowing: true },
      ),
    );
    await act(async () => change(store));
    await waitFor(() => expect(rows()).toHaveLength(2));
  });
});

describe("the game's page", () => {
  const seeded = () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).game.page("hades", makeGamePageData({ name: "Hades" }));
    return queryClient;
  };
  beforeEach(() => {
    rest.mockImplementation((url) =>
      Promise.resolve(
        url.includes("/me/following/games/") ? page([player("ada")]) : { status: "ok", items: [] },
      ),
    );
  });

  it("adds the people the viewer follows once they are there", async () => {
    await renderWithProviders(<GamePage slug="hades" />, {
      queryClient: seeded(),
      signedInAs: true,
    });
    const section = await screen.findByRole("region", { name: m.game_following_title() });
    expect(within(section).getByRole("listitem")).toHaveTextContent("@ada");
  });

  it.each([
    ["the section's heading", ["ada", "bo"], m.game_following_title()],
    ["the game's name when the list is empty", ["ada"], "Hades"],
  ])(
    "moves the focus of a row unfollowed from its hover card to %s",
    async (_case, ids, focusedHeading) => {
      const user = userEvent.setup();
      const queryClient = seeded();
      queryFixtures(queryClient).profile.data(
        "ada",
        makeProfile({ id: "ada", username: "ada", viewerIsFollowing: true }),
      );
      let following = ids;
      rest.mockImplementation((url, { method }) => {
        if (method === "DELETE") {
          following = ids.filter((id) => id !== "ada");
          return Promise.resolve({ userId: "ada", followerCount: 0, viewerIsFollowing: false });
        }
        return Promise.resolve(
          url.includes("/me/following/games/")
            ? page(following.map((id) => player(id)))
            : { status: "ok", items: [] },
        );
      });
      await renderWithProviders(<GamePage slug="hades" />, { queryClient, signedInAs: true });

      await user.hover(await screen.findByRole("link", { name: /@ada/ }));
      const unfollow = await screen.findByRole("button", { name: m.follow_action() });
      await user.click(unfollow);
      await waitFor(() => expect(screen.queryByText("@ada")).toBeNull());
      expect(unfollow).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: focusedHeading })).toHaveFocus();
    },
  );

  it("asks for nothing and shows nothing to a signed-out reader", async () => {
    await renderWithProviders(<GamePage slug="hades" />, { queryClient: seeded() });
    expect(await screen.findByText(m.game_favorite_signed_out())).toBeInTheDocument();
    expect(region()).toBeNull();
    expect(rest.mock.calls.filter(([url]) => url.includes("/me/"))).toEqual([]);
  });
});
