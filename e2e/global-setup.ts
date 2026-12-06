import { seedGamesFixture } from "@my-tuums/api/games-fixture";
import { seedGamesFixture as seedGamesFixturePg } from "@my-tuums/api/pg/games-fixture";
import { createR2Storage } from "@my-tuums/api/cloudflare-app";
import { e2eStore, testPgDatabase } from "./support/platform.js";
import { truncateAll } from "./support/db.js";
import { closeTestPlatform, testPlatform } from "./support/platform.js";

/** The test server applies migrations before readiness; setup resets and seeds its local bindings. */
export default async function globalSetup(): Promise<void> {
  try {
    await truncateAll();
    const { db, bucket } = await testPlatform();
    const storage = createR2Storage(bucket);
    if (e2eStore === "d1") {
      await seedGamesFixture({ db, storage });
    } else {
      await seedGamesFixturePg({ db: await testPgDatabase(), storage });
    }
  } finally {
    await closeTestPlatform();
  }
}
