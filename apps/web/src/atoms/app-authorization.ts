import { atomFamily } from "jotai-family";
import { atomWithQuery } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { orpc, retryUnlessClientError } from "@/lib/orpc";

/**
 * The server's verdict on one authorize-page request: which app it is for,
 * or a client error when the client, redirect URI or PKCE parameters are not
 * registered. Keyed on the canonical query string (`authorizeSearch`).
 * Waits for a complete account: the page's gates (sign-in, consent,
 * onboarding) run first. Validation only; the code is issued by the page's
 * own form POST, never through this query.
 */
const appAuthorizationFamily = atomFamily((search: string) =>
  atomWithQuery((get) => {
    const params = new URLSearchParams(search);
    return {
      ...orpc.appAuth.authorization.queryOptions({
        input: {
          clientId: params.get("client_id") ?? "",
          redirectUri: params.get("redirect_uri") ?? "",
          codeChallenge: params.get("code_challenge") ?? "",
          codeChallengeMethod: params.get("code_challenge_method") ?? "",
          state: params.get("state") ?? "",
        },
      }),
      retry: retryUnlessClientError,
      staleTime: Infinity,
      enabled: get(protectedProductReadyAtom),
    };
  }),
);

export const appAuthorizationAtom = (search: string) => appAuthorizationFamily(search);
