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
import { readMediaReferences } from "../src/pg/media-intents.js";
import { reconcileMedia } from "../src/reconcile-media.js";
import { createDirectoryStorage } from "../src/pg/directory-storage.js";

const usage = "Usage: PG_MEDIA_DIR=/path pnpm --filter @my-tuums/api reconcile:media:pg";

export async function runReconcileMediaPg(options: {
  target?: PgTarget;
  mediaDir: string;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ listed: number; deleted: number }> {
  const target = options.target ?? resolvePgTarget();
  const log = options.log ?? console.log;
  log(`Resources: ${targetLabel(target)} / ${options.mediaDir}`);
  await confirmTargetWrite(target, options.confirm ?? ask);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const { listed, deleted } = await reconcileMedia({
      storage: createDirectoryStorage(options.mediaDir),
      readReferences: () => readMediaReferences(db),
    });
    log(`Done: listed ${listed}, deleted ${deleted}, kept ${listed - deleted}.`);
    return { listed, deleted };
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    parseArgs({ options: {}, allowPositionals: false });
    const mediaDir = process.env.PG_MEDIA_DIR;
    if (!mediaDir) throw new PgTargetError(usage);
    await runReconcileMediaPg({ mediaDir });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Media reconciliation failed. Check DATABASE_URL, PG_MEDIA_DIR and applied migrations.",
    );
    process.exitCode = 1;
  }
}
