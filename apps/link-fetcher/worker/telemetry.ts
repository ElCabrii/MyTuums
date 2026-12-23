import { emitStructuredEvent, reportBackendFailure } from "@my-tuums/observability";

const SIGTERM_EXIT = 143;
const SIGKILL_EXIT = 137;
/**
 * The Container's answer for a dead or refused link: the site's fault, so a `warn`.
 * Workers Issues can still group it, because it indexes any 5xx a Worker returns.
 */
const DEAD_LINK_STATUS = 502;

/** Runs one call and logs a failed answer, never the target it was for. */
export async function observeLinkFetch(
  operation: string,
  call: () => Promise<Response>,
): Promise<Response> {
  const started = Date.now();
  const base = { service: "link-fetcher", component: "service", operation } as const;
  try {
    const response = await call();
    if (response.status >= 400)
      emitStructuredEvent({
        ...base,
        event: response.status >= 500 ? "link_fetch_failed" : "link_fetch_rejected",
        level: response.status >= 500 && response.status !== DEAD_LINK_STATUS ? "error" : "warn",
        status: response.status,
        statusClass: `${Math.floor(response.status / 100)}xx`,
        durationMs: Date.now() - started,
      });
    return response;
  } catch (error) {
    reportBackendFailure(
      { ...base, event: "link_fetch_failed", durationMs: Date.now() - started },
      error,
    );
    throw error;
  }
}

/** Logs how one Container ends, telling a crash from the stop that follows idle time. */
export class ContainerLog {
  #idle = false;

  started(): void {
    this.#idle = false;
  }

  idle(): void {
    this.#idle = true;
  }

  /**
   * The server exits 0 on the idle SIGTERM. 143 (ended by SIGTERM itself) and 137 (a forced
   * SIGKILL) after idle time are still ordinary stops, not crashes.
   * shortcut: `#idle` is in memory, so an idle SIGKILL after an eviction logs as
   * an error; store it if that shows up in Issues.
   */
  stopped(exitCode: number, reason: string): void {
    const expected =
      exitCode === 0 || exitCode === SIGTERM_EXIT || (this.#idle && exitCode === SIGKILL_EXIT);
    emitStructuredEvent({
      event: "link_fetcher_container_stopped",
      level: expected ? "info" : "error",
      service: "link-fetcher",
      component: "container",
      exitCode,
      reason,
    });
  }

  failed(cause: unknown): void {
    reportBackendFailure(
      { event: "link_fetcher_container_error", service: "link-fetcher", component: "container" },
      cause,
    );
  }
}
