/**
 * Start the local Postgres 18 container (compose.postgres.yml) and drop every
 * leftover `mytuums_*_test` database. Run before `pnpm --filter @my-tuums/db
 * test:integration`; CI needs the same two commands after its existing steps. The
 * default `pnpm verify` does not need Docker.
 *
 * `PG_TEST_PORT=0` (CI) takes a free host port, so runs side by side cannot
 * collide, and hands its address to the job's later steps.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dropStalePgTestDatabases, pgTestAdminUrl } from "../src/testing/index.js";

const composeFile = fileURLToPath(new URL("../compose.postgres.yml", import.meta.url));
const compose = (...args: string[]) => ["compose", "-f", composeFile, ...args];

execFileSync("docker", compose("up", "-d", "--wait", "--wait-timeout", "120"), {
  stdio: "inherit",
});
if (process.env.PG_TEST_PORT === "0") {
  const url = new URL(pgTestAdminUrl());
  url.host = execFileSync("docker", compose("port", "postgres", "5432"), {
    encoding: "utf8",
  }).trim();
  process.env.PG_TEST_ADMIN_URL = url.href;
  if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `PG_TEST_ADMIN_URL=${url.href}\n`);
}
await dropStalePgTestDatabases();
console.log(`Postgres test server ready on ${new URL(pgTestAdminUrl()).host}`);
