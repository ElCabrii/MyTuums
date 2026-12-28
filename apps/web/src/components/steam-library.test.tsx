import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import type { GetUserSteamLibrary200 } from "@/api/generated/model";
import { installTestRestFetch } from "@/api/rest-client";
import { sessionAtom } from "@/atoms/session";
import { SteamLibrary } from "@/components/steam-library";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";

type Item = GetUserSteamLibrary200["items"][number];

const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
const item = (overrides: Partial<Item>): Item => ({
  appId: 1,
  name: "Game",
  playtimeMinutes: 90,
  playtime2wMinutes: 0,
  lastPlayedAt: null,
  achievements: null,
  game: null,
  ...overrides,
});

const rest = vi.fn<(url: string) => Promise<object>>();
beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});

function renderLibrary() {
  const session = signedInSession({ id: "viewer-1" });
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<SteamLibrary username="alex" linkId="link-1" hasAchievements />, {
    store,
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
    const { container } = await renderLibrary();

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
    expect(screen.getByRole("img", { name: "Obscure Demo" }).tagName).toBe("SPAN");

    const sources = [...container.querySelectorAll("img")].flatMap((image) => [
      image.getAttribute("src"),
      ...(image.getAttribute("srcset") ?? "").split(", "),
    ]);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((source) => !source?.startsWith("/media/"))).toEqual([]);
  });

  // Steam answers 0 for a play time it hides, so nothing may claim the game was never played.
  it("shows a play time only above 0", async () => {
    rest.mockResolvedValue({
      items: [
        item({ appId: 10, name: "Portal" }),
        item({ appId: 20, name: "Hidden", playtimeMinutes: 0 }),
      ],
      nextCursor: null,
      sync: synced,
    });
    await renderLibrary();
    expect((await screen.findByText("Portal")).closest("li")).toHaveTextContent(/^Portal1\.5 hr$/);
    expect(screen.getByText("Hidden").closest("li")).toHaveTextContent(/^Hidden$/);
  });

  it("counts achievements for every game that has a count, none unlocked included", async () => {
    rest.mockResolvedValue({
      items: [
        item({ appId: 10, name: "Portal", achievements: { unlocked: 12, total: 50 } }),
        item({ appId: 20, name: "Half-Life", achievements: { unlocked: 0, total: 50 } }),
        item({ appId: 30, name: "Not counted" }),
      ],
      nextCursor: null,
      sync: synced,
    });
    await renderLibrary();
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
    for (const [unlocked, name] of [
      ["12", "Portal"],
      ["0", "Half-Life"],
    ]) {
      const counts = m.steam_achievements_other({ unlocked, total: "50" });
      expect(screen.getByText(counts).closest("li")).toHaveTextContent(name);
    }
    expect(screen.getByText("Not counted").closest("li")).not.toHaveTextContent(/achievement/i);
  });

  it("asks for the chosen sort and filter, and pages with the cursor", async () => {
    rest.mockResolvedValue({ items: [item({})], nextCursor: "next", sync: synced });
    await renderLibrary();
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: m.common_load_more() }));
    await waitFor(() => expect(lastQuery().get("cursor")).toBe("next"));

    await user.click(screen.getByRole("button", { name: m.steam_sort_recent() }));
    await user.click(screen.getByRole("switch", { name: m.steam_matched_only() }));
    await user.type(screen.getByRole("searchbox"), " half ");
    await waitFor(() =>
      expect(Object.fromEntries(lastQuery())).toEqual({
        linkId: "link-1",
        sort: "recent",
        matchedOnly: "true",
        q: "half",
      }),
    );
  });
});
