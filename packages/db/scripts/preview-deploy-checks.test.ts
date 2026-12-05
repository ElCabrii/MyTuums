import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  requireDeploymentBranch,
  requirePreviewChecks,
  waitForPreviewChecks,
} from "./preview-deploy-checks.js";

const commit = "a".repeat(40);
const checks = ["Verify", "E2E tests", "Docker image builds", "Postgres suites"].map(
  (name, id) => ({
    id,
    name,
    head_sha: commit,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-actions" },
  }),
);

await test("deployment targets accept only their designated release branches", () => {
  assert.doesNotThrow(() => requireDeploymentBranch("production", "main"));
  assert.doesNotThrow(() => requireDeploymentBranch("preview", "release/0.6.0"));
  assert.throws(() => requireDeploymentBranch("production", "release/0.6.0"));
  assert.throws(() => requireDeploymentBranch("preview", "main"));
  assert.throws(() => requireDeploymentBranch("preview", "feature/video"));
  assert.throws(() => requireDeploymentBranch("preview", "release/"));
});
await test("production deployment requires all three successful GitHub Actions checks on the exact commit", () => {
  assert.doesNotThrow(() =>
    requirePreviewChecks(
      commit,
      JSON.stringify({ total_count: 4, check_runs: checks }),
      "production",
    ),
  );
  assert.throws(() =>
    requirePreviewChecks(
      "b".repeat(40),
      JSON.stringify({ total_count: 4, check_runs: checks }),
      "production",
    ),
  );
  assert.throws(() =>
    requirePreviewChecks(
      commit,
      JSON.stringify({ total_count: 1, check_runs: checks.slice(0, 1) }),
      "production",
    ),
  );
  assert.throws(() =>
    requirePreviewChecks(
      commit,
      JSON.stringify({
        total_count: 4,
        check_runs: checks.map((check) => ({ ...check, app: { slug: "another-app" } })),
      }),
      "production",
    ),
  );
});
await test("a newer failed or pending check prevents deployment even if an older run passed", () => {
  for (const conclusion of ["failure", "cancelled", null]) {
    const runs = [...checks, { ...checks[0], id: 100, conclusion }];
    assert.throws(() =>
      requirePreviewChecks(
        commit,
        JSON.stringify({ total_count: 4, check_runs: runs }),
        "production",
      ),
    );
  }
});

await test("a passing application suite cannot substitute for the required Container image check", () => {
  assert.throws(
    () =>
      requirePreviewChecks(
        commit,
        JSON.stringify({ total_count: 2, check_runs: checks.slice(0, 2) }),
        "production",
      ),
    /Docker image builds/,
  );
});

await test("a deployment waits for newer checks on the same commit before proceeding", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const newer = { ...checks[0], id: 100, status: "queued", conclusion: null };
  let runs = [...checks, newer];
  let outcome = "pending";
  const result = waitForPreviewChecks(
    commit,
    () => Promise.resolve(JSON.stringify({ total_count: runs.length, check_runs: runs })),
    "production",
  ).then(
    () => {
      outcome = "passed";
    },
    () => {
      outcome = "rejected";
    },
  );
  await setImmediate();
  assert.equal(outcome, "pending");

  runs = [...checks, { ...newer, status: "completed", conclusion: "success" }];
  t.mock.timers.tick(10_000);
  await result;
  assert.equal(outcome, "passed");
});

await test("a completed failure stops the deployment wait even when another check is pending", async () => {
  const runs = [
    ...checks,
    { ...checks[0], id: 100, status: "in_progress", conclusion: null },
    { ...checks[1], id: 101, conclusion: "failure" },
  ];
  await assert.rejects(
    waitForPreviewChecks(
      commit,
      () => Promise.resolve(JSON.stringify({ total_count: runs.length, check_runs: runs })),
      "production",
    ),
    /E2E tests check must pass/,
  );
});

await test("pending checks cannot hold a deployment indefinitely", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const runs = [...checks, { ...checks[0], id: 100, status: "in_progress", conclusion: null }];
  let outcome = "pending";
  const result = waitForPreviewChecks(
    commit,
    () => Promise.resolve(JSON.stringify({ total_count: runs.length, check_runs: runs })),
    "production",
  ).then(
    () => {
      outcome = "passed";
    },
    () => {
      outcome = "rejected";
    },
  );
  await setImmediate();
  assert.equal(outcome, "pending");

  t.mock.timers.tick(31 * 60_000);
  await result;
  assert.equal(outcome, "rejected");
});

await test("preview accepts both branch checks without release checks; production cannot substitute them", () => {
  const fast = { ...checks[0], name: "Fast checks" };
  const integration = { ...checks[1], name: "Integration tests" };
  const postgres = { ...checks[3], id: 50, name: "Postgres suites" };
  const response = JSON.stringify({ total_count: 2, check_runs: [fast, integration, postgres] });
  assert.doesNotThrow(() => requirePreviewChecks(commit, response, "preview"));
  assert.throws(() => requirePreviewChecks(commit, response, "production"), /Verify/);
  assert.throws(() => requirePreviewChecks("b".repeat(40), response, "preview"), /Fast checks/);

  // Full checks (including skipped jobs) must not affect the preview gate.
  assert.doesNotThrow(() =>
    requirePreviewChecks(
      commit,
      JSON.stringify({
        total_count: 5,
        check_runs: [
          fast,
          integration,
          postgres,
          ...checks.map((check) => ({ ...check, conclusion: "skipped" })),
        ],
      }),
      "preview",
    ),
  );
  for (const replacement of [
    { ...fast, conclusion: "failure" },
    { ...fast, conclusion: "cancelled" },
    { ...fast, conclusion: "skipped" },
    { ...fast, status: "queued", conclusion: null },
    { ...fast, status: "in_progress", conclusion: null },
  ]) {
    assert.throws(
      () =>
        requirePreviewChecks(
          commit,
          JSON.stringify({
            total_count: 3,
            check_runs: [fast, integration, postgres, { ...replacement, id: 100 }],
          }),
          "preview",
        ),
      /Fast checks/,
    );
  }
  for (const [runs, expected] of [
    [[...checks, integration], /Fast checks/],
    [[fast, { ...integration, app: { slug: "another-app" } }], /Integration tests/],
  ] as const) {
    assert.throws(
      () =>
        requirePreviewChecks(
          commit,
          JSON.stringify({
            total_count: runs.length,
            check_runs: runs,
          }),
          "preview",
        ),
      expected,
    );
  }
});

await test("a missing, failing or pending integration check stops a preview deployment", async (t) => {
  const fast = { ...checks[0], name: "Fast checks" };
  const integration = { ...checks[1], name: "Integration tests" };
  const postgres = { ...checks[3], id: 50, name: "Postgres suites" };
  const parse = (runs: unknown[]) => JSON.stringify({ total_count: runs.length, check_runs: runs });

  // Missing: a passing fast-check run cannot stand in for the database suite.
  assert.throws(() => requirePreviewChecks(commit, parse([fast]), "preview"), /Integration tests/);
  // Failing or cancelled is final, even below an older success.
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    assert.throws(
      () =>
        requirePreviewChecks(
          commit,
          parse([fast, integration, postgres, { ...integration, id: 100, conclusion }]),
          "preview",
        ),
      /Integration tests/,
    );
  }

  // Pending: the deployment waits, and only a later success releases it.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const queued = { ...integration, id: 100, status: "queued", conclusion: null };
  let runs = [fast, integration, postgres, queued];
  let outcome = "pending";
  const result = waitForPreviewChecks(commit, () => Promise.resolve(parse(runs)), "preview").then(
    () => {
      outcome = "passed";
    },
    () => {
      outcome = "rejected";
    },
  );
  await setImmediate();
  assert.equal(outcome, "pending");

  runs = [fast, integration, postgres, { ...integration, id: 101 }];
  t.mock.timers.tick(10_000);
  await result;
  assert.equal(outcome, "passed");
});

await test("more check runs than one page shows stop a deployment", () => {
  assert.throws(
    () =>
      requirePreviewChecks(
        commit,
        JSON.stringify({ total_count: 101, check_runs: checks }),
        "production",
      ),
    /Too many check runs/,
  );
});

await test("both targets also require the Postgres suites on the exact commit", () => {
  const run = (name: string, id: number) => ({
    id,
    name,
    head_sha: commit,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-actions" },
  });
  const body = (names: string[]) =>
    JSON.stringify({ total_count: names.length, check_runs: names.map(run) });
  const preview = ["Fast checks", "Integration tests"];
  const production = ["Verify", "E2E tests", "Docker image builds"];
  assert.throws(() => requirePreviewChecks(commit, body(preview), "preview"), /Postgres suites/);
  assert.throws(
    () => requirePreviewChecks(commit, body(production), "production"),
    /Postgres suites/,
  );
  assert.doesNotThrow(() =>
    requirePreviewChecks(commit, body([...preview, "Postgres suites"]), "preview"),
  );
  assert.doesNotThrow(() =>
    requirePreviewChecks(commit, body([...production, "Postgres suites"]), "production"),
  );
});

await test("inside a workflow run, only that run's checks count; another run's queued checks do not hold it", () => {
  const names = ["Fast checks", "Integration tests", "Postgres suites"];
  const own = names.map((name, index) => ({
    id: index + 1,
    name,
    head_sha: commit,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-actions" },
    check_suite: { id: 7 },
  }));
  const other = names.map((name, index) => ({
    ...own[index],
    id: index + 100,
    status: "queued",
    conclusion: null,
    check_suite: { id: 8 },
  }));
  const body = JSON.stringify({ total_count: 6, check_runs: [...own, ...other] });
  assert.doesNotThrow(() => requirePreviewChecks(commit, body, "preview", 7));
  // A failed re-run inside the same suite still supersedes its earlier success.
  const rerun = { ...own[0], id: 50, conclusion: "failure" };
  assert.throws(
    () =>
      requirePreviewChecks(
        commit,
        JSON.stringify({ total_count: 7, check_runs: [...own, rerun, ...other] }),
        "preview",
        7,
      ),
    /Fast checks/,
  );
  // Without a suite (a local deploy), every run still counts.
  assert.throws(() => requirePreviewChecks(commit, body, "preview"), /pending/);
});
