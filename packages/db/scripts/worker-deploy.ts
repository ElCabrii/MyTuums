/**
 * The app and jobs Workers always get the maintenance mode explicitly. Without
 * `--maintenance` the deploy keeps the live mode (see `resolveMaintenance` in
 * deploy.ts), so neither a CI deploy nor a default can reopen writes mid-copy.
 */
export type MaintenanceMode = "off" | "writes-blocked";

export const MAINTENANCE_MODES = ["off", "writes-blocked"] as const;

/** Plan text only: the mode is not known until the first deploy step has read it. */
export const LIVE_MODE = "<live mode>";

export function workerDeployArgs(
  app: "@my-tuums/jobs" | "@my-tuums/server",
  config: string,
  maintenance: MaintenanceMode | typeof LIVE_MODE,
): string[] {
  return [
    "--filter",
    app,
    "exec",
    "wrangler",
    "deploy",
    "--config",
    config,
    "--var",
    `MAINTENANCE_MODE:${maintenance}`,
  ];
}
