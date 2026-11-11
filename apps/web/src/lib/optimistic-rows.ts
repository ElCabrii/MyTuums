import type { QueryClient } from "@tanstack/react-query";

/**
 * Entity-scoped rollback for optimistic row removals from paged list caches
 * (the same contract `post-cache.ts` follows for posts): the removal records
 * exactly the rows it took out and where they sat, and the rollback puts only
 * those rows back into whatever the cache holds now. Rows that arrived,
 * changed or left in the meantime are never rewritten, which a whole-value
 * snapshot restore cannot promise.
 */

type RowPage<T> = { items: T[] };
type RowCache<T> = { pages: Array<RowPage<T>> };

/** One removed row and the neighbours it sat between, within its own page. */
export interface RemovedRow<T> {
  queryKey: readonly unknown[];
  row: T;
  pageIndex: number;
  index: number;
  previousKey: string | undefined;
  nextKey: string | undefined;
}

/**
 * Cancels in-flight reads under `queryKey` (so a refetch cannot land after the
 * removal and resurrect the row), then removes every row matching `matches`
 * from each cached list under it. Cancellation is initiated first; the capture
 * and the write run synchronously with no `await` between them.
 */
export function removeRows<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  keyOf: (row: T) => string,
  matches: (row: T) => boolean,
): Array<RemovedRow<T>> {
  void queryClient.cancelQueries({ queryKey });
  const removed: Array<RemovedRow<T>> = [];
  for (const [key, data] of queryClient.getQueriesData<RowCache<T>>({ queryKey })) {
    if (!data) continue;
    let changed = false;
    const pages = data.pages.map((page, pageIndex) => {
      if (!page.items.some(matches)) return page;
      changed = true;
      page.items.forEach((row, index) => {
        if (!matches(row)) return;
        const previous = page.items[index - 1];
        const next = page.items[index + 1];
        removed.push({
          queryKey: key,
          row,
          pageIndex,
          index,
          previousKey: previous ? keyOf(previous) : undefined,
          nextKey: next ? keyOf(next) : undefined,
        });
      });
      return { ...page, items: page.items.filter((row) => !matches(row)) };
    });
    if (changed) queryClient.setQueryData<RowCache<T>>(key, { ...data, pages });
  }
  return removed;
}

/**
 * Puts back only the rows {@link removeRows} took out. A row already present
 * is left alone. Otherwise it goes after the neighbour that preceded it, else
 * before the one that followed it, else at its old index — in its own page,
 * clamped to the pages the cache holds now.
 */
export function restoreRows<T>(
  queryClient: QueryClient,
  removed: Array<RemovedRow<T>>,
  keyOf: (row: T) => string,
): void {
  for (const entry of removed) {
    queryClient.setQueryData<RowCache<T>>(entry.queryKey, (data) => {
      if (!data || data.pages.length === 0) return data;
      const rowKey = keyOf(entry.row);
      if (data.pages.some((page) => page.items.some((item) => keyOf(item) === rowKey))) {
        return data;
      }
      const pageIndex = Math.min(entry.pageIndex, data.pages.length - 1);
      return {
        ...data,
        pages: data.pages.map((page, index) => {
          if (index !== pageIndex) return page;
          const after = entry.previousKey
            ? page.items.findIndex((item) => keyOf(item) === entry.previousKey)
            : -1;
          const before = entry.nextKey
            ? page.items.findIndex((item) => keyOf(item) === entry.nextKey)
            : -1;
          let at = Math.min(entry.index, page.items.length);
          if (after !== -1) at = after + 1;
          else if (before !== -1) at = before;
          return {
            ...page,
            items: [...page.items.slice(0, at), entry.row, ...page.items.slice(at)],
          };
        }),
      };
    });
  }
}
