import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { createPgTestDatabase, pgTestUrl, type PgTestDatabase } from "./testing.js";

/**
 * Part 2's runtime proof: `pg` and the request-database helper inside workerd
 * (Miniflare) with `nodejs_compat`, against the Docker Postgres. The worker is
 * bundled by Wrangler exactly as a deployment would bundle it.
 */

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const tempDir = fileURLToPath(new URL("../../.workerd-pg-test", import.meta.url));

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  rmSync(tempDir, { recursive: true, force: true });
  await db.drop();
});

void test("the request helper opens two workerd connections and closes them", async () => {
  mkdirSync(tempDir, { recursive: true });
  writeFileSync(
    `${tempDir}/entry.js`,
    `import { sql } from "drizzle-orm";
import { withRequestDatabase } from "../src/pg/request-database.ts";

export default {
  async fetch(request) {
    const params = new URL(request.url).searchParams;
    const pgUrl = params.get("url");
    const app = params.get("app");
    const pids = await Promise.all([0, 1].map((index) =>
      withRequestDatabase(pgUrl, async (request) => {
        const db = await request.database();
        const { rows } = await db.execute(sql\`select pg_backend_pid() as pid\`);
        return Number(rows[0].pid);
      }, { applicationName: \`\${app}-\${index}\` }),
    ));
    const left = await withRequestDatabase(pgUrl, async (request) => {
      const db = await request.database();
      const { rows } = await db.execute(
        sql\`select count(*)::int as count from pg_stat_activity where application_name like \${app + "-%"}\`,
      );
      return Number(rows[0].count);
    }, { applicationName: \`check-\${app}\` });
    return Response.json({ pids, left });
  },
};
`,
  );
  writeFileSync(
    `${tempDir}/wrangler.jsonc`,
    JSON.stringify({
      name: "pg-request-test",
      main: "entry.js",
      compatibility_date: "2026-09-10",
      compatibility_flags: ["nodejs_compat"],
    }),
  );

  execFileSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "deploy",
      "--dry-run",
      "--config",
      `${tempDir}/wrangler.jsonc`,
      "--outdir",
      `${tempDir}/out`,
    ],
    { cwd: packageRoot, stdio: "pipe" },
  );

  const app = `mytuums-workerd-${Date.now()}`;
  const miniflare = new Miniflare({
    workers: [
      {
        config: {
          name: "pg-request-test",
          type: "worker",
          compatibilityDate: "2026-09-10",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "entry.js",
            modules: {
              "entry.js": {
                type: "esm",
                contents: readFileSync(`${tempDir}/out/entry.js`, "utf8"),
              },
            },
          },
        },
      },
    ],
  });

  try {
    await miniflare.ready;
    const query = new URLSearchParams({ url: pgTestUrl(db.name), app });
    const response = await miniflare.dispatchFetch(`http://worker.test/?${query.toString()}`);
    assert.equal(response.status, 200);
    // SAFETY: the worker source above returns exactly this JSON shape.
    const body = (await response.json()) as { pids: number[]; left: number };
    assert.equal(new Set(body.pids).size, 2, "workerd must open two distinct backends");
    assert.equal(body.left, 0, "workerd must close both backends");
  } finally {
    await miniflare.dispose();
  }
});
