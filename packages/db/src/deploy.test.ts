import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertDatabaseSecret,
  assertMarkers,
  assertMigrationTarget,
  PgDeployError,
  pgDeploySteps,
  readPgEnvironments,
  secretNames,
  type PgDeployInput,
  type PgEnvironment,
} from "../scripts/deploy.js";
import type { PgTarget } from "../scripts/target.js";

const environment: PgEnvironment = {
  host: "db.example.test",
  branch: "previewbranch1",
  appRole: "mytuums_test_app",
};
const migrationTarget: PgTarget = {
  url: "postgres://postgres.previewbranch1:do-not-print@db.example.test/mytuums",
  host: "db.example.test",
  database: "mytuums",
  direct: true,
};

function input(overrides: Partial<PgDeployInput> = {}): PgDeployInput {
  return {
    target: "preview",
    environment,
    bucketName: "mytuums-preview-media",
    webOrigin: "https://preview.mytuums.com",
    migrationTarget,
    maintenance: "off",
    ...overrides,
  };
}

const descriptions = (value: PgDeployInput) =>
  pgDeploySteps(value, "/staged-web-assets").map((step) => step.description);

void test("the committed file records both environments' branches and app logins", () => {
  const environments = readPgEnvironments();
  // PlanetScale names managed logins pscale_api_<id>.
  assert.equal(environments.production.appRole, "pscale_api_wji0j1fn49e9");
  assert.equal(environments.preview.appRole, "pscale_api_ebowcjhh0opt");
  // Both branches share one host; PlanetScale routes by the branch id in the user name.
  assert.equal(environments.preview.host, environments.production.host);
  assert.notEqual(environments.preview.branch, environments.production.branch);
  // Connections are direct through PgBouncer now; no Hyperdrive id is recorded.
  assert.equal("hyperdriveId" in environments.preview, false);
  assert.equal("hyperdriveId" in environments.production, false);
});

void test("the preview plan checks markers, secrets and then migrates, grants, marks the bucket and deploys jobs before the app", () => {
  const plan = descriptions(input());
  assert.match(plan[0] ?? "", /check preview database and bucket identity markers/u);
  assert.match(plan[1] ?? "", /check mytuums-preview-app has the DATABASE_URL secret/u);
  assert.match(plan[2] ?? "", /check mytuums-preview-jobs has the DATABASE_URL secret/u);
  assert.equal(plan[3], "pnpm build");
  assert.ok(plan.every((step) => !step.includes("c42a723") && !step.includes("--assets")));
  assert.ok(plan.some((step) => step.includes("link-fetcher")));
  const migrate = plan.findIndex((step) => step.includes("Postgres migrations"));
  const grant = plan.findIndex((step) => step.includes("grant app role mytuums_test_app"));
  const marker = plan.findIndex((step) => step.includes("r2 object put"));
  const jobs = plan.findIndex((step) => step.includes("@my-tuums/jobs"));
  const app = plan.findIndex((step) => step.includes("@my-tuums/server"));
  assert.ok(migrate < grant && grant < marker && marker < jobs && jobs < app);
  assert.ok(plan[app]?.includes("wrangler.preview.jsonc"));
  assert.ok(plan.at(-1)?.includes("verify https://preview.mytuums.com/health through Access"));
  assert.ok(plan.every((step) => !step.includes("do-not-print")));
});

void test("both Workers get the maintenance mode explicitly: off by default, or writes blocked", () => {
  const workers = (plan: string[]) =>
    plan.filter((step) => /@my-tuums\/(jobs|server) exec wrangler deploy/u.test(step));
  const open = workers(descriptions(input()));
  assert.equal(open.length, 2);
  for (const step of open) assert.ok(step.endsWith("--var MAINTENANCE_MODE:off"), step);
  const blocked = workers(descriptions(input({ maintenance: "writes-blocked" })));
  assert.equal(blocked.length, 2);
  for (const step of blocked)
    assert.ok(step.endsWith("--var MAINTENANCE_MODE:writes-blocked"), step);
});

void test("production stages previous web assets before any writes and uses them only for the app deploy", () => {
  const plan = descriptions(
    input({
      target: "production",
      environment: { ...environment },
      bucketName: "mytuums-production-media",
      webOrigin: "https://mytuums.com",
    }),
  );
  assert.ok(
    plan.some((step) => step.includes("check mytuums-production-app has the DATABASE_URL secret")),
  );
  assert.equal(plan[3], "pnpm build");
  assert.match(plan[4] ?? "", /stage the production web build with the hashed assets of c42a723/u);
  assert.match(plan[5] ?? "", /@my-tuums\/link-fetcher exec wrangler deploy/u);
  assert.deepEqual(
    plan.filter((step) => step.includes("--assets")),
    [
      "pnpm --filter @my-tuums/server exec wrangler deploy --config wrangler.production.jsonc --var MAINTENANCE_MODE:off --assets /staged-web-assets",
    ],
  );
  assert.ok(plan.some((step) => step.includes("record environment production")));
  assert.ok(plan.some((step) => step.includes("@my-tuums/branding")));
  assert.ok(plan.at(-1)?.includes("wait for https://mytuums.com/health to report ok"));
});

void test("a missing DATABASE_URL secret refuses and names the Worker", () => {
  assert.doesNotThrow(() =>
    assertDatabaseSecret("mytuums-preview-app", ["DATABASE_URL", "BETTER_AUTH_SECRET"]),
  );
  assert.throws(
    () => assertDatabaseSecret("mytuums-preview-app", ["BETTER_AUTH_SECRET"]),
    (error: Error) => error instanceof PgDeployError && /mytuums-preview-app/u.test(error.message),
  );
});

void test("wrangler secret list output is read for names only", () => {
  assert.deepEqual(
    secretNames(JSON.stringify([{ name: "DATABASE_URL", type: "secret_text" }, { name: "X" }])),
    ["DATABASE_URL", "X"],
  );
  assert.throws(() => secretNames("not json"), PgDeployError);
});

void test("an unrecorded, mismatched or pooled migration target refuses", () => {
  assert.throws(() =>
    assertMigrationTarget("preview", migrationTarget, { ...environment, host: "<record it>" }),
  );
  assert.throws(() =>
    assertMigrationTarget(
      "preview",
      { ...migrationTarget, host: "other.example.test" },
      environment,
    ),
  );
  assert.throws(() =>
    assertMigrationTarget("preview", { ...migrationTarget, direct: false }, environment),
  );
  assert.doesNotThrow(() => assertMigrationTarget("preview", migrationTarget, environment));
});

void test("a login for another branch on the same host refuses", () => {
  // PlanetScale routes by the branch id after the dot in the user name, so
  // preview and production can share one host.
  for (const user of ["postgres.productionbranch", "postgres", "previewbranch1"]) {
    assert.throws(
      () =>
        assertMigrationTarget(
          "preview",
          { ...migrationTarget, url: `postgres://${user}:do-not-print@db.example.test/mytuums` },
          environment,
        ),
      (error: Error) => /branch/.test(error.message) && !error.message.includes("do-not-print"),
      user,
    );
  }
  assert.throws(() =>
    assertMigrationTarget("preview", migrationTarget, { ...environment, branch: "<record it>" }),
  );
});

void test("database or bucket markers from another environment refuse; missing ones are allowed", () => {
  assert.throws(() =>
    assertMarkers("preview", { database: "production", bucket: null, accounts: 1 }),
  );
  assert.throws(() =>
    assertMarkers("preview", { database: null, bucket: "production", accounts: 1 }),
  );
  assert.doesNotThrow(() =>
    assertMarkers("preview", { database: "preview", bucket: "preview", accounts: 1 }),
  );
  assert.doesNotThrow(() =>
    assertMarkers("preview", { database: null, bucket: null, accounts: 1 }),
  );
});

void test("a database with no accounts refuses: the D1 copy must come first", () => {
  // A deploy to an empty or unmigrated database would put the live site on
  // no data, and the markers alone cannot tell (they name the right place).
  for (const accounts of [0, null]) {
    assert.throws(
      () => assertMarkers("production", { database: "production", bucket: "production", accounts }),
      /no accounts/,
    );
  }
  assert.doesNotThrow(() =>
    assertMarkers("production", { database: "production", bucket: "production", accounts: 1 }),
  );
});
