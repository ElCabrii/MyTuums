import { Component, type ReactNode } from "react";
import { ErrorBanner } from "@/components/error-banner";
import { Button } from "@/components/ui/button";
import { isChunkLoadFailure, reportClientError } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";

/**
 * Wraps a lazy `Suspense` so a chunk a newer deploy removed costs one control,
 * not the page. `React.lazy` keeps a rejected import for good, so the default
 * fallback offers a reload, as `RouteErrorPage` does.
 */
export class LazyErrorBoundary extends Component<
  { children: ReactNode; fallback?: ReactNode },
  { failed: boolean }
> {
  /** Read by `createReactErrorHooks`, which would otherwise report the error first. */
  readonly reportsOwnErrors = true;
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    if (isChunkLoadFailure(error)) {
      reportClientError({
        area: "ui",
        action: "chunk_load_failed",
        detailCode: "lazy_chunk",
        error,
      });
    } else {
      // The chunk arrived and what it rendered threw: a bug, not a stale deploy.
      reportClientError({ area: "ui", action: "lazy_render_failed", error });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return this.props.fallback === undefined ? <LazyLoadError /> : this.props.fallback;
  }
}

/** The failure in place of the content, with a reload and, when it can be dismissed, a close. */
export function LazyLoadError({ onClose }: { onClose?: () => void }) {
  return (
    <ErrorBanner
      message={m.common_something_went_wrong()}
      action={
        <div className="flex gap-2">
          <Button size="sm" onClick={() => window.location.reload()}>
            {m.common_try_again()}
          </Button>
          {onClose && (
            <Button size="sm" variant="outline" onClick={onClose}>
              {m.common_close()}
            </Button>
          )}
        </div>
      }
    />
  );
}
