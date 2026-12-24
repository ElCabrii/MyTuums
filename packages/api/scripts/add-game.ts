import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import { ask } from "@my-tuums/db/confirm";
import { resolvePgTarget, targetLabel, PgTargetError, type PgTarget } from "@my-tuums/db/target";
import type { ObjectStorageMaintenance } from "../src/object-storage.js";
import { confirmMediaTarget, openMediaStorage } from "./media.js";
import { parseIgdbEnvCredentials } from "../src/igdb-credentials.js";
import { addGameToCatalog, createIgdbTransport, UnknownIgdbGameError } from "../src/games-sync.js";
import type { IgdbTransport } from "../src/igdb.js";

const usage =
  "Usage: IGDB_CLIENT_ID=... IGDB_CLIENT_SECRET=... pnpm --filter @my-tuums/api games:add <igdb-id> [--remote --environment=preview|production]";

function readRootEnvFile(): string {
  try {
    return readFileSync(new URL("../../../.env", import.meta.url), "utf8");
  } catch {
    return "";
  }
}

export async function runAddGamePg(options: {
  target?: PgTarget;
  environment?: MaintenanceEnvironment;
  remote?: boolean;
  storage?: ObjectStorageMaintenance;
  igdbId: number;
  clientId: string;
  clientSecret: string;
  transport?: IgdbTransport;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ status: string; name: string }> {
  const target = options.target ?? resolvePgTarget();
  const environment = options.environment ?? "local";
  const log = options.log ?? console.log;
  log(`Resources: ${targetLabel(target)} / ${environment}`);
  await confirmMediaTarget(target, environment, options.confirm ?? ask);
  // Opened only once confirmed: a refusal would leave its temporary folder and proxy open.
  const opened =
    options.storage === undefined
      ? await openMediaStorage(environment, options.remote ?? false)
      : undefined;
  const storage = options.storage ?? opened!.storage;
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const result = await addGameToCatalog({
      db,
      storage,
      transport: options.transport ?? createIgdbTransport(),
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      igdbId: options.igdbId,
    });
    return { status: result.status, name: result.name };
  } finally {
    await pool.end();
    await opened?.dispose();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const parsed = parseArgs({
      options: {
        environment: { type: "string", default: "local" },
        remote: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const id = Number(parsed.positionals[0]);
    if (parsed.positionals.length !== 1 || !/^\d+$/.test(parsed.positionals[0] ?? ""))
      throw new PgTargetError(usage);
    const fromFile = parseIgdbEnvCredentials(readRootEnvFile());
    const clientId = process.env.IGDB_CLIENT_ID ?? fromFile.clientId;
    const clientSecret = process.env.IGDB_CLIENT_SECRET ?? fromFile.clientSecret;
    if (!clientId || !clientSecret) throw new PgTargetError(usage);
    const remote = parsed.values.remote === true;
    const result = await runAddGamePg({
      environment: resolveMaintenanceEnvironment(parsed.values.environment, remote),
      remote,
      igdbId: id,
      clientId,
      clientSecret,
    });
    console.log(`Added ${result.name}.`);
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : error instanceof UnknownIgdbGameError
          ? error.message
          : "Game add failed. Check DATABASE_URL, PG_MEDIA_DIR, IGDB credentials and applied migrations.",
    );
    process.exitCode = 1;
  }
}
