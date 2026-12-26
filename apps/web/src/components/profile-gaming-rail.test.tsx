import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import type { GetUserGaming200 } from "@/api/generated/model";
import { installTestRestFetch } from "@/api/rest-client";
import { sessionAtom } from "@/atoms/session";
import { ProfileLayout } from "@/components/profile-layout";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeProfile } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";

type Account = GetUserGaming200["accounts"][number];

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

const rest = vi.fn<(url: string) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});
const requests = (part: string) =>
  rest.mock.calls.map(([url]) => url).filter((url) => url.includes(part));

/** The whole profile, so that each test also covers where the rail sits and what it must not break. */
async function renderProfile(
  gaming: GetUserGaming200 | "failed" | "pending",
  profile: Partial<Parameters<typeof makeProfile>[0]> = {},
) {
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
            game: null,
          },
        ],
        nextCursor: null,
        sync: synced,
      });
    }
    if (!url.endsWith("/gaming")) return Promise.resolve({ items: [], nextCursor: null });
    if (gaming === "pending") return new Promise(() => {});
    return gaming === "failed" ? Promise.reject(new Error("down")) : Promise.resolve(gaming);
  });
  const queryClient = createTestQueryClient();
  queryFixtures(queryClient).profile.data(
    "alex",
    makeProfile({ id: "user-2", username: "alex", name: "Alex Mercer", ...profile }),
  );
  const session = signedInSession({ id: "viewer-1" });
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<ProfileLayout />, {
    queryClient,
    store,
    initialPath: "/@alex",
    signedInAs: { id: "viewer-1" },
  });
}
const findRail = () => screen.findByRole("region", { name: m.profile_gaming_title() });

describe("ProfileGamingRail", () => {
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
      m.steam_unavailable,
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
    [
      "from a provider without a card",
      { status: "ok", accounts: [account({ provider: "riot", steam: null })] },
    ],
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

  it("asks nothing about a private profile the viewer does not follow", async () => {
    await renderProfile(
      { status: "ok", accounts: [account()] },
      { isPrivate: true, viewerIsFollowing: false },
    );
    expect(await screen.findByRole("heading", { name: "Alex Mercer" })).toBeInTheDocument();
    expect(requests("/gaming")).toEqual([]);
  });
});
