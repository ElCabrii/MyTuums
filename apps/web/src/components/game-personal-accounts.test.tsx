import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import { createStore } from "jotai";
import type { GetOwnGameData200 } from "@/api/generated/model";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { removeGamingAccountAtom, updateGamingAccountAtom } from "@/atoms/gaming";
import { sessionAtom } from "@/atoms/session";
import { GamePage } from "@/components/game-page";
import { GamePersonalAccounts } from "@/components/game-personal-accounts";
import { isUserGamingKey, ownGameDataQueryOptions } from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeGamePageData } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";

type Item = GetOwnGameData200["items"][number];
type Store = ReturnType<typeof createStore>;

const item = (overrides: Partial<Item> = {}): Item => ({
  linkId: "link-1",
  provider: "steam",
  displayName: "Gordon",
  playtimeMinutes: 8_550,
  achievements: { unlocked: 12, total: 50 },
  ranks: [],
  faceit: null,
  ...overrides,
});

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});

const { queryKey } = ownGameDataQueryOptions("hades");
const region = () => screen.queryByRole("region", { name: m.game_accounts_title() });

/** Signed in from the first render, so a seeded answer is not fetched again. */
function renderAccounts(queryClient = createTestQueryClient()) {
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(
    <div>
      <p>Page</p>
      <GamePersonalAccounts slug="hades" />
    </div>,
    { queryClient, store, signedInAs: true },
  );
}

async function renderItems(...items: Item[]) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(queryKey, { status: "ok", items });
  await renderAccounts(queryClient);
  return screen.getAllByRole("listitem").map((row) => row.textContent);
}

describe("GamePersonalAccounts", () => {
  it("shows nothing while it loads", async () => {
    rest.mockReturnValue(new Promise(() => {}));
    await renderAccounts();
    await waitFor(() => expect(rest).toHaveBeenCalledOnce());
    expect(screen.getByText("Page").parentElement).toHaveTextContent(/^Page$/);
  });

  it.each<[string, GetOwnGameData200]>([
    ["during an outage", { status: "unavailable", items: [] }],
    ["when no account has the game", { status: "ok", items: [] }],
  ])("shows nothing %s", async (_case, answer) => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(queryKey, answer);
    await renderAccounts(queryClient);
    expect(screen.getByText("Page").parentElement).toHaveTextContent(/^Page$/);
  });

  it("shows nothing when the request fails", async () => {
    const queryClient = createTestQueryClient();
    await queryFixtures(queryClient).query.error(queryKey, new Error("offline"));
    rest.mockRejectedValue(new Error("offline"));
    await renderAccounts(queryClient);
    expect(screen.getByText("Page").parentElement).toHaveTextContent(/^Page$/);
  });

  it("leaves the name out for a provider's only account", async () => {
    const playtime = m.steam_summary_playtime({ time: "142.5 hr" });
    const achievements = m.steam_achievements_other({ unlocked: "12", total: "50" });
    expect(await renderItems(item())).toEqual([`Steam${playtime}${achievements}`]);
    expect(region()).toBeInTheDocument();
  });

  it("names each account of a provider that has several", async () => {
    const rows = await renderItems(item(), item({ linkId: "link-2", displayName: "Alyx" }));
    expect(rows).toEqual([expect.stringMatching(/^Gordon/), expect.stringMatching(/^Alyx/)]);
    // The provider is said once, in the heading.
    const title = m.game_accounts_title_provider({ provider: "Steam" });
    expect(screen.getByRole("region", { name: title })).toBeInTheDocument();
    expect(screen.getByText("Alyx").tagName).toBe("BDI");
  });

  it("says that the game is in the library when Steam gives no play time and no counts", async () => {
    // Steam answers 0 for a play time it hides, so this must not read "Never played".
    expect(await renderItems(item({ playtimeMinutes: 0, achievements: null }))).toEqual([
      `Steam${m.game_accounts_in_library()}`,
    ]);
  });

  const faceitItem = (faceit: Item["faceit"]) =>
    item({
      linkId: "link-2",
      provider: "faceit",
      displayName: "gordon_cs",
      playtimeMinutes: null,
      achievements: null,
      faceit,
    });
  const lifetime = { matches: 1_912, winRatePercent: 53, headshotPercent: 46, kdRatio: 1.12 };

  it("shows a FACEIT level beside the Steam numbers", async () => {
    const rows = await renderItems(
      item({ achievements: null }),
      faceitItem({ level: 8, elo: 1_642, region: "EU", lifetime }),
    );
    expect(rows).toEqual([
      `Steam${m.steam_summary_playtime({ time: "142.5 hr" })}`,
      `FACEIT${m.faceit_level({ level: 8 })}1,642 Elo`,
    ]);
  });

  it("counts the matches of somebody who only plays on FACEIT, and says no play time", async () => {
    expect(
      await renderItems(faceitItem({ level: null, elo: null, region: null, lifetime })),
    ).toEqual([`FACEIT${m.faceit_stat_matches()} 1,912`]);
  });

  it("goes stale with every change to a link, a new one included", () => {
    expect(isUserGamingKey(queryKey)).toBe(true);
  });

  it.each<[string, (store: Store) => Promise<void>]>([
    [
      "achievements are turned off",
      async (store) => {
        await store
          .get(updateGamingAccountAtom)
          .mutateAsync({ linkId: "link-1", settings: { syncAchievements: false } });
      },
    ],
    [
      "the account is unlinked",
      async (store) => {
        await store.get(removeGamingAccountAtom).mutateAsync({ linkId: "link-1" });
      },
    ],
  ])("drops the old numbers when %s, even if the new ones never come", async (_case, change) => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(queryKey, { status: "ok", items: [item()] });
    const { store } = await renderAccounts(queryClient);
    expect(region()).toBeInTheDocument();
    rest.mockImplementation((_url, { method }) =>
      method === "GET"
        ? Promise.reject(new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "down" }))
        : Promise.resolve({ removed: true }),
    );

    await act(() => change(store));
    await waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchFailureCount).toBe(1));
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    await waitFor(() => expect(region()).not.toBeInTheDocument());
    // Reset and invalidation share one request.
    expect(rest.mock.calls.filter(([, { method }]) => method === "GET")).toHaveLength(1);
  });
});

describe("the game's page", () => {
  const seeded = () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).game.page("hades", makeGamePageData({ name: "Hades" }));
    return queryClient;
  };

  it("adds the viewer's accounts once they are there", async () => {
    rest.mockResolvedValue({ status: "ok", items: [item()] });
    await renderWithProviders(<GamePage slug="hades" />, {
      queryClient: seeded(),
      signedInAs: true,
    });
    const accounts = await screen.findByRole("region", { name: m.game_accounts_title() });
    expect(within(accounts).getByRole("listitem")).toHaveTextContent(/^Steam/);
  });

  it("asks for nothing and shows nothing to a signed-out reader", async () => {
    rest.mockResolvedValue({ status: "ok", items: [item()] });
    await renderWithProviders(<GamePage slug="hades" />, { queryClient: seeded() });
    expect(await screen.findByText(m.game_favorite_signed_out())).toBeInTheDocument();
    expect(region()).toBeNull();
    expect(rest.mock.calls.filter(([url]) => url.includes("gaming-accounts"))).toEqual([]);
  });
});
