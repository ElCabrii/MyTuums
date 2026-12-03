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
import { seedGamesFixture } from "../src/pg/games-fixture.js";
import { createDirectoryStorage } from "../src/pg/directory-storage.js";

export async function runSeedGamesPg(options: {
  target?: PgTarget;
  mediaDir?: string | null;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ seeded: number; coversUploaded: number }> {
  const target = options.target ?? resolvePgTarget();
  const log = options.log ?? console.log;
  log(`Resources: ${targetLabel(target)}${options.mediaDir ? ` / ${options.mediaDir}` : ""}`);
  await confirmTargetWrite(target, options.confirm ?? ask);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const result = await seedGamesFixture({
      db,
      storage: options.mediaDir ? createDirectoryStorage(options.mediaDir) : null,
    });
    log(`Seeded ${result.seeded} games (${result.coversUploaded} covers uploaded).`);
    return result;
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    parseArgs({ options: {}, allowPositionals: false });
    await runSeedGamesPg({ mediaDir: process.env.PG_MEDIA_DIR ?? null });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Game seeding failed. Check DATABASE_URL, PG_MEDIA_DIR and applied migrations.",
    );
    process.exitCode = 1;
  }
}
