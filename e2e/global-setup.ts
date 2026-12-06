import { seedGamesFixture } from "@my-tuums/api/pg/games-fixture";
import { createR2Storage } from "@my-tuums/api/cloudflare-app-pg";
import { testPgDatabase, testPlatform } from "./support/platform.js";
import { truncateAll } from "./support/db.js";
import { closeTestPlatform } from "./support/platform.js";

/** The test server applies migrations before readiness; setup resets and seeds its local bindings. */
export default async function globalSetup(): Promise<void> {
  try {
    await truncateAll();
    const { bucket } = await testPlatform();
    const storage = createR2Storage(bucket);
    await seedGamesFixture({ db: await testPgDatabase(), storage });
  } finally {
    await closeTestPlatform();
  }
}
