import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";
import { createPgTestDatabase } from "@my-tuums/db/pg/testing";

/**
 * The minute job on Postgres. With maintenance mode on it must return before
 * opening a connection or writing an intent, because the copy is reading the
 * same database. Workflows already running are not touched — the operator
 * waits for them, and the Workflow suite covers their execution.
 */

const appsJobs = fileURLToPath(new URL("..", import.meta.url));
const adminUrl = new URL(
  process.env.PG_TEST_ADMIN_URL ?? "postgres://mytuums:mytuums_local_only@127.0.0.1:55432/postgres",
);
const databaseUrl = (name: string) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

function listening(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(Number(adminUrl.port || "5432"), adminUrl.hostname);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const reachable = await listening();

describe.skipIf(!reachable)("Postgres scheduled job in maintenance mode", () => {
  it("does nothing when writes are blocked", async () => {
    const outDir = join(tmpdir(), `mytuums-pg-jobs-${randomUUID()}`);
    execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "deploy",
        "--dry-run",
        "--outdir",
        outDir,
        "--config",
        "wrangler.pg.jsonc",
      ],
      { cwd: appsJobs, stdio: "pipe" },
    );
    const bundle = await readFile(join(outDir, "pg.js"), "utf8");

    const database = await createPgTestDatabase();
    const runtime = new Miniflare({
      // The only way to trigger `scheduled()` in workerd locally.
      unsafeTriggerHandlers: true,
      workers: [
        {
          config: {
            type: "worker",
            name: "pg-jobs",
            compatibilityDate: "2026-09-10",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "index.js",
              modules: { "index.js": { type: "esm", contents: bundle } },
            },
            env: {
              HYPERDRIVE: { type: "json", value: { connectionString: databaseUrl(database.name) } },
              MAINTENANCE_MODE: { type: "json", value: "writes-blocked" },
            },
            triggers: [{ type: "scheduled", schedule: "* * * * *" }],
          },
        },
      ],
    });
    try {
      const response = await runtime.dispatchFetch(
        `http://localhost/cdn-cgi/local/scheduled?time=${Date.now()}&format=json`,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const { rows } = await database.pool.query<{ n: number }>(
        "select count(*)::int as n from job_intent",
      );
      expect(rows[0]?.n).toBe(0);
    } finally {
      await runtime.dispose();
      await database.drop();
    }
  }, 120_000);
});
