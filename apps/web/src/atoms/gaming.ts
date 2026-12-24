import type { QueryClient } from "@tanstack/react-query";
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
  refreshGamingAccount,
  removeGamingAccount,
  startGamingLink,
  updateGamingAccount,
} from "@/api/generated/api";
import type {
  CompleteGamingLinkBody,
  GetUserGaming200,
  ListGamingAccounts200,
  RefreshGamingAccount202,
  RemoveGamingAccount200,
  StartGamingLink201,
  UpdateGamingAccountBody,
} from "@/api/generated/model";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import {
  gamingAccountsQueryOptions,
  isUserGamingKey,
  steamLibraryQueryOptions,
  userGamingQueryOptions,
  type SteamLibraryQuery,
} from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";

/**
 * Linked gaming accounts: the owner's list and its writes (Settings), and what
 * a profile shows a viewer. A profile's reads follow the owner's visibility
 * choices, so both families are swept at sign-out (`clearGamingFamilies`).
 */

/** One linked account as its owner sees it, settings included. */
export type GamingAccount = ListGamingAccounts200["items"][number];

/** The viewer's own linked accounts, oldest first. */
export const myGamingAccountsAtom = atomWithQuery((get) => ({
  ...gamingAccountsQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/** The gaming accounts one profile shows. The profile page never waits for it. */
export const userGamingAtomFamily = atomFamily((username: string) =>
  atomWithQuery((get) => ({
    ...userGamingQueryOptions(username),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** The accounts that have a Steam library; the contract already names other providers. */
export function steamAccountsOf(gaming: GetUserGaming200 | undefined) {
  return gaming?.accounts.filter((account) => account.provider === "steam") ?? [];
}

/** Keyed by a string, as every family is: the free text may hold any separator, hence JSON. */
const steamLibraryFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    // SAFETY: `userSteamLibraryAtomFamily` is the only writer of these keys.
    ...steamLibraryQueryOptions(JSON.parse(key) as SteamLibraryQuery),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** One Steam library under one sort and filter, page by page. */
export function userSteamLibraryAtomFamily(query: SteamLibraryQuery) {
  const { username, linkId, sort, matchedOnly, q } = query;
  return steamLibraryFamily(JSON.stringify({ username, linkId, sort, matchedOnly, q: q.trim() }));
}

function refetchProfiles(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ predicate: ({ queryKey }) => isUserGamingKey(queryKey) });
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

/** Starts a Steam sign-in and leaves for it. Send only what the person ticked. */
export const startSteamLinkAtom = atomWithMutation<StartGamingLink201, boolean, Error>(() => ({
  mutationFn: (consent) => startGamingLink({ provider: "steam", consent }),
  onSuccess: ({ authorizeUrl }) => window.location.assign(authorizeUrl),
}));

/** Finishes the sign-in Steam sent back. */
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
    onSuccess: (saved) => {
      setAccounts(queryClient, (accounts) =>
        accounts.map((account) => (account.linkId === saved.linkId ? saved : account)),
      );
      refetchProfiles(queryClient);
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
      setAccounts(queryClient, (accounts) =>
        accounts.filter((account) => account.linkId !== linkId),
      );
      refetchProfiles(queryClient);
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
    onSuccess: () => refetchProfiles(queryClient),
  };
});

/** Sweeps the viewer-relative families at sign-out — see the module doc. */
export function clearGamingFamilies(): void {
  for (const key of userGamingAtomFamily.getParams()) userGamingAtomFamily.remove(key);
  for (const key of steamLibraryFamily.getParams()) steamLibraryFamily.remove(key);
}
