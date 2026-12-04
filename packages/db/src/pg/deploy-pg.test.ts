import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertHyperdrive,
  assertMarkers,
  assertMigrationTarget,
  PLACEHOLDER_HYPERDRIVE_ID,
  pgDeploySteps,
  readPgEnvironments,
  type PgDeployInput,
  type PgEnvironment,
} from "../../scripts/deploy-pg.js";
import type { PgTarget } from "../../scripts/pg-target.js";

const previewHyperdrive = "11111111-1111-4111-8111-111111111111";
const productionHyperdrive = "e4a770d08e474ca2bccfac26ff05eaaf";
const environment: PgEnvironment = {
  host: "db.example.test",
  branch: "previewbranch1",
  appRole: "mytuums_test_app",
  hyperdriveId: previewHyperdrive,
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
    hyperdriveId: previewHyperdrive,
    bucketName: "mytuums-preview-media",
    webOrigin: "https://preview.mytuums.com",
    migrationTarget,
    ...overrides,
  };
}

const descriptions = (value: PgDeployInput) => pgDeploySteps(value).map((step) => step.description);

void test("the committed file records production and leaves preview for the owner", () => {
  const environments = readPgEnvironments();
  assert.equal(environments.production.hyperdriveId, productionHyperdrive);
  assert.equal(environments.preview.hyperdriveId, PLACEHOLDER_HYPERDRIVE_ID);
  assert.equal(environments.production.appRole, "mytuums_production_app");
  assert.equal(environments.preview.appRole, "mytuums_preview_app");
  assert.match(environments.production.host, /^<record/u);
  assert.match(environments.preview.host, /^<record/u);
});

void test("the preview plan checks markers first, then migrates, grants, marks the bucket and deploys jobs before the app", () => {
  const plan = descriptions(input());
  assert.match(plan[0] ?? "", /check preview database and bucket identity markers/u);
  assert.equal(plan[1], "pnpm build");
  assert.ok(plan.some((step) => step.includes("link-fetcher")));
  const migrate = plan.findIndex((step) => step.includes("Postgres migrations"));
  const grant = plan.findIndex((step) => step.includes("grant app role mytuums_test_app"));
  const marker = plan.findIndex((step) => step.includes("r2 object put"));
  const jobs = plan.findIndex((step) => step.includes("@my-tuums/jobs"));
  const app = plan.findIndex((step) => step.includes("@my-tuums/server"));
  assert.ok(migrate < grant && grant < marker && marker < jobs && jobs < app);
  assert.ok(plan[app]?.includes("wrangler.preview.pg.jsonc"));
  assert.ok(plan.at(-1)?.includes("verify https://preview.mytuums.com/health through Access"));
  assert.ok(plan.every((step) => !step.includes("do-not-print")));
});

void test("the production plan deploys branding and waits for public health", () => {
  const plan = descriptions(
    input({
      target: "production",
      environment: { ...environment, hyperdriveId: productionHyperdrive },
      hyperdriveId: productionHyperdrive,
      bucketName: "mytuums-production-media",
      webOrigin: "https://mytuums.com",
    }),
  );
  assert.ok(plan.some((step) => step.includes("record environment production")));
  assert.ok(plan.some((step) => step.includes("@my-tuums/branding")));
  assert.ok(plan.at(-1)?.includes("wait for https://mytuums.com/health to report ok"));
});

void test("a placeholder or mismatched Hyperdrive id refuses", () => {
  assert.throws(() => assertHyperdrive("preview", PLACEHOLDER_HYPERDRIVE_ID, environment));
  assert.throws(() =>
    assertHyperdrive("preview", "22222222-2222-4222-8222-222222222222", environment),
  );
  assert.throws(() => pgDeploySteps(input({ hyperdriveId: PLACEHOLDER_HYPERDRIVE_ID })));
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
  assert.throws(() => assertMarkers("preview", { database: "production", bucket: null }));
  assert.throws(() => assertMarkers("preview", { database: null, bucket: "production" }));
  assert.doesNotThrow(() => assertMarkers("preview", { database: "preview", bucket: "preview" }));
  assert.doesNotThrow(() => assertMarkers("preview", { database: null, bucket: null }));
});
