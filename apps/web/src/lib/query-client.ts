import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { RestApiError } from "@/api/rest-errors";
import { reportClientError } from "@/lib/monitoring";

/** Runs once a request has used up its retries; `reportClientError` drops expected failures. */
function reportRequestFailure(error: Error): void {
  if (error instanceof RestApiError) {
    reportClientError({ level: "warn", area: "api", action: "server_error", error });
  } else {
    reportClientError({ area: "query", action: "unexpected_error", error });
  }
}

/**
 * The single `QueryClient` for the app. Pulled out of `main.tsx` so
 * `src/lib/store.ts` can hydrate `queryClientAtom` with this exact instance
 * before React renders — see the comment there for why that matters.
 */
export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: reportRequestFailure }),
  mutationCache: new MutationCache({ onError: reportRequestFailure }),
});
