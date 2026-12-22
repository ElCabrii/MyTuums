import { useEffect, useRef, type ReactNode } from "react";
import { Loader2, type LucideIcon } from "lucide-react";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { Button } from "@/components/ui/button";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

/**
 * The query-result fields the four-state skeleton reads. Every `atomWith*Query`
 * result is structurally assignable to this — infinite queries additionally
 * carry `hasNextPage`/`fetchNextPage`, plain queries don't, so both shapes are
 * covered.
 */
export interface PaginatedStateQuery {
  isPending: boolean;
  isError: boolean;
  error: { message?: string } | null;
  data?: unknown;
  hasNextPage?: boolean;
  isFetching?: boolean;
  isFetchingNextPage?: boolean;
  isFetchNextPageError?: boolean;
  refetch: () => void;
  fetchNextPage?: () => void;
}

/**
 * The paginated four-state skeleton shared by the feed, people list,
 * moderation views and search sections: loading spinner, `role="alert"` retry,
 * dashed empty state, and the "Load more" button. A failure after rows have
 * loaded keeps them and shows the alert below (see `lostToError` for the
 * exceptions), retrying whichever request failed.
 *
 * `isEmpty` and `children` stay at the call site because each site knows its
 * own data shape (infinite `.pages` vs plain `.items`) and its own row
 * renderer. Every class string is preserved from the sites this was extracted
 * from; only the text varies, through props.
 */
export function PaginatedState({
  query,
  errorMessage,
  emptyIcon: EmptyIcon,
  emptyMessage,
  isEmpty,
  emptyAction,
  listClassName,
  loadingFallback,
  autoLoad = false,
  children,
}: {
  query: PaginatedStateQuery;
  /** Fallback for the retry alert when `query.error.message` is empty. */
  errorMessage: string;
  /** The icon centred above the empty message. */
  emptyIcon: LucideIcon;
  emptyMessage: string;
  /** Whether the loaded data has no items — computed by the caller, which knows its own shape. */
  isEmpty: boolean;
  /** Rendered under `emptyMessage` — e.g. a "find people to follow" CTA. */
  emptyAction?: ReactNode;
  /** The class for the loaded-content wrapper (`space-y-*`). */
  listClassName?: string;
  /**
   * Replaces the centred spinner while the first page loads. Sites whose rows
   * have a fixed shape (the moderation desk) pass a skeleton of that shape so
   * the list does not jump when the data lands. The feeds pass an
   * approximate, fixed-height skeleton for the same reason at a coarser
   * grain: the spinner-to-feed jump was the largest layout shift on the cold
   * authenticated load (0.4.0), and reserving roughly a page beats measuring
   * exactly.
   */
  loadingFallback?: ReactNode;
  /** Load the next page near the viewport; retain the button for keyboard/manual use. */
  autoLoad?: boolean;
  /** The loaded rows, rendered between the wrapper and the "Load more" button. */
  children: ReactNode;
}) {
  if (query.isPending) {
    return (
      loadingFallback ?? (
        <div className="flex justify-center py-12">
          <Loader2 className="text-primary dark:text-link h-6 w-6 animate-spin motion-reduce:animate-none" />
        </div>
      )
    );
  }

  const errorText = query.error?.message || errorMessage;

  if (query.isError && (isEmpty || lostToError(query))) {
    return <LoadErrorAlert message={errorText} onRetry={() => void query.refetch()} />;
  }

  if (isEmpty) {
    return (
      <div className="border-border bg-card/40 rounded-xl border border-dashed p-10 text-center">
        <EmptyIcon className="text-muted-foreground/60 mx-auto mb-3 h-8 w-8" />
        <p className="text-muted-foreground text-sm">{emptyMessage}</p>
        {emptyAction && <div className="mt-4 flex justify-center">{emptyAction}</div>}
      </div>
    );
  }

  return (
    <div className={listClassName}>
      {children}

      {query.isError && (
        <LoadErrorAlert
          message={errorText}
          retrying={query.isFetching}
          onRetry={() =>
            void (query.isFetchNextPageError ? query.fetchNextPage?.() : query.refetch())
          }
        />
      )}
      {/* A failed next page waits for its retry: loading it again on sight would loop. */}
      {query.hasNextPage && !query.isFetchNextPageError && (
        <LoadMore query={query} autoLoad={autoLoad} />
      )}
    </div>
  );
}

function LoadMore({ query, autoLoad }: { query: PaginatedStateQuery; autoLoad: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { fetchNextPage, isFetching, isFetchingNextPage } = query;
  const busy = isFetching || isFetchingNextPage;

  useEffect(() => {
    const element = ref.current;
    if (!autoLoad || busy || !fetchNextPage || !element || !("IntersectionObserver" in globalThis))
      return;
    let requested = false;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting || requested) return;
        requested = true;
        observer.disconnect();
        void fetchNextPage();
      },
      { rootMargin: "400px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [autoLoad, busy, fetchNextPage]);

  return (
    <div ref={ref} className="flex justify-center pt-2">
      <Button
        variant="outline"
        size="sm"
        onClick={() => void fetchNextPage?.()}
        disabled={isFetchingNextPage}
        className="gap-2 rounded-full"
      >
        {isFetchingNextPage && <Loader2 className="animate-spin" data-icon="inline-start" />}
        <span>{m.common_load_more()}</span>
      </Button>
    </div>
  );
}
