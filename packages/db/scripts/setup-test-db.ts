/**
 * Start the local Postgres 18 and PgBouncer containers (compose.postgres.yml) and drop the
 * test databases this checkout left behind. Run before `pnpm --filter @my-tuums/db
 * test:integration`; CI needs the same two commands after its existing steps.
 * `pnpm verify` runs this itself; `pnpm verify:ci` does not need Docker.
 *
 * `PG_TEST_PORT=0` (CI) takes free host ports, so runs side by side cannot
 * collide, and hands both addresses to the job's later steps.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dropStalePgTestDatabases, pgTestAdminUrl, pgTestPoolerUrl } from "../src/testing/index.js";

const composeFile = fileURLToPath(new URL("../compose.postgres.yml", import.meta.url));
const compose = (...args: string[]) => ["compose", "-f", composeFile, ...args];

const freePorts = process.env.PG_TEST_PORT === "0";
if (freePorts) process.env.PG_TEST_POOLER_PORT = "0";
execFileSync("docker", compose("up", "-d", "--wait", "--wait-timeout", "120"), {
  stdio: "inherit",
});
/** Points one address at the port Docker picked, here and in the job's later steps. */
function useFreePort(variable: string, address: string, service: string) {
  const url = new URL(address);
  url.host = execFileSync("docker", compose("port", service, "5432"), { encoding: "utf8" }).trim();
  process.env[variable] = url.href;
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${variable}=${url.href}\n`);
}
if (freePorts) {
  useFreePort("PG_TEST_ADMIN_URL", pgTestAdminUrl(), "postgres");
  useFreePort("PG_TEST_POOLER_URL", pgTestPoolerUrl(), "pgbouncer");
}
await dropStalePgTestDatabases();
console.log(`Postgres test server ready on ${new URL(pgTestAdminUrl()).host}`);
