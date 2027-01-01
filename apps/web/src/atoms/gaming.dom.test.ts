import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusManager, QueryClient } from "@tanstack/react-query";
import type { Atom } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import type {
  GetOwnGameData200,
  GetUserGaming200,
  GetUserSteamLibrary200,
} from "@/api/generated/model";
import { installTestRestFetch } from "@/api/rest-client";
import {
  clearGamingFamilies,
  ownGameDataAtomFamily,
  removeGamingAccountAtom,
  updateGamingAccountAtom,
  userGamingAtomFamily,
  userSteamLibraryAtomFamily,
} from "@/atoms/gaming";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { gamingAccountsQueryOptions } from "@/lib/query-definitions";
import { store } from "@/lib/store";
import { setTestSession, signedInSession, signedOutSession } from "@/test/auth-fixture";
import { createTestQueryClient } from "@/test/factories";

const POLL_MS = 15_000;
const WINDOW_MS = 3 * 60_000;

/** The achievements unlocked, for every link. Null until Gaming has counted them. */
let unlocked: number | null;
/** Gaming does not answer. */
let isOutage: boolean;
/** The saved setting of the viewer's link, "own". */
let isOn: boolean;
const requests: string[] = [];
const asked = (end: string) => requests.filter((path) => path.endsWith(end)).length;

const sync = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
const summary = (linkId: string): GetUserGaming200 => ({
  status: "ok",
  accounts: [
    {
      linkId,
      provider: "steam",
      displayName: "Gordon",
      showsLibrary: true,
      showsMatches: false,
      showsLevel: false,
      faceit: null,
      dota2: null,
      offersDota2: false,
      publicPath: null,
      games: [],
      steam: {
        gameCount: 1,
        totalPlaytimeMinutes: 90,
        achievementsUnlocked: unlocked,
      },
      sync,
    },
  ],
});
const counts = () => (unlocked === null ? null : { unlocked, total: 50 });
const library = (): GetUserSteamLibrary200 => ({
  items: [
    {
      appId: 1,
      name: "Hades",
      playtimeMinutes: 90,
      playtime2wMinutes: 0,
      lastPlayedAt: null,
      achievements: counts(),
      game: null,
    },
  ],
  nextCursor: null,
  sync,
});
const gameData = (): GetOwnGameData200 => ({
  status: isOutage ? "unavailable" : "ok",
  items: isOutage
    ? []
    : [
        {
          linkId: "own",
          provider: "steam",
          displayName: "Gordon",
          playtimeMinutes: 90,
          achievements: counts(),
          ranks: [],
          faceit: null,
        },
      ],
});

const SUMMARY = "/users/me/gaming";
const LIBRARY = "/users/me/steam-library";
const GAME = "/games/hades";
const summaryAtom = () => userGamingAtomFamily("me");
const libraryAtom = () =>
  userSteamLibraryAtomFamily({
    username: "me",
    linkId: "own",
    sort: "playtime",
    matchedOnly: false,
    q: "",
  });
const gameAtom = () => ownGameDataAtomFamily("hades");

function useClient(queryClient: QueryClient) {
  queryClient.mount();
  store.set(queryClientAtom, queryClient);
}

let unmounts: (() => void)[];
async function show(...atoms: Atom<unknown>[]) {
  for (const shown of atoms) unmounts.push(store.sub(shown, () => {}));
  await vi.advanceTimersByTimeAsync(0);
}

async function save(settings: { syncAchievements?: boolean; showLibrary?: boolean }) {
  isOn = settings.syncAchievements ?? isOn;
  await store.get(updateGamingAccountAtom).mutateAsync({ linkId: "own", settings });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  unlocked = null;
  isOutage = false;
  isOn = false;
  requests.length = 0;
  installTestRestFetch((url: string, { method }: RequestInit) => {
    const { pathname } = new URL(url, "http://test.local");
    if (method === "PATCH") return Promise.resolve({ linkId: "own", syncAchievements: isOn });
    if (method === "DELETE") return Promise.resolve({ removed: true });
    requests.push(pathname);
    if (pathname.endsWith("/steam-library")) return Promise.resolve(library());
    if (pathname.endsWith(GAME)) return Promise.resolve(gameData());
    return Promise.resolve(summary(pathname.endsWith(SUMMARY) ? "own" : "theirs"));
  });
  setTestSession(signedInSession());
  // As in the app, where the session is there before any of these views.
  unmounts = [store.sub(protectedProductReadyAtom, () => {})];
  useClient(createTestQueryClient());
});

afterEach(() => {
  for (const unmount of unmounts) unmount();
  clearGamingFamilies();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

describe("waiting for the first achievement counts", () => {
  it("polls nothing by default, nor after another setting is saved", async () => {
    await show(summaryAtom(), libraryAtom(), gameAtom());
    await save({ showLibrary: true });
    const settled = requests.length;
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(requests).toHaveLength(settled);
  });

  it("never polls somebody else's profile", async () => {
    await show(userGamingAtomFamily("alex"));
    await save({ syncAchievements: true });
    const settled = requests.length;
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(requests).toHaveLength(settled);
  });

  it.each([
    ["the profile's card", summaryAtom, SUMMARY],
    ["the library", libraryAtom, LIBRARY],
    ["a game's page", gameAtom, GAME],
  ])("polls %s, opened after the save, until its counts are there", async (_case, view, path) => {
    await save({ syncAchievements: true });
    await show(view());
    expect(asked(path)).toBe(1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(path)).toBe(2);

    unlocked = 12;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(path)).toBe(3);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(path)).toBe(3);
  });

  it("ends for every view with the first counts, after one last request from the others", async () => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    await vi.advanceTimersByTimeAsync(POLL_MS / 2);
    await show(libraryAtom());
    unlocked = 12;
    await vi.advanceTimersByTimeAsync(POLL_MS / 2 + 1);
    expect(store.get(libraryAtom()).data?.pages[0]?.items[0]?.achievements).toEqual(counts());
    expect([asked(SUMMARY), asked(LIBRARY)]).toEqual([2, 2]);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect([asked(SUMMARY), asked(LIBRARY)]).toEqual([2, 2]);
  });

  it("gives up after three minutes", async () => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    const settled = asked(SUMMARY);
    expect(settled).toBeGreaterThan(10);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(settled);
  });

  it.each<[string, () => Promise<void> | void]>([
    ["achievements are turned off", () => save({ syncAchievements: false })],
    [
      "the account is unlinked",
      async () => {
        await store.get(removeGamingAccountAtom).mutateAsync({ linkId: "own" });
      },
    ],
  ])("stops when %s", async (_case, stop) => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    await stop();
    await vi.advanceTimersByTimeAsync(0);
    const settled = asked(SUMMARY);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(settled);
  });

  it("stops when the viewer signs out, and does not start again at the next sign-in", async () => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    setTestSession(signedOutSession());
    await vi.advanceTimersByTimeAsync(WINDOW_MS / 2);
    expect(asked(SUMMARY)).toBe(1);

    // What `clearViewerState` does.
    for (const unmount of unmounts.splice(0)) unmount();
    store.get(queryClientAtom).clear();
    clearGamingFamilies();
    setTestSession(signedInSession());
    await show(protectedProductReadyAtom, summaryAtom());
    expect(asked(SUMMARY)).toBe(2);
    await vi.advanceTimersByTimeAsync(WINDOW_MS / 4);
    expect(asked(SUMMARY)).toBe(2);
  });

  it("does not wait when achievements were on already", async () => {
    store.get(queryClientAtom).setQueryData(gamingAccountsQueryOptions().queryKey, {
      items: [
        {
          linkId: "own",
          provider: "steam",
          displayName: "Gordon",
          visibility: "everyone",
          showRanks: false,
          showLibrary: true,
          showMatches: false,
          publicStatsProfile: false,
          syncAchievements: true,
          syncDota2: false,
          showOnGamePages: false,
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    await save({ syncAchievements: true, showLibrary: false });
    await show(summaryAtom());
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(1);
  });

  it("takes no achievement unlocked for an answer, unlike no count yet", async () => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    unlocked = 0;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(SUMMARY)).toBe(2);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(2);
  });

  it("keeps polling a game's page through an outage, which names no account", async () => {
    await save({ syncAchievements: true });
    isOutage = true;
    await show(gameAtom());
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(GAME)).toBe(2);

    isOutage = false;
    unlocked = 12;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(GAME)).toBe(3);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(GAME)).toBe(3);
  });

  it("sends one request each time with the app's own query settings", async () => {
    // The test client never refetches on mount, which would hide a rebuilt query atom.
    useClient(new QueryClient());
    await show(summaryAtom());
    expect(asked(SUMMARY)).toBe(1);
    await save({ syncAchievements: true });
    expect(asked(SUMMARY)).toBe(2);

    unlocked = 12;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(asked(SUMMARY)).toBe(3);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(3);
  });

  it("asks nothing from a hidden tab", async () => {
    await save({ syncAchievements: true });
    await show(summaryAtom());
    focusManager.setFocused(false);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(asked(SUMMARY)).toBe(1);
  });
});
