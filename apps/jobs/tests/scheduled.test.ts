import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare, type WorkerdStructuredLog } from "miniflare";
import { describe, expect, it } from "vitest";
import { createPgTestDatabase } from "@my-tuums/db/testing";

/**
 * The minute job on Postgres. With maintenance mode on it must return before
 * opening a connection or writing an intent, because the copy is reading the
 * same database. Workflows already running are not touched — the operator
 * waits for them, and the Workflow suite covers their execution.
 * Each tick also leaves one heartbeat or one failure event for the alerts.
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

const bundle = reachable
  ? await (async () => {
      const outDir = join(tmpdir(), `mytuums-pg-jobs-${randomUUID()}`);
      try {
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
            "wrangler.jsonc",
          ],
          { cwd: appsJobs, stdio: "pipe" },
        );
        return await readFile(join(outDir, "index.js"), "utf8");
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    })()
  : "";

/** Fires one Cron tick and returns its status and everything it logged. */
async function tick(database: string, maintenanceMode: string) {
  const logs: WorkerdStructuredLog[] = [];
  const runtime = new Miniflare({
    // The only way to trigger `scheduled()` in workerd locally.
    unsafeTriggerHandlers: true,
    handleStructuredLogs: (log) => {
      logs.push(log);
    },
    workers: [
      {
        config: {
          name: "pg-jobs",
          compatibilityDate: "2026-12-08",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: bundle } },
          },
          env: {
            DATABASE_URL: { type: "json", value: databaseUrl(database) },
            MAINTENANCE_MODE: { type: "json", value: maintenanceMode },
            WEB_ORIGIN: { type: "json", value: "https://preview.mytuums.com" },
          },
          triggers: [{ type: "scheduled", schedule: "* * * * *" }],
        },
      },
    ],
  });
  try {
    // A full hour at which every daily job is due.
    const time = Date.UTC(2026, 8, 16, 5);
    const response = await runtime.dispatchFetch(
      `http://localhost/cdn-cgi/local/scheduled?time=${time}&format=json`,
    );
    const text = await response.text();
    // A failed tick logs its cause first; every tick ends on one of these two events.
    await expect.poll(() => JSON.stringify(logs)).toMatch(/jobs_cron_(heartbeat|failed)/);
    return { status: response.status, text, logs: JSON.stringify(logs) };
  } finally {
    await runtime.dispose();
  }
}

describe.skipIf(!reachable)("Postgres scheduled job", () => {
  it("does nothing but say so when writes are blocked", async () => {
    const database = await createPgTestDatabase();
    try {
      const { status, text, logs } = await tick(database.name, "writes-blocked");
      expect(status, text).toBe(200);
      expect(logs).toContain("jobs_cron_heartbeat");
      expect(logs).toContain("maintenance_skipped");
      const { rows } = await database.pool.query<{ n: number }>(
        "select count(*)::int as n from job_intent",
      );
      expect(rows[0]?.n).toBe(0);
    } finally {
      await database.drop();
    }
  }, 120_000);

  it("reports a tick that failed, without the reason's text", async () => {
    const { logs } = await tick("mytuums_missing_test", "off");
    expect(logs).toContain("jobs_cron_failed");
    expect(logs).toContain("EnvironmentIdentityError");
    expect(logs).not.toContain("jobs_cron_heartbeat");
    expect(logs).not.toContain("mytuums_missing_test");
    expect(logs).not.toContain(adminUrl.password);
  }, 120_000);
});
