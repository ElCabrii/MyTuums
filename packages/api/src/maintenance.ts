/**
 * Maintenance mode's one definition, read by the app and the jobs Worker.
 * While it is on, reads work and every write answers 503; the operator deploys
 * with `MAINTENANCE_MODE:writes-blocked` and again with `off`. See
 * docs/operations.md.
 */

/** The Worker variable every entrypoint reads. */
export const MAINTENANCE_MODE = "MAINTENANCE_MODE";

/** The only on value; absent, `off` and anything else mean normal operation. */
export const MAINTENANCE_WRITES_BLOCKED = "writes-blocked";

export function isWritesBlocked(value: string | undefined): boolean {
  return value === MAINTENANCE_WRITES_BLOCKED;
}

/** Shown by the web app's existing error displays; also the 503 JSON body. */
export const MAINTENANCE_MESSAGE =
  "MyTuums is being moved. Browsing still works, but changes are paused for a few minutes.";

export const MAINTENANCE_RETRY_AFTER_SECONDS = 60;
