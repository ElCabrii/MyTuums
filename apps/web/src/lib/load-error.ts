/** The parts of a failed query that decide what to show and what to retry. */
export interface FailedLoad {
  data?: unknown;
  error: unknown;
  isFetching?: boolean;
  isFetchNextPageError?: boolean;
  /** Counts failures, so a repeated one is announced again. */
  errorUpdateCount?: number;
  refetch: () => void;
  fetchNextPage?: () => void;
}

/**
 * Whether a failed load must replace what is on screen: nothing was loaded, or
 * the server says the viewer may no longer see it (401/403) or it is gone
 * (404). After any other failure the loaded data is still right, just not
 * fresh, so it stays and the error goes next to it.
 */
export function lostToError({ data, error }: Pick<FailedLoad, "data" | "error">): boolean {
  if (data === undefined) return true;
  return (
    error instanceof Error &&
    "status" in error &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

/** Repeats the request that failed: the next page, or the whole load. */
export function retryLoad(query: FailedLoad): void {
  if (query.isFetchNextPageError) query.fetchNextPage?.();
  else query.refetch();
}
