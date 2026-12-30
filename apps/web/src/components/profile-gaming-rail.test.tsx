import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import type { GetUserGaming200 } from "@/api/generated/model";
import { installTestRestFetch } from "@/api/rest-client";
import { sessionAtom } from "@/atoms/session";
import { ProfileLayout } from "@/components/profile-layout";
import { RIOT_DISCLAIMER } from "@/components/riot-disclaimer";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeProfile } from "@/test/factories";
import { lolMatch, tftMatch } from "@/test/match-fixtures";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";

type Account = GetUserGaming200["accounts"][number];

const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
const account = (overrides: Partial<Account> = {}): Account => ({
  linkId: "link-1",
  provider: "steam",
  displayName: "Gordon",
  showsLibrary: true,
  showsMatches: false,
  showsRatings: false,
  chess: null,
  games: [],
  steam: { gameCount: 2, totalPlaytimeMinutes: 600, achievementsUnlocked: null },
  sync: synced,
  ...overrides,
});

/** The address of the profile with the first account's library open. */
const OPEN = "/@alex?library=link-1";

const rest = vi.fn<(url: string) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  riotAnswers = {};
  installTestRestFetch(rest);
});
const requests = (part: string) =>
  rest.mock.calls.map(([url]) => url).filter((url) => url.includes(part));

type Answer = GetUserGaming200 | "failed" | "pending";
let gamingAnswer: Answer;
/** What the Riot routes answer, by the end of their path; anything else gets an empty page. */
interface RiotAnswers {
  matches?: object | ((search: URLSearchParams) => object);
  "shared-matches"?: object;
  "gaming-accounts"?: object;
}
let riotAnswers: RiotAnswers = {};

/** The whole profile, so that each test also covers where the rail sits and what it must not break. */
async function renderProfile(
  gaming: Answer,
  profile: Partial<Parameters<typeof makeProfile>[0]> = {},
  initialPath = "/@alex",
) {
  gamingAnswer = gaming;
  rest.mockImplementation((url) => {
    if (url.includes("/steam-library")) {
      return Promise.resolve({
        items: [
          {
            appId: 1,
            name: `Game of ${new URL(url, "http://test.local").searchParams.get("linkId") ?? ""}`,
            playtimeMinutes: 90,
            playtime2wMinutes: 0,
            lastPlayedAt: null,
            achievements: null,
            game: null,
          },
        ],
        nextCursor: null,
        sync: synced,
      });
    }
    if (url.endsWith("/users/bob/gaming")) return Promise.resolve({ status: "ok", accounts: [] });
    if (!url.endsWith("/gaming")) {
      const { pathname, searchParams } = new URL(url, "http://test.local");
      const route = (["matches", "shared-matches", "gaming-accounts"] as const).find((end) =>
        pathname.endsWith(`/${end}`),
      );
      const answer = route && riotAnswers[route];
      return Promise.resolve(
        (answer instanceof Function ? answer(searchParams) : answer) ?? {
          items: [],
          nextCursor: null,
        },
      );
    }
    if (gamingAnswer === "pending") return new Promise(() => {});
    if (gamingAnswer === "failed") return Promise.reject(new Error("down"));
    return Promise.resolve(gamingAnswer);
  });
  const queryClient = createTestQueryClient();
  queryFixtures(queryClient).profile.data(
    "alex",
    makeProfile({ id: "user-2", username: "alex", name: "Alex Mercer", ...profile }),
  );
  queryFixtures(queryClient).profile.data("bob", makeProfile({ id: "user-3", username: "bob" }));
  const session = signedInSession({ id: "viewer-1" });
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<ProfileLayout />, {
    queryClient,
    store,
    initialPath,
    signedInAs: { id: "viewer-1" },
  });
}
type Rendered = Awaited<ReturnType<typeof renderProfile>>;

/** What returning to the browser tab does: asks again, and gets this answer. */
async function refetchGaming({ queryClient }: Rendered, answer: Answer) {
  gamingAnswer = answer;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/v1/users/alex/gaming"] }));
}
const findRail = () => screen.findByRole("region", { name: m.profile_gaming_title() });

describe("ProfileGamingRail", () => {
  it("leaves the play time out of the Steam summary when Steam gives 0, as it does when it hides it", async () => {
    await renderProfile({
      status: "ok",
      accounts: [
        account({ steam: { gameCount: 2, totalPlaytimeMinutes: 0, achievementsUnlocked: 3 } }),
      ],
    });
    const rail = await findRail();
    const summary = [
      m.steam_summary_games_other({ count: "2" }),
      m.steam_summary_achievements_other({ count: "3" }),
    ].join(", ");
    expect(within(rail).getByText(summary)).toBeInTheDocument();
  });

  it("opens the library of the account that was chosen, and gives the focus back", async () => {
    await renderProfile({
      status: "ok",
      accounts: [account(), account({ linkId: "link-2", displayName: "Alyx" })],
    });
    const rail = await findRail();
    expect(rail.closest("aside")).not.toBeNull();
    expect(within(rail).getByRole("button", { name: /Gordon/ })).toBeInTheDocument();
    // The library is asked for once someone opens it.
    expect(requests("/steam-library")).toEqual([]);

    const user = userEvent.setup();
    const card = within(rail).getByRole("button", { name: /Alyx/ });
    await user.click(card);
    const dialog = await screen.findByRole("dialog", { name: "Alyx" });
    expect(await within(dialog).findByText("Game of link-2")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(card).toHaveFocus();
  });

  it.each([
    [
      "an outage",
      { status: "unavailable", accounts: [account({ steam: null, sync: null })] },
      m.profile_gaming_unavailable,
    ],
    [
      "a private Steam library",
      { status: "ok", accounts: [account({ sync: { ...synced, status: "provider_private" } })] },
      m.steam_private_other,
    ],
    [
      "a library the owner hides",
      { status: "ok", accounts: [account({ showsLibrary: false, steam: null, sync: null })] },
      m.steam_not_shared,
    ],
    [
      "a first sync",
      { status: "ok", accounts: [account({ steam: null, sync: { ...synced, status: "queued" } })] },
      m.steam_syncing,
    ],
    [
      "a failed first sync",
      { status: "ok", accounts: [account({ steam: null, sync: { ...synced, status: "failed" } })] },
      m.steam_sync_failed,
    ],
  ] satisfies [string, GetUserGaming200, () => string][])(
    "names the account and explains %s, with no library to open",
    async (_name, gaming, message) => {
      await renderProfile(gaming);
      const rail = await findRail();
      expect(within(rail).getByText("Gordon")).toBeInTheDocument();
      expect(within(rail).getByText(message())).toBeInTheDocument();
      expect(within(rail).queryByRole("button")).toBeNull();
    },
  );

  it("keeps an earlier copy open to browse while the next sync fails", async () => {
    await renderProfile({
      status: "ok",
      accounts: [account({ sync: { ...synced, status: "failed" } })],
    });
    expect(within(await findRail()).getByRole("button", { name: /Gordon/ })).toBeInTheDocument();
  });

  it.each([
    ["still loading", "pending"],
    ["failing", "failed"],
    ["empty", { status: "ok", accounts: [] }],
  ] satisfies [string, Parameters<typeof renderProfile>[0]][])(
    "stays away, and the profile stays up, while the accounts are %s",
    async (_name, gaming) => {
      await renderProfile(gaming);
      await waitFor(() => expect(requests("/gaming")).toEqual(["/api/v1/users/alex/gaming"]));
      expect(await screen.findByText(m.profile_favorite_games())).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Alex Mercer" })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: m.profile_gaming_title() })).toBeNull();
    },
  );

  it("leaves out an account whose provider has no card, and stays away when no other is left", async () => {
    const unknown = account({
      linkId: "link-2",
      // SAFETY: what a newer server could answer, which today's types cannot say.
      provider: "faceit" as never,
      displayName: "gordon_aims",
      showsLibrary: false,
      steam: null,
      sync: null,
    });
    const rendered = await renderProfile({ status: "ok", accounts: [unknown, account()] });
    const rail = await findRail();
    expect(within(rail).getAllByRole("listitem")).toHaveLength(1);
    expect(within(rail).getByText("Gordon")).toBeInTheDocument();
    expect(screen.queryByText("gordon_aims")).not.toBeInTheDocument();

    await refetchGaming(rendered, { status: "unavailable", accounts: [unknown] });
    await waitFor(() => expect(rail).not.toBeInTheDocument());
    expect(screen.queryByText(m.profile_gaming_title())).not.toBeInTheDocument();
  });

  it("asks nothing about a private profile the viewer does not follow", async () => {
    await renderProfile(
      { status: "ok", accounts: [account()] },
      { isPrivate: true, viewerIsFollowing: false },
    );
    expect(await screen.findByRole("heading", { name: "Alex Mercer" })).toBeInTheDocument();
    expect(requests("/gaming")).toEqual([]);
  });

  it.each([
    [
      "out of reach",
      { status: "unavailable", accounts: [account({ steam: null, sync: null })] },
      m.profile_gaming_unavailable,
    ],
    [
      "private",
      { status: "ok", accounts: [account({ sync: { ...synced, status: "provider_private" } })] },
      m.steam_private_other,
    ],
  ] satisfies [string, GetUserGaming200, () => string][])(
    "keeps an open library, its search and the focus when a refresh finds Steam %s",
    async (_name, answer, message) => {
      const rendered = await renderProfile({ status: "ok", accounts: [account()] });
      const user = userEvent.setup();
      await user.click(within(await findRail()).getByRole("button", { name: /Gordon/ }));
      const dialog = await screen.findByRole("dialog", { name: "Gordon" });
      await waitFor(() => expect(dialog).toHaveFocus());
      const search = await within(dialog).findByRole("searchbox");
      await user.type(search, "half");

      await refetchGaming(rendered, answer);
      expect(await screen.findByText(message())).toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Gordon" })).toBe(dialog);
      expect(dialog).toHaveTextContent(m.steam_summary_games_other({ count: "2" }));
      expect(search).toHaveValue("half");
      expect(search).toHaveFocus();

      // The card is no longer a button, and still takes the focus back.
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect((await findRail()).contains(document.activeElement)).toBe(true);
    },
  );

  it.each([null, 0])(
    "sorts an open library by play time again when its achievements go from 812 to %s",
    async (achievementsUnlocked) => {
      const counts = (unlocked: number | null) => ({
        gameCount: 2,
        totalPlaytimeMinutes: 600,
        achievementsUnlocked: unlocked,
      });
      const rendered = await renderProfile(
        { status: "ok", accounts: [account({ steam: counts(812) })] },
        {},
        OPEN,
      );
      const user = userEvent.setup();
      const dialog = await screen.findByRole("dialog", { name: "Gordon" });
      const unlocked = m.steam_summary_achievements_other({ count: "812" });
      expect(dialog).toHaveTextContent(unlocked);
      const sort = await within(dialog).findByRole("button", {
        name: m.steam_sort_achievements(),
      });
      await user.click(sort);
      await waitFor(() => expect(requests("/steam-library").at(-1)).toContain("sort=achievements"));

      await refetchGaming(rendered, {
        status: "ok",
        accounts: [account({ steam: counts(achievementsUnlocked) })],
      });
      await waitFor(() => expect(sort).not.toBeInTheDocument());
      expect(within(dialog).getByRole("button", { name: m.steam_sort_playtime() })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(await within(dialog).findByText("Game of link-1")).toBeInTheDocument();
      // Neither the card nor the dialog's heading says "0 achievements".
      expect(document.body).not.toHaveTextContent(/achievement/i);
    },
  );

  it("keeps an open library sorted by achievements, and its pages, through an outage", async () => {
    const steam = { gameCount: 2, totalPlaytimeMinutes: 600, achievementsUnlocked: 812 };
    const rendered = await renderProfile(
      { status: "ok", accounts: [account({ steam })] },
      {},
      OPEN,
    );
    const dialog = await screen.findByRole("dialog", { name: "Gordon" });
    const sort = await within(dialog).findByRole("button", { name: m.steam_sort_achievements() });
    await userEvent.setup().click(sort);
    await waitFor(() => expect(requests("/steam-library").at(-1)).toContain("sort=achievements"));
    expect(await within(dialog).findByText("Game of link-1")).toBeInTheDocument();
    const asked = requests("/steam-library").length;

    await refetchGaming(rendered, {
      status: "unavailable",
      accounts: [account({ steam: null, sync: null })],
    });
    expect(await screen.findByText(m.profile_gaming_unavailable())).toBeInTheDocument();
    expect(sort).toBeInTheDocument();
    expect(sort).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText("Game of link-1")).toBeInTheDocument();
    expect(requests("/steam-library")).toHaveLength(asked);
  });

  it("closes an open library that its owner stops sharing", async () => {
    const rendered = await renderProfile({ status: "ok", accounts: [account()] }, {}, OPEN);
    await screen.findByRole("dialog", { name: "Gordon" });
    await refetchGaming(rendered, {
      status: "ok",
      accounts: [account({ showsLibrary: false, steam: null, sync: null })],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens from its address, and closing leaves the rest of the address alone", async () => {
    const { router } = await renderProfile(
      { status: "ok", accounts: [account()] },
      {},
      `${OPEN}&filter=reply`,
    );
    await screen.findByRole("dialog", { name: "Gordon" });
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(router.state.location.search).toEqual({ filter: "reply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(await findRail()).getByRole("button", { name: /Gordon/ })).toHaveFocus();
  });

  it("closes for another profile, frees its page, and opens again on Back", async () => {
    const { router } = await renderProfile({ status: "ok", accounts: [account()] });
    await userEvent.setup().click(within(await findRail()).getByRole("button", { name: /Gordon/ }));
    await screen.findByRole("dialog", { name: "Gordon" });
    expect(router.state.location.search).toEqual({ library: "link-1" });

    await act(() => router.navigate({ to: "/@{$username}", params: { username: "bob" } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.search).toEqual({});
    await waitFor(() => expect(document.documentElement.style.overflow).not.toBe("hidden"));
    expect(document.body.style.overflow).not.toBe("hidden");

    act(() => router.history.back());
    expect(await screen.findByRole("dialog", { name: "Gordon" })).toBeInTheDocument();
  });

  it.each([
    ["an account the profile does not show", { status: "ok", accounts: [account()] }, "link-9"],
    [
      "an account without its data",
      { status: "unavailable", accounts: [account({ steam: null, sync: null })] },
      "link-1",
    ],
  ] satisfies [string, GetUserGaming200, string][])(
    "opens nothing for the address of %s, not even after a refresh",
    async (_name, gaming, linkId) => {
      const rendered = await renderProfile(gaming, {}, `/@alex?library=${linkId}`);
      await findRail();
      expect(screen.queryByRole("dialog")).toBeNull();
      await refetchGaming(rendered, { status: "ok", accounts: [account()] });
      expect(await screen.findByRole("button", { name: /Gordon/ })).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );
});

describe("RiotAccountCard", () => {
  const game = (overrides: Partial<Account["games"][number]> = {}): Account["games"][number] => ({
    game: "lol",
    region: "euw",
    publicPath: null,
    sync: synced,
    ...overrides,
  });
  const riot = (overrides: Partial<Account> = {}) =>
    account({
      provider: "riot",
      displayName: "Faker#KR1",
      showsLibrary: false,
      showsMatches: true,
      steam: null,
      sync: null,
      games: [game()],
      ...overrides,
    });
  const outage: GetUserGaming200 = { status: "unavailable", accounts: [riot({ games: [] })] };
  const page = (...cards: ReturnType<typeof lolMatch>[]) => ({
    status: "ok",
    items: cards.map((card) => ({ linkId: "link-1", card })),
    nextCursor: null,
  });
  const viewMatches = () => screen.findByRole("button", { name: m.riot_view_matches() });

  it("opens the matches from the card and gives the focus and the address back", async () => {
    riotAnswers.matches = page(lolMatch(), tftMatch());
    const { router } = await renderProfile({
      status: "ok",
      accounts: [
        riot({ games: [game({ publicPath: "/lol/euw/Faker-KR1" }), game({ game: "tft" })] }),
      ],
    });
    expect(
      await screen.findByRole("link", {
        name: m.riot_stats_link({ game: "LoL EUW", site: "preview-stats.mytuums.com" }),
      }),
    ).toHaveAttribute("href", "https://preview-stats.mytuums.com/lol/euw/Faker-KR1");
    expect(screen.getByText("TFT EUW").closest("a")).toBeNull();

    const user = userEvent.setup();
    await user.click(await viewMatches());
    const dialog = await screen.findByRole("dialog", { name: "Faker#KR1" });
    expect(await within(dialog).findByText("Wukong")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Ionia/)).toBeNull();
    expect(within(dialog).getAllByText(RIOT_DISCLAIMER)).toHaveLength(1);
    // The viewer linked no Riot account, so there is nobody to compare with.
    expect(within(dialog).queryByRole("tab")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "TFT" }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ matches: "link-1", matchesGame: "tft" }),
    );
    expect(requests("/matches").at(-1)).toBe("/api/v1/users/alex/matches?linkId=link-1&game=tft");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(await viewMatches()).toHaveFocus();
  });

  it("opens each of two accounts with its own matches", async () => {
    riotAnswers.matches = (search: URLSearchParams) =>
      page(
        search.get("linkId") === "link-2"
          ? lolMatch({ unit: { id: "Ahri", name: "Ahri", iconKey: null } })
          : lolMatch(),
      );
    await renderProfile({
      status: "ok",
      accounts: [riot(), riot({ linkId: "link-2", displayName: "Smurf#EUW" })],
    });
    const user = userEvent.setup();
    for (const [index, name, own, other] of [
      [0, "Faker#KR1", "Wukong", "Ahri"],
      [1, "Smurf#EUW", "Ahri", "Wukong"],
    ] as const) {
      const triggers = await screen.findAllByRole("button", { name: m.riot_view_matches() });
      await user.click(triggers[index]);
      const dialog = await screen.findByRole("dialog", { name });
      expect(await within(dialog).findByText(own)).toBeInTheDocument();
      expect(within(dialog).queryByText(other)).toBeNull();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    expect(requests("/matches")).toEqual([
      "/api/v1/users/alex/matches?linkId=link-1",
      "/api/v1/users/alex/matches?linkId=link-2",
    ]);
  });

  it.each([
    ["hidden matches", riot({ showsMatches: false }), m.riot_not_shared],
    ["a first sync", riot({ games: [] }), m.riot_syncing],
    [
      "a failed first sync",
      riot({ games: [game({ sync: { ...synced, status: "failed" } })] }),
      m.riot_sync_failed,
    ],
  ] satisfies [string, Account, () => string][])(
    "explains %s, with nothing to open",
    async (_name, shown, message) => {
      await renderProfile({ status: "ok", accounts: [shown] }, {}, "/@alex?matches=link-1");
      const rail = await findRail();
      expect(within(rail).getByText(message())).toBeInTheDocument();
      expect(within(rail).queryByRole("button")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("keeps the dialog, its pages and its cursor through an outage, and goes on from there", async () => {
    riotAnswers.matches = { ...page(lolMatch()), nextCursor: "second" };
    const rendered = await renderProfile({ status: "ok", accounts: [riot()] });
    const user = userEvent.setup();
    await user.click(await viewMatches());
    const dialog = await screen.findByRole("dialog", { name: "Faker#KR1" });
    const more = await within(dialog).findByRole("button", { name: m.common_load_more() });

    riotAnswers.matches = { status: "unavailable", items: [], nextCursor: null };
    await refetchGaming(rendered, outage);
    expect(await screen.findByText(m.profile_gaming_unavailable())).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Faker#KR1" })).toBe(dialog);
    await user.click(more);
    expect(await within(dialog).findByText(m.gaming_error_unavailable())).toBeInTheDocument();
    expect(within(dialog).getByText("Wukong")).toBeInTheDocument();

    riotAnswers.matches = page(
      lolMatch({ matchId: "EUW1_9", unit: { id: "Ahri", name: "Ahri", iconKey: null } }),
    );
    await user.click(within(dialog).getByRole("button", { name: m.common_try_again() }));
    expect(await within(dialog).findByText("Ahri")).toBeInTheDocument();
    expect(within(dialog).getByText("Wukong")).toBeInTheDocument();
    expect(requests("/matches").slice(-2)).toEqual([
      "/api/v1/users/alex/matches?linkId=link-1&cursor=second",
      "/api/v1/users/alex/matches?linkId=link-1&cursor=second",
    ]);

    // The trigger is gone with the data; the card still takes the focus back.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await findRail()).contains(document.activeElement)).toBe(true);
  });

  const ownRiotLink = { items: [{ linkId: "mine", provider: "riot", displayName: "Me#EUW" }] };

  it("compares with a viewer who linked Riot too", async () => {
    riotAnswers["gaming-accounts"] = ownRiotLink;
    riotAnswers["shared-matches"] = {
      status: "ok",
      items: [
        {
          matchId: "EUW1_1",
          game: "lol",
          startedAt: lolMatch().startedAt,
          sameTeam: false,
          viewerCard: lolMatch({ result: "loss" }),
          targetCard: lolMatch(),
        },
      ],
      nextCursor: null,
      total: 1000,
      totalIsCapped: true,
    };
    const { router } = await renderProfile({ status: "ok", accounts: [riot()] });
    const user = userEvent.setup();
    await user.click(await viewMatches());
    await user.click(await screen.findByRole("tab", { name: m.riot_tab_shared() }));
    const dialog = screen.getByRole("dialog", { name: "Faker#KR1" });
    expect(
      await within(dialog).findByText(m.riot_shared_total_other({ count: "1,000+" })),
    ).toBeInTheDocument();
    for (const text of [
      m.messages_you(),
      "@alex",
      m.match_win(),
      m.match_loss(),
      m.riot_opponents(),
    ])
      expect(within(dialog).getByText(text)).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ matches: "link-1", matchesTab: "shared" });
  });

  it("compares nobody with themselves", async () => {
    riotAnswers["gaming-accounts"] = ownRiotLink;
    riotAnswers.matches = page(lolMatch());
    await renderProfile(
      { status: "ok", accounts: [riot()] },
      { id: "viewer-1" },
      "/@alex?matches=link-1&matchesTab=shared",
    );
    const dialog = await screen.findByRole("dialog", { name: "Faker#KR1" });
    expect(await within(dialog).findByText("Wukong")).toBeInTheDocument();
    expect(within(dialog).queryByRole("tab")).toBeNull();
    expect(requests("/shared-matches")).toEqual([]);
  });
});

describe("ChessAccountCard", () => {
  type Chess = NonNullable<Account["chess"]>;
  const chess: Chess = {
    title: "GM",
    league: "Crystal",
    rapid: { current: 1512, best: 1600, wins: 1204, losses: 20, draws: 10 },
    blitz: { current: 1430, best: null, wins: 3, losses: 2, draws: 1 },
    bullet: null,
    daily: null,
    puzzleHighest: 2100,
    puzzleRushBest: 31,
  };
  const unrated: Chess = { ...chess, rapid: null, blitz: null };
  const chessSync = { ...synced, lastSyncedAt: new Date(Date.now() - 3 * 3_600_000).toISOString() };
  const player = (overrides: Partial<Account> = {}) =>
    account({
      provider: "chesscom",
      displayName: "gordon_plays",
      showsLibrary: false,
      showsRatings: true,
      steam: null,
      chess,
      sync: chessSync,
      ...overrides,
    });
  const noData = { chess: null, sync: null };
  const findCard = async () =>
    within(await findRail()).findByRole("button", { name: /gordon_plays/ });

  it("shows the current ratings, opens them all from the card, and gives the focus and the address back", async () => {
    const { router } = await renderProfile({ status: "ok", accounts: [player()] });
    const card = await findCard();
    expect(card).toHaveTextContent(/^GM ?gordon_plays/);
    expect(card).toHaveTextContent(`${m.chess_mode_rapid()} 1512`);
    expect(card).toHaveTextContent(`${m.chess_mode_blitz()} 1430`);
    expect(card).not.toHaveTextContent(m.chess_mode_bullet());
    expect(card).toHaveTextContent(m.chess_synced({ time: "3 hours ago" }));

    const user = userEvent.setup();
    await user.click(card);
    const dialog = await screen.findByRole("dialog", { name: "GM gordon_plays" });
    expect(router.state.location.search).toEqual({ ratings: "link-1" });
    const table = within(dialog).getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual([
      m.chess_col_mode(),
      m.chess_col_current(),
      m.chess_col_best(),
      m.chess_col_results(),
    ]);
    const cells = (name: string) =>
      within(within(table).getByRole("row", { name: new RegExp(`^${name}`) }))
        .getAllByRole("cell")
        .map((cell) => cell.textContent);
    expect(cells(m.chess_mode_rapid())).toEqual(["1512", "1600", "1,204 / 20 / 10"]);
    expect(cells(m.chess_mode_blitz())).toEqual(["1430", "—", "3 / 2 / 1"]);
    expect(within(table).getAllByRole("rowheader")).toHaveLength(2);
    for (const [term, value] of [
      [m.chess_league(), "Crystal"],
      [m.chess_puzzle_highest(), "2100"],
      [m.chess_puzzle_timed_best(), "31"],
    ])
      expect(within(dialog).getByText(term).nextElementSibling).toHaveTextContent(value);
    for (const text of [m.chess_refresh_note(), m.chess_disclaimer()])
      expect(within(dialog).getByText(text)).toBeInTheDocument();
    // Chess.com protects this name; until it agrees, no text may use it.
    expect(document.body).not.toHaveTextContent(/puzzle rush/i);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(card).toHaveFocus();
    expect(router.state.location.search).toEqual({});
  });

  it("links to the public Chess.com profile, whatever is in a name of 64 characters", async () => {
    const displayName = `a/b?${"x".repeat(60)}`;
    await renderProfile(
      { status: "ok", accounts: [player({ displayName })] },
      {},
      "/@alex?ratings=link-1",
    );
    const dialog = await screen.findByRole("dialog", { name: `GM ${displayName}` });
    expect(within(dialog).getByRole("link", { name: m.chess_view_profile() })).toHaveAttribute(
      "href",
      `https://www.chess.com/member/a%2Fb%3F${"x".repeat(60)}`,
    );
  });

  it("says that a player has no rated games yet, and still opens the rest", async () => {
    await renderProfile({ status: "ok", accounts: [player({ chess: unrated })] });
    const card = await findCard();
    expect(card).toHaveTextContent(m.chess_no_ratings());
    await userEvent.setup().click(card);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(m.chess_no_ratings())).toBeInTheDocument();
    expect(within(dialog).queryByRole("table")).toBeNull();
    expect(within(dialog).getByText("2100")).toBeInTheDocument();
  });

  const withoutRatings = (status: NonNullable<Account["sync"]>["status"]) =>
    player({ chess: null, sync: { ...synced, status } });
  it.each([
    ["a first sync", withoutRatings("queued"), "user-2", m.chess_syncing],
    ["a failed first sync", withoutRatings("failed"), "user-2", m.chess_sync_failed],
    ["a player Chess.com does not have", withoutRatings("ok"), "user-2", m.chess_not_found],
    ["a player it never had", withoutRatings("never"), "user-2", m.chess_not_found],
    // Only the owner can sign in again under a new name.
    ["the same to the owner", withoutRatings("ok"), "viewer-1", m.chess_not_found_own],
  ] satisfies [string, Account, string, () => string][])(
    "explains %s, with nothing to open",
    async (_name, shown, ownerId, message) => {
      await renderProfile(
        { status: "ok", accounts: [shown] },
        { id: ownerId },
        "/@alex?ratings=link-1",
      );
      const rail = await findRail();
      expect(within(rail).getByText(message())).toBeInTheDocument();
      expect(within(rail).queryByRole("button")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each([
    ["the ratings are hidden", "ok", player({ showsRatings: false, ...noData }), ""],
    ["Gaming is down", "unavailable", player(noData), m.profile_gaming_unavailable()],
  ] as const)("only names the account while %s", async (_name, status, shown, railNote) => {
    await renderProfile({ status, accounts: [shown] }, {}, "/@alex?ratings=link-1");
    const rail = await findRail();
    expect(within(rail).getByRole("listitem")).toHaveTextContent(/^gordon_playsChess\.com$/);
    expect(rail).toHaveTextContent(new RegExp(`Chess\\.com${railNote}$`));
    expect(within(rail).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps open ratings through an outage, and closes them when the owner hides them", async () => {
    const rendered = await renderProfile({ status: "ok", accounts: [player()] });
    const user = userEvent.setup();
    await user.click(await findCard());
    const dialog = await screen.findByRole("dialog");
    await refetchGaming(rendered, { status: "unavailable", accounts: [player(noData)] });
    expect(await screen.findByText(m.profile_gaming_unavailable())).toBeInTheDocument();
    expect(within(dialog).getByRole("table")).toBeInTheDocument();

    // The card is no longer a button, and still takes the focus back.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await findRail()).contains(document.activeElement)).toBe(true);

    await refetchGaming(rendered, { status: "ok", accounts: [player()] });
    await user.click(await findCard());
    await screen.findByRole("dialog");
    await refetchGaming(rendered, {
      status: "ok",
      accounts: [player({ showsRatings: false, ...noData })],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
