import { fileURLToPath } from "node:url";
import {
  ensureDevelopmentService,
  developmentDatabaseUrl,
  prepareDevelopmentDatabase,
} from "@my-tuums/db/pg/development";
import { createDevelopmentPlatform } from "./development-platform.js";

const directory = fileURLToPath(new URL("../.wrangler/development", import.meta.url));

async function start() {
  await ensureDevelopmentService();
  const { fresh } = await prepareDevelopmentDatabase();
  const platform = await createDevelopmentPlatform(directory, developmentDatabaseUrl());
  if (fresh || (await platform.coversMissing())) await platform.seed();
  return platform;
}

let platform: Awaited<ReturnType<typeof start>> | undefined;
try {
  platform = await start();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local development failed to start.");
  process.exitCode = 1;
}
if (platform) {
  console.log(
    "Local app and jobs ready on Postgres. Open http://localhost:5173; captured email: http://localhost:3001/__dev/emails",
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
