import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import type { GetUserGaming200, GetUserSteamLibrary200 } from "@/api/generated/model";
import { installTestRestFetch } from "@/api/rest-client";
import { sessionAtom } from "@/atoms/session";
import { ProfilePosts } from "@/components/profile-posts";
import { SteamLibrary } from "@/components/steam-library";
import { userGamingQueryOptions } from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeProfile } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";

type Account = GetUserGaming200["accounts"][number];
type Item = GetUserSteamLibrary200["items"][number];

const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
const account = (overrides: Partial<Account> = {}): Account => ({
  linkId: "link-1",
  provider: "steam",
  displayName: "Gordon",
  showsLibrary: true,
  steam: { gameCount: 2, totalPlaytimeMinutes: 600 },
  sync: synced,
  ...overrides,
});
const item = (overrides: Partial<Item>): Item => ({
  appId: 1,
  name: "Game",
  playtimeMinutes: 90,
  playtime2wMinutes: 0,
  lastPlayedAt: null,
  game: null,
  ...overrides,
});

const rest = vi.fn<(url: string) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});

function readyStore() {
  const session = signedInSession({ id: "viewer-1" });
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return store;
}

function renderLibrary(gaming: GetUserGaming200, isOwnProfile = false) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(userGamingQueryOptions("alex").queryKey, gaming);
  return renderWithProviders(<SteamLibrary username="alex" isOwnProfile={isOwnProfile} />, {
    queryClient,
    store: readyStore(),
    signedInAs: { id: "viewer-1" },
  });
}
const lastQuery = () => new URL(rest.mock.lastCall?.[0] ?? "", "http://test.local").searchParams;

describe("SteamLibrary", () => {
  it("links a matched game to its page and never loads a picture from another site", async () => {
    rest.mockResolvedValue({
      items: [
        item({
          appId: 10,
          name: "Portal",
          game: { slug: "portal", coverMediaPath: "/media/games/portal.webp" },
        }),
        item({ appId: 20, name: "Obscure Demo", playtimeMinutes: 0 }),
        item({ appId: 30, name: "No Cover", game: { slug: "no-cover", coverMediaPath: null } }),
      ],
      nextCursor: null,
      sync: synced,
    });
    const { container } = await renderLibrary({ status: "ok", accounts: [account()] });

    expect(await screen.findByRole("link", { name: /Portal/ })).toHaveAttribute(
      "href",
      "/games/portal",
    );
    expect(screen.getByRole("link", { name: /No Cover/ })).toHaveAttribute(
      "href",
      "/games/no-cover",
    );
    // Unmatched: a named placeholder tile, and no page to link to.
    expect(screen.queryByRole("link", { name: /Obscure Demo/ })).toBeNull();
    expect(screen.getByRole("img", { name: "Obscure Demo" }).tagName).toBe("DIV");
    expect(screen.getByText(m.steam_never_played())).toBeInTheDocument();

    const sources = [...container.querySelectorAll("img")].flatMap((image) => [
      image.getAttribute("src"),
      ...(image.getAttribute("srcset") ?? "").split(", "),
    ]);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((source) => !source?.startsWith("/media/"))).toEqual([]);
  });

  it("asks for the chosen account, sort and filter, and pages with the cursor", async () => {
    rest.mockResolvedValue({ items: [item({})], nextCursor: "next", sync: synced });
    await renderLibrary({
      status: "ok",
      accounts: [account(), account({ linkId: "link-2", displayName: "Alyx" })],
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: m.common_load_more() }));
    await waitFor(() => expect(lastQuery().get("cursor")).toBe("next"));

    await user.click(screen.getByRole("button", { name: "Alyx" }));
    await user.click(screen.getByRole("button", { name: m.steam_sort_recent() }));
    await user.click(screen.getByRole("switch", { name: m.steam_matched_only() }));
    await user.type(screen.getByRole("searchbox"), " half ");
    await waitFor(() =>
      expect(Object.fromEntries(lastQuery())).toEqual({
        linkId: "link-2",
        sort: "recent",
        matchedOnly: "true",
        q: "half",
      }),
    );
  });

  it.each([
    [
      "an outage",
      { status: "unavailable", accounts: [account({ steam: null, sync: null })] },
      m.steam_unavailable,
    ],
    [
      "a private Steam library",
      {
        status: "ok",
        accounts: [account({ sync: { ...synced, status: "provider_private" } })],
      },
      m.steam_private_other,
    ],
    [
      "a library the owner hides",
      { status: "ok", accounts: [account({ showsLibrary: false, steam: null, sync: null })] },
      m.steam_not_shared,
    ],
  ] satisfies [string, GetUserGaming200, () => string][])(
    "explains %s without asking for the games",
    async (_name, gaming, message) => {
      await renderLibrary(gaming);
      expect(screen.getByText(message())).toBeInTheDocument();
      expect(rest).not.toHaveBeenCalled();
    },
  );
});

describe("the profile's Steam tab", () => {
  async function renderProfile(gaming: GetUserGaming200 | "failed" | "pending") {
    rest.mockImplementation((url) => {
      if (!url.endsWith("/gaming")) return new Promise(() => {});
      if (gaming === "pending") return new Promise(() => {});
      return gaming === "failed" ? Promise.reject(new Error("down")) : Promise.resolve(gaming);
    });
    const profile = makeProfile({ id: "user-2", username: "alex" });
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).profile.data("alex", profile);
    queryFixtures(queryClient).postList.data(
      [{ items: [], nextCursor: null, gameMentions: {}, ranking: null }],
      { authorId: profile.id, feed: "global", includeReplies: true, includeReposts: true },
    );
    return renderWithProviders(<ProfilePosts />, {
      queryClient,
      store: readyStore(),
      initialPath: "/@alex/",
      signedInAs: { id: "viewer-1" },
    });
  }

  it.each([
    ["still loading", "pending"],
    ["failing", "failed"],
    ["empty", { status: "ok", accounts: [] }],
  ] satisfies [string, Parameters<typeof renderProfile>[0]][])(
    "stays away, and the posts stay up, while the accounts are %s",
    async (_name, gaming) => {
      await renderProfile(gaming);
      await waitFor(() =>
        expect(rest.mock.calls.map(([url]) => url)).toContain("/api/v1/users/alex/gaming"),
      );
      expect(screen.getByText(m.profile_empty({ handle: "alex" }))).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: m.steam_tab() })).toBeNull();
    },
  );

  it("opens from a shareable filter", async () => {
    const { router } = await renderProfile({ status: "unavailable", accounts: [account()] });
    await userEvent.setup().click(await screen.findByRole("button", { name: m.steam_tab() }));
    expect(router.state.location.search).toEqual({ filter: "steam" });
    expect(await screen.findByText(m.steam_unavailable())).toBeInTheDocument();
  });
});
