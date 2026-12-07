/**
 * Start the local Postgres 18 container (compose.postgres.yml) and drop every
 * leftover `mytuums_*_test` database. Run before `pnpm --filter @my-tuums/db
 * test:integration`; CI needs the same two commands after its existing steps. The
 * default `pnpm verify` does not need Docker.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dropStalePgTestDatabases } from "../src/testing/index.js";

const composeFile = fileURLToPath(new URL("../compose.postgres.yml", import.meta.url));

execFileSync("docker", ["compose", "-f", composeFile, "up", "-d", "--wait"], { stdio: "inherit" });
await dropStalePgTestDatabases();
console.log("Postgres test server ready on 127.0.0.1:55432");
