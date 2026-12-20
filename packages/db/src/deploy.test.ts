import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertDatabaseSecret,
  assertMarkers,
  assertMigrationTarget,
  PgDeployError,
  pgDeploySteps,
  readPgEnvironments,
  resolveMaintenance,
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

const descriptions = (value: PgDeployInput) => pgDeploySteps(value).map((step) => step.description);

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
  const plan = descriptions(input({ maintenance: undefined }));
  assert.match(plan[0] ?? "", /read the live MAINTENANCE_MODE of mytuums-preview-app/u);
  assert.match(plan[1] ?? "", /check preview database and bucket identity markers/u);
  assert.match(plan[2] ?? "", /check mytuums-preview-app has the DATABASE_URL secret/u);
  assert.match(plan[3] ?? "", /check mytuums-preview-jobs has the DATABASE_URL secret/u);
  assert.equal(plan[4], "pnpm build");
  assert.ok(plan.every((step) => !step.includes("--assets")));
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

void test("both Workers get the maintenance mode explicitly: the flag's value, or the live mode when no flag", () => {
  const workers = (plan: string[]) =>
    plan.filter((step) => /@my-tuums\/(jobs|server) exec wrangler deploy/u.test(step));
  const kept = workers(descriptions(input({ maintenance: undefined })));
  assert.equal(kept.length, 2);
  for (const step of kept) assert.ok(step.endsWith("--var MAINTENANCE_MODE:<live mode>"), step);
  const blocked = workers(descriptions(input({ maintenance: "writes-blocked" })));
  assert.equal(blocked.length, 2);
  for (const step of blocked)
    assert.ok(step.endsWith("--var MAINTENANCE_MODE:writes-blocked"), step);
});

const live =
  (app: string | null, jobs: string | null) =>
  (role: "app" | "jobs"): string | null =>
    role === "app" ? app : jobs;
const unreadable = (): never => {
  throw new PgDeployError("wrangler is not signed in");
};

// A merge during a database copy redeployed both Workers with the default `off`.
void test("an explicit --maintenance is obeyed without reading the live mode", () => {
  assert.equal(resolveMaintenance("preview", "off", unreadable), "off");
  assert.equal(resolveMaintenance("preview", "writes-blocked", unreadable), "writes-blocked");
});

void test("without --maintenance, open Workers deploy with off", () => {
  assert.equal(resolveMaintenance("preview", undefined, live("off", "off")), "off");
  // A first deploy has no live Worker; there is nothing to protect.
  assert.equal(resolveMaintenance("preview", undefined, live(null, null)), "off");
});

void test("without --maintenance, a frozen Worker refuses before any step changes anything", async () => {
  for (const [app, jobs] of [
    ["writes-blocked", "writes-blocked"],
    ["writes-blocked", "off"],
    ["off", "writes-blocked"],
  ] as const) {
    assert.throws(
      () => resolveMaintenance("preview", undefined, live(app, jobs)),
      (error: Error) =>
        error instanceof PgDeployError &&
        /--maintenance=writes-blocked/u.test(error.message) &&
        /--maintenance=off/u.test(error.message),
    );
  }
  const [first, second] = pgDeploySteps(
    input({ maintenance: undefined }),
    live("writes-blocked", "writes-blocked"),
  );
  assert.match(first?.description ?? "", /live MAINTENANCE_MODE/u);
  // The check is the first step: markers, builds, migrations and deploys come after it.
  await assert.rejects(() => first?.run() ?? Promise.resolve(), PgDeployError);
  assert.match(second?.description ?? "", /identity markers/u);
});

void test("without --maintenance, a mode that cannot be read or is not recognised refuses", () => {
  assert.throws(() => resolveMaintenance("preview", undefined, unreadable), PgDeployError);
  assert.throws(
    () => resolveMaintenance("preview", undefined, live("off", "maintenance")),
    (error: Error) => error instanceof PgDeployError && /mytuums-preview-jobs/u.test(error.message),
  );
});

void test("production deploys the built web assets through the Worker config, like preview", () => {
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
  assert.equal(plan[4], "pnpm build");
  assert.match(plan[5] ?? "", /@my-tuums\/link-fetcher exec wrangler deploy/u);
  assert.ok(plan.every((step) => !step.includes("--assets")));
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

void test("a database with no accounts refuses until the Postgres backup is restored", () => {
  // A deploy to an empty or unmigrated database would put the live site on
  // no data, and the markers alone cannot tell (they name the right place).
  for (const accounts of [0, null]) {
    assert.throws(
      () => assertMarkers("production", { database: "production", bucket: "production", accounts }),
      /no accounts: restore the Postgres backup first/,
    );
  }
  assert.doesNotThrow(() =>
    assertMarkers("production", { database: "production", bucket: "production", accounts: 1 }),
  );
});
