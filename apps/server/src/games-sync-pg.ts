import { parseArgs } from "node:util";
import { queueGamesSyncPg } from "@my-tuums/api/pg/games-sync-queue";
import { PgTargetError } from "@my-tuums/db/pg-target";

const usage = "Usage: pnpm --filter @my-tuums/server games:sync:pg";

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    parseArgs({ options: {}, allowPositionals: false });
    await queueGamesSyncPg();
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Game sync request failed. Check DATABASE_URL and applied migrations.",
    );
    process.exitCode = 1;
  }
}

export { usage };
