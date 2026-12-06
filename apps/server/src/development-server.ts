import { fileURLToPath } from "node:url";
import {
  ensureDevelopmentService,
  developmentDatabaseUrl,
  prepareDevelopmentDatabase,
} from "@my-tuums/db/pg/development";
import { createDevelopmentPlatform } from "./development-platform.js";
import { createDevelopmentPlatformPg } from "./development-platform-pg.js";

// The one switch: `DEV_DATABASE=d1` keeps the old local D1/R2 stack until the
// Postgres move is final. Everything else uses the local Postgres container.
const useD1 = process.env.DEV_DATABASE === "d1";
const directory = fileURLToPath(new URL("../.wrangler/development", import.meta.url));

type Platform =
  | Awaited<ReturnType<typeof createDevelopmentPlatform>>
  | Awaited<ReturnType<typeof createDevelopmentPlatformPg>>;

async function start(): Promise<Platform> {
  if (useD1) return createDevelopmentPlatform(directory);
  await ensureDevelopmentService();
  const { fresh } = await prepareDevelopmentDatabase();
  const platform = await createDevelopmentPlatformPg(directory, developmentDatabaseUrl());
  if (fresh || (await platform.coversMissing())) await platform.seed();
  return platform;
}

let platform: Platform | undefined;
try {
  platform = await start();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local development failed to start.");
  process.exitCode = 1;
}
if (platform) {
  console.log(
    useD1
      ? "Local app and jobs ready on D1. Open http://localhost:5173; captured email: http://localhost:3001/__dev/emails"
      : "Local app and jobs ready on Postgres. Open http://localhost:5173; captured email: http://localhost:3001/__dev/emails",
  );
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= platform!.dispose();
    return closing;
  }
  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });
}
