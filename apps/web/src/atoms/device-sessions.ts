import { atomWithMutation, atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { orpc, retryUnlessClientError } from "@/lib/orpc";

/**
 * The viewer's signed-in devices: browsers and app sessions alike. A single
 * query atom, so sign-out's QueryClient clear is its whole teardown.
 */
export const deviceSessionsAtom = atomWithQuery((get) => ({
  ...orpc.session.list.queryOptions({ input: {} }),
  retry: retryUnlessClientError,
  enabled: get(protectedProductReadyAtom),
}));

/** Signs one of the viewer's other devices out; the list refetches either way. */
export const revokeDeviceSessionAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return orpc.session.revoke.mutationOptions({
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.session.list.key() }),
  });
});
