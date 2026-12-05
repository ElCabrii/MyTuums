import assert from "node:assert/strict";
import { test } from "node:test";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

/**
 * Plan 003 items 3 and 6: the Postgres configs must stay twins of the D1
 * configs. The only permitted differences are the database binding, the Worker
 * entry and placement near the database — a changed name, route, bucket,
 * Stream binding, Durable Object, service, var, workflow, cron or a leftover
 * Hyperdrive binding fails here.
 */
const root = fileURLToPath(new URL("../../../../", import.meta.url));

const cases = [
  { app: "server", target: "preview", entry: "worker/index-pg.ts" },
  { app: "server", target: "production", entry: "worker/index-pg.ts" },
  { app: "jobs", target: "preview", entry: "src/pg.ts" },
  { app: "jobs", target: "production", entry: "src/pg.ts" },
] as const;

interface WranglerConfig {
  main?: string;
  configPath?: string;
  userConfigPath?: string;
  d1_databases?: { binding: string; database_name: string }[];
  hyperdrive?: { binding: string; id: string }[];
  placement?: { region?: string };
}

function read(config: string): WranglerConfig {
  // SAFETY: Wrangler's own reader returns this configuration shape.
  return unstable_readConfig({ config }) as WranglerConfig;
}

/** The config without the three values a Postgres twin is allowed to change. */
function comparable(config: WranglerConfig): WranglerConfig {
  const copy = { ...config };
  delete copy.main;
  delete copy.configPath;
  delete copy.userConfigPath;
  delete copy.d1_databases;
  delete copy.placement;
  return copy;
}

void test("each Postgres config is its D1 twin minus D1, plus entry and placement", () => {
  for (const item of cases) {
    const directory = `${root}apps/${item.app}`;
    const d1 = read(`${directory}/wrangler.${item.target}.jsonc`);
    const pg = read(`${directory}/wrangler.${item.target}.pg.jsonc`);

    assert.deepEqual(comparable(pg), comparable(d1), `${item.app} ${item.target} drifted`);
    assert.deepEqual(pg.d1_databases ?? [], [], `${item.app} ${item.target} still binds D1`);
    assert.deepEqual(pg.hyperdrive ?? [], [], `${item.app} ${item.target} still binds Hyperdrive`);
    assert.ok(pg.main);
    assert.equal(relative(directory, pg.main), item.entry);
    assert.deepEqual(pg.placement, { region: "aws:eu-central-1" });
  }
});
