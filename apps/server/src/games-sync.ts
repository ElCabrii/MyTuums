import { parseArgs } from "node:util";
import { queueGamesSyncPg } from "@my-tuums/api/games-sync-queue";
import { PgTargetError } from "@my-tuums/db/target";

const usage = "Usage: pnpm --filter @my-tuums/server games:sync";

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
