import { RestApiError } from "@/api/rest-client";

/**
 * Whether a failed load must replace what is on screen: nothing was loaded, or
 * the server says the viewer may no longer see it (401/403) or it is gone
 * (404). After any other failure the loaded data is still right, just not
 * fresh, so it stays and the error goes next to it.
 */
export function lostToError(query: { data?: unknown; error: unknown }): boolean {
  return (
    query.data === undefined ||
    (query.error instanceof RestApiError && [401, 403, 404].includes(query.error.status))
  );
}
