import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db/pg";
import { ask } from "@my-tuums/db/pg-tool-confirm";
import {
  confirmTargetWrite,
  resolvePgTarget,
  targetLabel,
  PgTargetError,
  type PgTarget,
} from "@my-tuums/db/pg-target";
import { parseIgdbEnvCredentials } from "../src/igdb-credentials.js";
import {
  addGameToCatalog,
  createIgdbTransport,
  UnknownIgdbGameError,
} from "../src/pg/games-sync.js";
import type { IgdbTransport } from "../src/igdb.js";
import { createDirectoryStorage } from "../src/pg/directory-storage.js";

const usage =
  "Usage: PG_MEDIA_DIR=/path IGDB_CLIENT_ID=... IGDB_CLIENT_SECRET=... pnpm --filter @my-tuums/api games:add:pg <igdb-id>";

function readRootEnvFile(): string {
  try {
    return readFileSync(new URL("../../../.env", import.meta.url), "utf8");
  } catch {
    return "";
  }
}

export async function runAddGamePg(options: {
  target?: PgTarget;
  mediaDir: string;
  igdbId: number;
  clientId: string;
  clientSecret: string;
  transport?: IgdbTransport;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ status: string; name: string }> {
  const target = options.target ?? resolvePgTarget();
  const log = options.log ?? console.log;
  log(`Resources: ${targetLabel(target)} / ${options.mediaDir}`);
  await confirmTargetWrite(target, options.confirm ?? ask);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const result = await addGameToCatalog({
      db,
      storage: createDirectoryStorage(options.mediaDir),
      transport: options.transport ?? createIgdbTransport(),
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      igdbId: options.igdbId,
    });
    return { status: result.status, name: result.name };
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const parsed = parseArgs({ options: {}, allowPositionals: true });
    const id = Number(parsed.positionals[0]);
    if (parsed.positionals.length !== 1 || !/^\d+$/.test(parsed.positionals[0] ?? ""))
      throw new PgTargetError(usage);
    const mediaDir = process.env.PG_MEDIA_DIR;
    if (!mediaDir) throw new PgTargetError(usage);
    const fromFile = parseIgdbEnvCredentials(readRootEnvFile());
    const clientId = process.env.IGDB_CLIENT_ID ?? fromFile.clientId;
    const clientSecret = process.env.IGDB_CLIENT_SECRET ?? fromFile.clientSecret;
    if (!clientId || !clientSecret) throw new PgTargetError(usage);
    const result = await runAddGamePg({ mediaDir, igdbId: id, clientId, clientSecret });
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
