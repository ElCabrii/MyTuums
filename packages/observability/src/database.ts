import { safeErrorDetails } from "./errors.js";
import { emitStructuredEvent, type ObservabilityEvent } from "./events.js";

/**
 * Reports failed and slow queries, which nothing at Cloudflare sees through raw
 * `pg`. `operation` must be a fixed name such as "select", never SQL.
 */
export function createDatabaseQueryTracer({
  service,
  slowQueryMs = 500,
  emit = emitStructuredEvent,
}: {
  service: "server" | "jobs";
  slowQueryMs?: number;
  emit?: (event: ObservabilityEvent) => void;
}): <T>(operation: string, run: () => Promise<T>) => Promise<T> {
  const report = (event: ObservabilityEvent) => {
    try {
      emit(event);
    } catch {
      // Telemetry cannot fail a query or replace its error.
    }
  };
  return async (operation, run) => {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const result = await run();
      const durationMs = elapsed();
      if (durationMs >= slowQueryMs) {
        report({ event: "db_slow_query", level: "warn", service, operation, durationMs });
      }
      return result;
    } catch (error) {
      const { errorClass, dbCode } = safeErrorDetails(error);
      report({
        event: "db_query_failed",
        level: "error",
        service,
        operation,
        durationMs: elapsed(),
        errorClass,
        dbCode,
      });
      throw error;
    }
  };
}
