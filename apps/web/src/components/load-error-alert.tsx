import { useLayoutEffect, useRef } from "react";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { retryLoad, type FailedLoad } from "@/lib/load-error";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";

/**
 * A failed load with its retry: alone when nothing loaded, or beside data that
 * stays.
 *
 * The alert disappears when a retry succeeds, which would drop keyboard focus
 * to the top of the page. If its button had focus, focus moves to what now
 * stands in the alert's place: the first new row, or the content under it.
 */
export function LoadErrorAlert({
  message,
  query,
  className,
}: {
  message: string;
  query: FailedLoad;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const hasData = query.data !== undefined;

  useLayoutEffect(() => {
    const alert = ref.current;
    return () => {
      if (!alert?.contains(document.activeElement)) return;
      const before = alert.previousElementSibling;
      const parent = alert.parentElement;
      // After this commit, when the retried content is in the document.
      queueMicrotask(() => {
        // With nothing loaded, only a skeleton follows, and it is about to go.
        const target = (hasData && before?.nextElementSibling) || parent;
        if (!(target instanceof HTMLElement) || document.activeElement !== document.body) return;
        if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      });
    };
  }, [hasData]);

  return (
    <div
      ref={ref}
      role="alert"
      className={cn(
        // `col-span-full`: a grid of cards gives it a whole row.
        "border-destructive/20 bg-destructive/10 text-destructive col-span-full flex items-start gap-3 rounded-xl border p-4 text-sm",
        className,
      )}
    >
      <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="space-y-2">
        {/* A new element per failure: the same words again are then announced again. */}
        <p key={query.errorUpdateCount}>{message}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => retryLoad(query)}
          disabled={query.isFetching}
          focusableWhenDisabled
          // Still focusable, so not `:disabled`: dim it through the ARIA state.
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
        >
          {m.common_try_again()}
        </Button>
      </div>
    </div>
  );
}
