import { Miniflare, type WorkerOptions } from "miniflare";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPgDatabase, createPgPool, type PgDatabase } from "@my-tuums/db/pg";
import { pgTestUrl } from "@my-tuums/db/pg/testing";
import { createDatabase } from "@my-tuums/db";
import { E2E_BUCKET_NAME, E2E_DATABASE_ID, E2E_PG_DATABASE } from "../constants.js";

/** Which store this run uses. Postgres is the default; `E2E_DATABASE=d1` keeps D1. */
export const e2eStore: "d1" | "pg" = process.env.E2E_DATABASE === "d1" ? "d1" : "pg";

// The two stores never share miniflare storage: a Postgres run's R2-only
// runtime corrupted the D1 database files when they lived in one root.
const rootName = e2eStore === "d1" ? "e2e_test" : "e2e_pg_test";
const root = fileURLToPath(new URL(`../.wrangler/${rootName}`, import.meta.url));

export function assertTestPlatform(): void {
  if (
    !E2E_DATABASE_ID.endsWith("_test") ||
    !E2E_BUCKET_NAME.endsWith("_test") ||
    basename(root) !== rootName
  ) {
    throw new Error("Refusing to use non-test platform resources.");
  }
  if (e2eStore === "pg") {
    if (!E2E_PG_DATABASE.endsWith("_test")) throw new Error("Refusing a non-test database name.");
    // Throws unless the host is loopback and the name ends in `_test`.
    pgTestUrl(E2E_PG_DATABASE);
  }
}

/** Share local storage through its registry owner, not concurrent SQLite file access. */
export async function createE2eRuntime(workers: WorkerOptions[], port = 0) {
  assertTestPlatform();
  await mkdir(join(root, "instances"), { recursive: true });
  const isolated = await mkdtemp(join(root, "instances", "client-"));
  const runtime = new Miniflare({
    host: "127.0.0.1",
    port,
    unsafeEnableSharedStorage: true,
    resourcePersistencePath: join(root, "resources"),
    isolatedResourcePersistencePath: isolated,
    unsafeDevRegistryPath: join(root, "registry"),
    workers,
  });
  async function dispose() {
    try {
      await runtime.dispose();
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  }
  try {
    await runtime.ready;
    return { runtime, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function workerConfig(
  name: string,
  env: NonNullable<WorkerOptions["config"]>["env"],
): WorkerOptions {
  return {
    config: {
      name,
      type: "worker",
      compatibilityDate: "2026-09-11",
      manifest: {
        mainModule: "index.js",
        modules: {
          "index.js": {
            type: "esm",
            contents: "export default { fetch() { return new Response(null, { status: 404 }); } }",
          },
        },
      },
      env,
    },
  };
}

async function connectD1() {
  const local = await createE2eRuntime([
    workerConfig("e2e-fixtures", {
      DB: { type: "d1", id: E2E_DATABASE_ID },
      MEDIA: { type: "r2", name: E2E_BUCKET_NAME, jurisdiction: "eu" },
    }),
  ]);
  try {
    const binding = await local.runtime.getD1Database("DB", "e2e-fixtures");
    const bucket = await local.runtime.getR2Bucket("MEDIA", "e2e-fixtures");
    return { db: createDatabase(binding), bucket, dispose: local.dispose };
  } catch (error) {
    await local.dispose();
    throw error;
  }
}

/**
 * Postgres runs share one database named by the E2E server, which creates and
 * migrates it. This process only opens a pool; the R2 bucket still comes from
 * miniflare's shared local storage.
 */
async function connectPg() {
  const local = await createE2eRuntime([
    workerConfig("e2e-fixtures", {
      MEDIA: { type: "r2", name: E2E_BUCKET_NAME, jurisdiction: "eu" },
    }),
  ]);
  try {
    const bucket = await local.runtime.getR2Bucket("MEDIA", "e2e-fixtures");
    const pool = createPgPool(pgTestUrl(E2E_PG_DATABASE));
    const pgDb = createPgDatabase(pool);
    return {
      // SAFETY: the D1 database helpers only run when e2eStore is "d1"; this
      // value is never read in a Postgres run.
      db: undefined as never,
      pgDb,
      bucket,
      dispose: async () => {
        await pool.end();
        await local.dispose();
      },
    };
  } catch (error) {
    await local.dispose();
    throw error;
  }
}

let platform: ReturnType<typeof connectD1> | ReturnType<typeof connectPg> | undefined;
export function testPlatform() {
  if (!platform) {
    assertTestPlatform();
    platform = e2eStore === "d1" ? connectD1() : connectPg();
  }
  return platform;
}

/** The Postgres handle for the helpers, refusing a D1 run. */
export async function testPgDatabase(): Promise<PgDatabase> {
  const current = await testPlatform();
  if (!("pgDb" in current)) throw new Error("E2E_DATABASE=d1 has no Postgres database.");
  return current.pgDb;
}

/** The setup process and each Playwright worker release their own registry client. */
export async function closeTestPlatform() {
  const current = platform;
  platform = undefined;
  await (await current)?.dispose();
}
