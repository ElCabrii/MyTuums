import assert from "node:assert/strict";
import { test } from "node:test";
import { parseClientErrorPayload } from "@my-tuums/observability";
import {
  appRelease,
  assertDatabaseSecret,
  assertMarkers,
  assertMigrationTarget,
  PgDeployError,
  pgDeploySteps,
  readLiveMaintenance,
  readPgEnvironments,
  resolveMaintenance,
  runSteps,
  secretNames,
  type PgDeployInput,
  type PgEnvironment,
} from "../scripts/deploy.js";
import type { PgTarget } from "../scripts/target.js";
import type { MaintenanceMode } from "../scripts/worker-deploy.js";
import { createPgTestDatabase, pgTestUrl } from "./testing/index.js";

const environment: PgEnvironment = {
  host: "db.example.test",
  branch: "previewbranch1",
  appRole: "mytuums_test_app",
};
const migrationTarget: PgTarget = {
  url: "postgres://postgres.previewbranch1:do-not-print@db.example.test/postgres",
  host: "db.example.test",
  database: "postgres",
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
    release: "0.10.7+f273c208",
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
  assert.match(plan[2] ?? "", /check the committed migrations against those the preview database/u);
  assert.match(plan[3] ?? "", /check mytuums-preview-app has the DATABASE_URL secret/u);
  assert.match(plan[4] ?? "", /check mytuums-preview-jobs has the DATABASE_URL secret/u);
  assert.equal(plan[5], "pnpm build");
  assert.ok(plan.every((step) => !step.includes("--assets")));
  assert.ok(plan.some((step) => step.includes("link-fetcher")));
  const migrate = plan.findIndex((step) => step.includes("Postgres migrations"));
  const grant = plan.findIndex((step) => step.includes("grant app role mytuums_test_app"));
  const marker = plan.findIndex((step) => step.includes("r2 object put"));
  const jobs = plan.findIndex((step) => step.includes("@my-tuums/jobs"));
  const app = plan.findIndex((step) => step.includes("@my-tuums/server"));
  assert.ok(migrate < grant && grant < marker && marker < jobs && jobs < app);
  assert.ok(plan[app]?.includes("wrangler.preview.jsonc"));
  assert.ok(plan[app]?.endsWith("--var RELEASE:0.10.7+f273c208"));
  assert.ok(plan.at(-1)?.includes("verify https://preview.mytuums.com/health through Access"));
  assert.ok(plan.every((step) => !step.includes("do-not-print")));
});

void test("both Workers get the maintenance mode explicitly: the flag's value, or the live mode when no flag", () => {
  const workers = (plan: string[]) =>
    plan.filter((step) => /@my-tuums\/(jobs|server) exec wrangler deploy/u.test(step));
  const kept = workers(descriptions(input({ maintenance: undefined })));
  assert.equal(kept.length, 2);
  for (const step of kept) assert.ok(step.includes("--var MAINTENANCE_MODE:<live mode>"), step);
  const blocked = workers(descriptions(input({ maintenance: "writes-blocked" })));
  assert.equal(blocked.length, 2);
  for (const step of blocked)
    assert.ok(step.includes("--var MAINTENANCE_MODE:writes-blocked"), step);
});

const live =
  (app: MaintenanceMode | null, jobs: MaintenanceMode | null) =>
  (role: "app" | "jobs"): MaintenanceMode | null =>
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

void test("a freeze set after the first read still stops the deploy before the Workers are replaced", async () => {
  const reads: (MaintenanceMode | null)[] = ["off", "off", "writes-blocked", "off"];
  const steps = pgDeploySteps(input({ maintenance: undefined }), () => reads.shift() ?? null);
  const recheck = steps.find((step) => /re-read the live MAINTENANCE_MODE/u.test(step.description));
  const jobs = steps.findIndex((step) => step.description.includes("@my-tuums/jobs exec wrangler"));
  assert.ok(
    recheck && steps.indexOf(recheck) === jobs - 1,
    "re-read sits right before the jobs deploy",
  );
  await steps[0]?.run();
  await assert.rejects(() => recheck.run(), PgDeployError);
  // An explicit flag is not re-read.
  assert.ok(
    !descriptions(input({ maintenance: "off" })).some((step) => step.includes("re-read the live")),
  );
});

// Wave 11A: the link fetcher was replaced before anything looked at what the database had run.
void test("a database that ran other migrations stops the deploy before it changes anything", async () => {
  const database = await createPgTestDatabase();
  // pg reads the user from the query: a login of the recorded branch that opens the local server.
  const url = new URL(pgTestUrl(database.name));
  url.search = `user=${url.username}`;
  url.username = `postgres.${environment.branch}`;

  /** The steps that ran. Only the comparison of the migrations is the real one. */
  const ran: string[] = [];
  const steps = pgDeploySteps(
    input({ migrationTarget: { ...migrationTarget, url: url.href } }),
  ).map((step) =>
    step.description.includes("committed migrations")
      ? step
      : { ...step, run: () => Promise.resolve(void ran.push(step.description)) },
  );
  const refused = async (message: RegExp) => {
    ran.length = 0;
    await assert.rejects(
      runSteps(steps, () => {}),
      message,
    );
    assert.doesNotMatch(ran.join("\n"), /pnpm|wrangler|Postgres migrations|grant/u);
  };

  try {
    await runSteps(steps, () => {});
    assert.equal(ran.length, steps.length - 1);

    await database.pool.query("update drizzle.__drizzle_migrations set hash = 'x' where id = 14");
    await refused(/ran another version of 0013_search_fold_plpgsql,/u);
    await database.pool.query("delete from drizzle.__drizzle_migrations where id = 14");
    await refused(/would skip 0013_search_fold_plpgsql:/u);
  } finally {
    await database.drop();
  }
});

// Wave 7A: it asked for a clean checkout, as if nothing had changed, with the new Workers live.
void test("a deploy that stops after the Workers are replaced says that they are live", async () => {
  /** The error of a deploy whose checkout changes while the step named by `during` runs. */
  const stopped = async (during: string) => {
    let changed = false;
    const steps = pgDeploySteps(input({ target: "production" })).map((step) => ({
      ...step,
      run: () => {
        changed ||= step.description.includes(during);
        return Promise.resolve();
      },
    }));
    const deploy = runSteps(steps, () => {
      if (changed) throw new PgDeployError("Deployment requires a clean checkout.");
    });
    return deploy.then(
      () => assert.fail("the deploy went on"),
      (error: Error) => error.message,
    );
  };

  assert.match(
    await stopped("@my-tuums/server"),
    /^Deployment requires a clean checkout\.\nALREADY LIVE with this release: mytuums-production-jobs and mytuums-production-app\. Not finished: "pnpm --filter @my-tuums\/branding/u,
  );
  // Nothing is live before them, and the message must not say so.
  assert.equal(await stopped("pnpm build"), "Deployment requires a clean checkout.");
});

// Shapes from wrangler 4.173.1: `deployments status --json` prints the API's latest
// deployment, `versions view --json` the API's version; neither prints a banner with --json.
const deployment = (...versions: [string, number][]) =>
  JSON.stringify(
    {
      id: "d1",
      source: "wrangler",
      strategy: "percentage",
      author_email: "ops@example.test",
      created_on: "2026-12-20T10:00:00.000000Z",
      annotations: { "workers/triggered_by": "deployment" },
      versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
    },
    null,
    2,
  );
const version = (...bindings: object[]) =>
  JSON.stringify(
    {
      id: "v1",
      number: 12,
      metadata: { created_on: "2026-12-20T10:00:00.000000Z", source: "wrangler" },
      annotations: {},
      resources: {
        script: { handlers: ["fetch", "scheduled"] },
        script_runtime: { compatibility_date: "2026-12-01" },
        bindings,
      },
    },
    null,
    2,
  );
const unrelated = [
  { type: "kv_namespace", name: "CACHE", namespace_id: "abc", extra: { nested: true } },
  { type: "secret_text", name: "DATABASE_URL" },
  { type: "plain_text", name: "WEB_ORIGIN", text: "https://preview.mytuums.com" },
  { type: "assets" },
];
const frozen = { type: "plain_text", name: "MAINTENANCE_MODE", text: "writes-blocked" };
const open = { type: "plain_text", name: "MAINTENANCE_MODE", text: "off" };

/** A fake wrangler: deployments status and each version's view, or a failure. */
const wrangler =
  (status: string | Error, views: Record<string, string | Error> = {}) =>
  (args: string[]): string => {
    const answer = args[0] === "deployments" ? status : views[args[2] ?? ""];
    if (answer === undefined) throw new PgDeployError("unexpected read");
    if (answer instanceof Error) throw answer;
    return answer;
  };
const live1 = (read: (args: string[]) => string) => readLiveMaintenance("preview", "app", read);
const refusal = (error: Error) =>
  error instanceof PgDeployError &&
  /Cannot read the live MAINTENANCE_MODE of mytuums-preview-app/u.test(error.message) &&
  /--maintenance=off/u.test(error.message);

void test("the live mode is read from wrangler's own output, ignoring unrelated bindings", () => {
  const status = deployment(["v1", 100]);
  assert.equal(live1(wrangler(status, { v1: version(...unrelated, open) })), "off");
  assert.equal(live1(wrangler(status, { v1: version(...unrelated, frozen) })), "writes-blocked");
  // The Worker reads an absent variable as off.
  assert.equal(live1(wrangler(status, { v1: version(...unrelated) })), "off");
  // A line before the JSON is skipped.
  assert.equal(
    live1(wrangler(` ⛅️ wrangler 4.173.1\n${status}`, { v1: `note\n${version(frozen)}` })),
    "writes-blocked",
  );
});

void test("a gradual rollout is frozen when any of its versions is", () => {
  const status = deployment(["v1", 90], ["v2", 10]);
  assert.equal(
    live1(wrangler(status, { v1: version(open), v2: version(frozen) })),
    "writes-blocked",
  );
  assert.equal(live1(wrangler(status, { v1: version(open), v2: version(open) })), "off");
});

void test("only wrangler's own never-deployed wording counts as open", () => {
  const never = new PgDeployError("✘ [ERROR] The Worker mytuums-preview-app has no deployments.");
  const missing = new PgDeployError("This Worker does not exist on your account. [code: 10007]");
  assert.equal(live1(wrangler(never)), null);
  assert.equal(live1(wrangler(missing)), null);
  // Any other error, even one that says "does not exist", refuses.
  for (const message of [
    "The configuration file wrangler.preview.jsonc does not exist",
    "Authentication error [code: 10000]",
    "fetch failed",
    "",
  ]) {
    assert.throws(() => live1(wrangler(new PgDeployError(message))), refusal, message);
  }
});

void test("a deployment that cannot be read in full refuses with the one actionable message", () => {
  const status = deployment(["v1", 100]);
  const cases: [string, Parameters<typeof wrangler>][] = [
    ["no versions", [deployment()]],
    ["not JSON", ["Worker is fine"]],
    ["no versions field", [JSON.stringify({ id: "d1" })]],
    ["version view fails", [status, { v1: new PgDeployError("network down") }]],
    ["version view is not JSON", [status, { v1: "oops" }]],
    ["version view has another shape", [status, { v1: JSON.stringify({ id: "v1" }) }]],
    [
      "mode of another type",
      [status, { v1: version({ type: "secret_text", name: "MAINTENANCE_MODE" }) }],
    ],
    ["mode of another value", [status, { v1: version({ ...open, text: "maybe" }) }]],
    [
      "mode json",
      [status, { v1: version({ type: "json", name: "MAINTENANCE_MODE", json: "off" }) }],
    ],
  ];
  for (const [name, args] of cases) assert.throws(() => live1(wrangler(...args)), refusal, name);
  // The detail of the underlying failure is appended, without the JSON.
  assert.throws(
    () => live1(wrangler(status, { v1: new PgDeployError("network down") })),
    /Detail: network down/u,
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
  assert.equal(plan[5], "pnpm build");
  assert.match(plan[6] ?? "", /@my-tuums\/link-fetcher exec wrangler deploy/u);
  assert.ok(plan.every((step) => !step.includes("--assets")));
  assert.ok(plan.some((step) => step.includes("record environment production")));
  assert.ok(plan.some((step) => step.includes("@my-tuums/branding")));
  assert.equal(plan.at(-1), "wait for https://mytuums.com/health to report ok for 0.10.7+f273c208");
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
          { ...migrationTarget, url: `postgres://${user}:do-not-print@db.example.test/postgres` },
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

void test("the browser's release names the version and the short commit, or the version alone", () => {
  const release = appRelease("0.10.7", "f273c2081234567890abcdef1234567890abcdef");
  assert.equal(release, "0.10.7+f273c208");
  assert.equal(appRelease("0.10.7"), "0.10.7");
  // The beacon refuses a release it cannot read, and every report with it.
  const body = { level: "error", area: "react", action: "render", release };
  assert.ok(parseClientErrorPayload(new TextEncoder().encode(JSON.stringify(body))).ok);
});
