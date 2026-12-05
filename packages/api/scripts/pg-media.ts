import {
  maintenanceResourceNames,
  openMaintenanceMedia,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import {
  PgTargetError,
  assertToolTarget,
  targetConfirmation,
  targetLabel,
  type PgTarget,
} from "@my-tuums/db/pg-target";
import { createR2Storage } from "../src/r2-storage.js";
import type { ObjectStorageMaintenance } from "../src/object-storage.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * A delete pairing is only safe when the database and bucket are unambiguously
 * the same environment: both local, or an operator types BOTH the host and the
 * bucket. A local database with a remote bucket (or the reverse) is refused.
 */
export function mediaTargetsAgree(target: PgTarget, environment: MaintenanceEnvironment): boolean {
  return (environment === "local") === LOOPBACK.has(target.host);
}

export async function confirmMediaTarget(
  target: PgTarget,
  environment: MaintenanceEnvironment,
  confirm: (question: string) => Promise<string>,
): Promise<void> {
  if (!mediaTargetsAgree(target, environment)) {
    throw new PgTargetError(
      "The database and the media bucket are not the same environment; nothing was deleted or written.",
    );
  }
  // Preview and production share a host; the branch id tells them apart.
  const checked = environment === "local" ? "development" : environment;
  const record = assertToolTarget(checked, target);
  const expected = targetConfirmation(checked, target, record);
  const bucket = maintenanceResourceNames(environment).bucket;
  const answer = await confirm(
    environment === "local"
      ? `Write to ${targetLabel(target)} and ${bucket}? Type the host "${target.host}" to confirm: `
      : `Write to ${targetLabel(target)} and ${bucket}? Type "${expected}" to confirm: `,
  );
  if (answer.trim() !== expected) {
    throw new PgTargetError(
      "Confirmation did not match the database and bucket; nothing was written.",
    );
  }
}

export async function openMediaStorage(
  environment: MaintenanceEnvironment,
  remote: boolean,
): Promise<{ storage: ObjectStorageMaintenance; dispose: () => Promise<void> }> {
  const media = await openMaintenanceMedia(environment, remote);
  return { storage: createR2Storage(media.bucket), dispose: media.dispose };
}
