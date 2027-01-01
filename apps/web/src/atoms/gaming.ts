import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { atom } from "jotai";
import { atomFamily } from "jotai-family";
import {
  atomWithInfiniteQuery,
  atomWithMutation,
  atomWithQuery,
  queryClientAtom,
} from "jotai-tanstack-query";
import { toast } from "sonner";
import {
  completeGamingLink,
  createCs2MatchCard,
  createDota2MatchCard,
  createMatchCard,
  createSteamGameCard,
  getOwnGameData,
  getUserGaming,
  refreshGamingAccount,
  removeGamingAccount,
  startGamingLink,
  updateGamingAccount,
} from "@/api/generated/api";
import type {
  CompleteGamingLinkBody,
  CreateCs2MatchCard201,
  CreateDota2MatchCard201,
  CreateMatchCard201,
  CreateSteamGameCard201,
  GetOwnGameData200,
  GetUserGaming200,
  ListGamingAccounts200,
  RefreshGamingAccount202,
  RemoveGamingAccount200,
  StartGamingLink201,
  StartGamingLinkBody,
  UpdateGamingAccountBody,
} from "@/api/generated/model";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { POST_CACHE_KEYS } from "@/lib/post-cache";
import {
  cs2MatchesQueryOptions,
  dota2MatchesQueryOptions,
  followedGamePlayersQueryOptions,
  gamingAccountsQueryOptions,
  isOwnGameDataKey,
  isUserGamingKey,
  matchesQueryOptions,
  ownGameDataQueryOptions,
  sharedCs2MatchesQueryOptions,
  sharedDota2MatchesQueryOptions,
  sharedMatchesQueryOptions,
  steamLibraryQueryOptions,
  userGamingQueryOptions,
  type MatchListQuery,
  type SteamLibraryQuery,
} from "@/lib/query-definitions";
import { store } from "@/lib/store";
import { m } from "@/paraglide/messages.js";

/**
 * Linked gaming accounts: the owner's list and its writes (Settings), what a
 * profile shows a viewer, and what a game's page shows its reader of their own
 * accounts and of the people they follow. Every
 * read depends on who is asking, so all families are swept at sign-out
 * (`clearGamingFamilies`).
 */

/** One linked account as its owner sees it, settings included. */
export type GamingAccount = ListGamingAccounts200["items"][number];

/** One account as a profile shows it to the viewer. */
export type ProfileGamingAccount = GetUserGaming200["accounts"][number];

/** The viewer's own linked accounts, oldest first. */
export const myGamingAccountsAtom = atomWithQuery((get) => ({
  ...gamingAccountsQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

const ACHIEVEMENTS_POLL_MS = 15_000;
const ACHIEVEMENTS_WAIT_MS = 3 * 60_000;

/**
 * The viewer's Steam links whose achievements were just turned on, each with the time to stop
 * waiting for the first counts. Gaming reads them from Steam within a minute or two, so what shows
 * them asks again until they are there. Empty otherwise, and then nothing polls. These links are
 * the viewer's own, so an answer about somebody else never holds one and never polls.
 */
const awaitedAchievementsAtom = atom<ReadonlyMap<string, number>>(new Map());

function awaitAchievements(linkId: string): void {
  const deadline = Date.now() + ACHIEVEMENTS_WAIT_MS;
  store.set(awaitedAchievementsAtom, (awaited) => new Map(awaited).set(linkId, deadline));
}

function stopAwaitingAchievements(linkIds: string[]): void {
  store.set(
    awaitedAchievementsAtom,
    (awaited) => new Map([...awaited].filter(([linkId]) => !linkIds.includes(linkId))),
  );
}

const linkIdsOf = (items: readonly { linkId: string }[] = []) => items.map(({ linkId }) => linkId);

/**
 * `refetchInterval` of an answer about these links. No poll is scheduled past the deadline, and none
 * runs in a hidden tab; one hidden past the deadline can still refetch on focus, as any query does.
 * It reads the store, not the `get` of a query atom, which each change would rebuild and so fetch once
 * more. Whatever changes the links also refetches, which asks this again, or signs out.
 */
function achievementsPoll(linkIds: string[]) {
  const awaited = store.get(awaitedAchievementsAtom);
  const isAwaited = linkIds.some(
    (linkId) => (awaited.get(linkId) ?? 0) - Date.now() >= ACHIEVEMENTS_POLL_MS,
  );
  return isAwaited && ACHIEVEMENTS_POLL_MS;
}

/** The first counts of an awaited link end its wait, and what else shows them asks one last time. */
function onAchievements(queryClient: QueryClient, answered: QueryKey, linkIds: string[]): void {
  const awaited = store.get(awaitedAchievementsAtom);
  if (!linkIds.some((linkId) => awaited.has(linkId))) return;
  stopAwaitingAchievements(linkIds);
  void queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey !== answered && isUserGamingKey(queryKey),
  });
}

/** The gaming accounts one profile shows. The profile page never waits for it. */
export const userGamingAtomFamily = atomFamily((username: string) =>
  atomWithQuery((get) => {
    const queryClient = get(queryClientAtom);
    return {
      ...userGamingQueryOptions(username),
      queryFn: async ({ queryKey, signal }) => {
        const answer = await getUserGaming(username, { signal });
        const counted = answer.accounts.filter(({ steam }) => steam?.achievementsUnlocked != null);
        onAchievements(queryClient, queryKey, linkIdsOf(counted));
        return answer;
      },
      refetchInterval: ({ state }: { state: { data?: GetUserGaming200 } }) =>
        achievementsPoll(linkIdsOf(state.data?.accounts)),
      enabled: get(protectedProductReadyAtom),
    };
  }),
);

/** What the viewer's own accounts hold of one game, for that game's page. */
export const ownGameDataAtomFamily = atomFamily((slug: string) =>
  atomWithQuery((get) => {
    const queryClient = get(queryClientAtom);
    return {
      ...ownGameDataQueryOptions(slug),
      queryFn: async ({ queryKey, signal }) => {
        const answer = await getOwnGameData(slug, { signal });
        const counted = answer.items.filter(({ achievements }) => achievements);
        onAchievements(queryClient, queryKey, linkIdsOf(counted));
        return answer;
      },
      refetchInterval: ({ state }: { state: { data?: GetOwnGameData200 } }) =>
        achievementsPoll(
          // An outage names no account, so it could hide any of them.
          state.data?.status === "unavailable"
            ? [...store.get(awaitedAchievementsAtom).keys()]
            : linkIdsOf(state.data?.items),
        ),
      enabled: get(protectedProductReadyAtom),
    };
  }),
);

/** The people the viewer follows who have one game, for that game's page. */
export const followedGamePlayersAtomFamily = atomFamily((slug: string) =>
  atomWithQuery((get) => ({
    ...followedGamePlayersQueryOptions(slug),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** Keyed by a string, as every family is: the free text may hold any separator, hence JSON. */
const steamLibraryFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => {
    const queryClient = get(queryClientAtom);
    // SAFETY: `userSteamLibraryAtomFamily` is the only writer of these keys.
    const query = JSON.parse(key) as SteamLibraryQuery;
    return {
      ...steamLibraryQueryOptions(query, ({ items }, queryKey) => {
        if (items.some(({ achievements }) => achievements))
          onAchievements(queryClient, queryKey, [query.linkId]);
      }),
      refetchInterval: () => achievementsPoll([query.linkId]),
      enabled: get(protectedProductReadyAtom),
    };
  }),
);

/** One Steam library under one sort and filter, page by page. */
export function userSteamLibraryAtomFamily(query: SteamLibraryQuery) {
  const { username, linkId, sort, matchedOnly, q } = query;
  return steamLibraryFamily(JSON.stringify({ username, linkId, sort, matchedOnly, q: q.trim() }));
}

const matchesFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    // SAFETY: `matchesAtomFamily` is the only writer of these keys.
    ...matchesQueryOptions(JSON.parse(key) as MatchListQuery),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** The Riot matches of a profile, or the viewer's own, page by page. */
export function matchesAtomFamily({ username, linkId, game }: MatchListQuery) {
  return matchesFamily(JSON.stringify({ username, linkId, game }));
}

type SharedMatchesQuery = Pick<MatchListQuery, "game"> & { username: string };

const sharedMatchesFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => {
    // SAFETY: `sharedMatchesAtomFamily` is the only writer of these keys.
    const { username, game } = JSON.parse(key) as SharedMatchesQuery;
    return {
      ...sharedMatchesQueryOptions(username, game),
      enabled: get(protectedProductReadyAtom),
    };
  }),
);

/** The Riot matches the viewer and a profile's owner were both in, page by page. */
export function sharedMatchesAtomFamily({ username, game }: SharedMatchesQuery) {
  return sharedMatchesFamily(JSON.stringify({ username, game }));
}

type AccountMatchesQuery = Pick<MatchListQuery, "username" | "linkId">;

const cs2MatchesFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    // SAFETY: `cs2MatchesAtomFamily` is the only writer of these keys.
    ...cs2MatchesQueryOptions(JSON.parse(key) as AccountMatchesQuery),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** The CS2 matches of a profile, or the viewer's own, page by page. */
export function cs2MatchesAtomFamily({ username, linkId }: AccountMatchesQuery) {
  return cs2MatchesFamily(JSON.stringify({ username, linkId }));
}

/** The CS2 matches the viewer and a profile's owner were both in, page by page. */
export const sharedCs2MatchesAtomFamily = atomFamily((username: string) =>
  atomWithInfiniteQuery((get) => ({
    ...sharedCs2MatchesQueryOptions(username),
    enabled: get(protectedProductReadyAtom),
  })),
);

const dota2MatchesFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    // SAFETY: `dota2MatchesAtomFamily` is the only writer of these keys.
    ...dota2MatchesQueryOptions(JSON.parse(key) as AccountMatchesQuery),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** The Dota 2 matches of a profile, or the viewer's own, page by page. */
export function dota2MatchesAtomFamily({ username, linkId }: AccountMatchesQuery) {
  return dota2MatchesFamily(JSON.stringify({ username, linkId }));
}

/** The Dota 2 matches the viewer and a profile's owner were both in, page by page. */
export const sharedDota2MatchesAtomFamily = atomFamily((username: string) =>
  atomWithInfiniteQuery((get) => ({
    ...sharedDota2MatchesQueryOptions(username),
    enabled: get(protectedProductReadyAtom),
  })),
);

function refetchProfiles(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ predicate: ({ queryKey }) => isUserGamingKey(queryKey) });
}

/**
 * After a changed setting or an unlink. The numbers on a game's page go at once: refetching alone
 * keeps the old ones on screen, for good when it fails. Reset comes first, so the invalidation
 * joins its request instead of sending another.
 */
function dropOwnGameData(queryClient: QueryClient): void {
  void queryClient.resetQueries({ predicate: ({ queryKey }) => isOwnGameDataKey(queryKey) });
  refetchProfiles(queryClient);
}

/** Every feed, thread and post search: a post's match, game or achievement counts are gone, so they go at once too. */
function dropPosts(queryClient: QueryClient): void {
  for (const queryKey of POST_CACHE_KEYS) void queryClient.resetQueries({ queryKey });
}

function setAccounts(
  queryClient: QueryClient,
  update: (accounts: GamingAccount[]) => GamingAccount[],
): void {
  queryClient.setQueryData(
    gamingAccountsQueryOptions().queryKey,
    (current) => current && { ...current, items: update(current.items) },
  );
}

/**
 * Starts a sign-in at the provider and leaves for it. Send only what the person ticked.
 * Its dialog stays open meanwhile, so an offline try fails at once instead of waiting.
 */
export const startGamingLinkAtom = atomWithMutation<StartGamingLink201, StartGamingLinkBody, Error>(
  () => ({
    mutationFn: (body) => startGamingLink(body),
    networkMode: "always",
    onSuccess: ({ authorizeUrl }) => window.location.assign(authorizeUrl),
  }),
);

/** Finishes the sign-in the provider sent back. */
export const completeGamingLinkAtom = atomWithMutation<
  GamingAccount,
  CompleteGamingLinkBody,
  Error
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: (body) => completeGamingLink(body),
    onSuccess: ({ displayName }) => {
      toast.success(m.gaming_callback_success({ name: displayName }));
      void queryClient.invalidateQueries({ queryKey: gamingAccountsQueryOptions().queryKey });
      refetchProfiles(queryClient);
    },
  };
});

/** Saves the changed settings of one account in one request. */
export const updateGamingAccountAtom = atomWithMutation<
  GamingAccount,
  { linkId: string; settings: UpdateGamingAccountBody },
  Error
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ linkId, settings }) => updateGamingAccount(linkId, settings),
    onSuccess: (saved, { settings }) => {
      const before = queryClient
        .getQueryData(gamingAccountsQueryOptions().queryKey)
        ?.items.find(({ linkId }) => linkId === saved.linkId);
      if (saved.syncAchievements && before?.syncAchievements === false) {
        // The counts come with the next sync, so an unchanged page must not look like a failure.
        toast.success(m.settings_gaming_saved_achievements(), { duration: 10_000 });
      } else {
        toast.success(m.settings_gaming_saved());
      }
      setAccounts(queryClient, (accounts) =>
        accounts.map((account) => (account.linkId === saved.linkId ? saved : account)),
      );
      dropOwnGameData(queryClient);
      // The counts on its games in posts, or its Dota 2 matches there, went with the setting. The
      // cached account is no evidence of a change: a refetch may already have brought the new one.
      if (settings.syncAchievements === false || settings.syncDota2 === false)
        dropPosts(queryClient);
      if (!saved.syncAchievements) stopAwaitingAchievements([saved.linkId]);
      else if (settings.syncAchievements && before?.syncAchievements !== true)
        awaitAchievements(saved.linkId);
    },
  };
});

export const removeGamingAccountAtom = atomWithMutation<
  RemoveGamingAccount200,
  { linkId: string },
  Error
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ linkId }) => removeGamingAccount(linkId),
    onSuccess: (_result, { linkId }) => {
      toast.success(m.settings_gaming_unlinked());
      stopAwaitingAchievements([linkId]);
      setAccounts(queryClient, (accounts) =>
        accounts.filter((account) => account.linkId !== linkId),
      );
      dropOwnGameData(queryClient);
      // The matches or games this account had in posts went with it.
      dropPosts(queryClient);
    },
  };
});

export const refreshGamingAccountAtom = atomWithMutation<
  RefreshGamingAccount202,
  { linkId: string },
  Error
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ linkId }) => refreshGamingAccount(linkId),
    onSuccess: () => {
      toast.success(m.settings_gaming_refresh_started());
      refetchProfiles(queryClient);
    },
  };
});

/** Asks for the signed copy of one own match that a post can carry. */
export const createMatchCardAtom = atomWithMutation<
  CreateMatchCard201,
  { linkId: string; matchId: string },
  Error
>(() => ({
  mutationFn: ({ linkId, matchId }) => createMatchCard(linkId, { matchId }),
}));

/** The same for one own CS2 match. */
export const createCs2MatchCardAtom = atomWithMutation<
  CreateCs2MatchCard201,
  { linkId: string; matchId: string },
  Error
>(() => ({
  mutationFn: ({ linkId, matchId }) => createCs2MatchCard(linkId, { matchId }),
}));

/** The same for one own Dota 2 match. */
export const createDota2MatchCardAtom = atomWithMutation<
  CreateDota2MatchCard201,
  { linkId: string; matchId: string },
  Error
>(() => ({
  mutationFn: ({ linkId, matchId }) => createDota2MatchCard(linkId, { matchId }),
}));

/** The same for one game of an own Steam account. */
export const createSteamGameCardAtom = atomWithMutation<
  CreateSteamGameCard201,
  { linkId: string; appId: number },
  Error
>(() => ({
  mutationFn: ({ linkId, appId }) => createSteamGameCard(linkId, { appId }),
}));

/** Sweeps the viewer-relative families at sign-out — see the module doc. */
export function clearGamingFamilies(): void {
  store.set(awaitedAchievementsAtom, new Map());
  for (const key of userGamingAtomFamily.getParams()) userGamingAtomFamily.remove(key);
  for (const slug of ownGameDataAtomFamily.getParams()) ownGameDataAtomFamily.remove(slug);
  for (const slug of followedGamePlayersAtomFamily.getParams())
    followedGamePlayersAtomFamily.remove(slug);
  for (const key of steamLibraryFamily.getParams()) steamLibraryFamily.remove(key);
  for (const key of matchesFamily.getParams()) matchesFamily.remove(key);
  for (const key of sharedMatchesFamily.getParams()) sharedMatchesFamily.remove(key);
  for (const key of cs2MatchesFamily.getParams()) cs2MatchesFamily.remove(key);
  for (const username of sharedCs2MatchesAtomFamily.getParams())
    sharedCs2MatchesAtomFamily.remove(username);
  for (const key of dota2MatchesFamily.getParams()) dota2MatchesFamily.remove(key);
  for (const username of sharedDota2MatchesAtomFamily.getParams())
    sharedDota2MatchesAtomFamily.remove(username);
}
