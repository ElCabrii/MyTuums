/**
 * The app and jobs Workers always get the maintenance mode explicitly, so a
 * deploy during a copy can never reopen writes by falling back to the default.
 */
export type MaintenanceMode = "off" | "writes-blocked";

export const MAINTENANCE_MODES = ["off", "writes-blocked"] as const;

export function workerDeployArgs(
  app: "@my-tuums/jobs" | "@my-tuums/server",
  config: string,
  maintenance: MaintenanceMode,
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
