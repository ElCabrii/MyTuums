import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { createPgTestDatabase, pgTestUrl, type PgTestDatabase } from "./testing/index.js";

/**
 * Part 2's runtime proof: `pg` and the request-database helper inside workerd
 * (Miniflare) with `nodejs_compat`, against the Docker Postgres. The worker is
 * bundled by Wrangler exactly as a deployment would bundle it.
 */

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const tempDir = fileURLToPath(new URL("../.workerd-pg-test", import.meta.url));

let db: PgTestDatabase;
let miniflare: Miniflare;
before(async () => {
  db = await createPgTestDatabase();
  miniflare = bundledWorker();
  await miniflare.ready;
});
after(async () => {
  await miniflare?.dispose();
  rmSync(tempDir, { recursive: true, force: true });
  await db.drop();
});

function bundledWorker(): Miniflare {
  mkdirSync(tempDir, { recursive: true });
  writeFileSync(
    `${tempDir}/entry.js`,
    `import { sql } from "drizzle-orm";
import { withRequestDatabase } from "../src/request-database.ts";

export default {
  async fetch(request) {
    const { pathname, searchParams: params } = new URL(request.url);
    const pgUrl = params.get("url");
    if (pathname === "/connect") {
      return withRequestDatabase(pgUrl, ({ db }) => db.execute(sql\`select 1\`), {
        connectionTimeoutMillis: 500,
      }).then(() => new Response("connected"), (error) => new Response(error.cause.name));
    }
    const app = params.get("app");
    const pids = await Promise.all([0, 1].map((index) =>
      withRequestDatabase(pgUrl, async (request) => {
        const { db } = request;
        const { rows } = await db.execute(sql\`select pg_backend_pid() as pid\`);
        return Number(rows[0].pid);
      }, { applicationName: \`\${app}-\${index}\` }),
    ));
    const left = await withRequestDatabase(pgUrl, async (request) => {
      const { db } = request;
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
      compatibility_date: "2026-12-08",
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

  return new Miniflare({
    workers: [
      {
        config: {
          name: "pg-request-test",
          compatibilityDate: "2026-12-08",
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
}

const ask = (path: string, params: Record<string, string>) =>
  miniflare.dispatchFetch(`http://worker.test${path}?${new URLSearchParams(params).toString()}`);

void test("the request helper opens two workerd connections and closes them", async () => {
  const app = `mytuums-workerd-${Date.now()}`;
  const response = await ask("/", { url: pgTestUrl(db.name), app });
  assert.equal(response.status, 200);
  // SAFETY: the worker source above returns exactly this JSON shape.
  const body = (await response.json()) as { pids: number[]; left: number };
  assert.equal(new Set(body.pids).size, 2, "workerd must open two distinct backends");
  assert.equal(body.left, 0, "workerd must close both backends");
});

// pg-cloudflare's socket reports "close" only once it has opened (socket-cork.ts).
const unanswered = "connecting ends on time while the server leaves the TLS handshake unanswered";
void test(unanswered, { timeout: 10_000 }, async (t) => {
  // Agrees to TLS and then says nothing. A server that never answers at all does not show the bug.
  const silent = createServer((client) => {
    client.on("error", () => {}).once("data", () => client.write("S"));
  });
  await once(silent.listen(0, "127.0.0.1"), "listening");
  t.after(() => silent.close());
  // SAFETY: a TCP server that is listening always has an AddressInfo.
  const { port } = silent.address() as AddressInfo;

  const started = Date.now();
  const response = await ask("/connect", {
    url: `postgres://user:password@127.0.0.1:${port}/postgres?sslmode=require`,
  });
  const took = Date.now() - started;
  assert.equal(await response.text(), "DatabaseConnectionError");
  assert.ok(took >= 500, `a wrong setting would fail the same way, but at once (${took} ms)`);
  assert.ok(took < 3_000, `the connection outlived its 500 ms (${took} ms)`);
});
