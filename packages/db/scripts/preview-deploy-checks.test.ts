import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  requireBranchTip,
  requireCheckout,
  runPgDeploy,
  runSteps,
  verifyPreviewHealth,
} from "./deploy.js";
import {
  requireDeploymentBranch,
  requirePreviewChecks,
  requireTestedTree,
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
  const postgres = { ...checks[3], id: 50, name: "Postgres suites" };
  const response = JSON.stringify({ total_count: 2, check_runs: [fast, postgres] });
  assert.doesNotThrow(() => requirePreviewChecks(commit, response, "preview"));
  assert.throws(() => requirePreviewChecks(commit, response, "production"), /Verify/);
  assert.throws(() => requirePreviewChecks("b".repeat(40), response, "preview"), /Fast checks/);

  // Full checks (including skipped jobs) must not affect the preview gate.
  assert.doesNotThrow(() =>
    requirePreviewChecks(
      commit,
      JSON.stringify({
        total_count: 4,
        check_runs: [
          fast,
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
            check_runs: [fast, postgres, { ...replacement, id: 100 }],
          }),
          "preview",
        ),
      /Fast checks/,
    );
  }
  for (const [runs, expected] of [
    [checks, /Fast checks/],
    [[fast, { ...postgres, app: { slug: "another-app" } }], /Postgres suites/],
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

await test("a missing, failing or pending Postgres suite check stops a preview deployment", async (t) => {
  const fast = { ...checks[0], name: "Fast checks" };
  const postgres = { ...checks[3], id: 50, name: "Postgres suites" };
  const parse = (runs: unknown[]) => JSON.stringify({ total_count: runs.length, check_runs: runs });

  // Missing: a passing fast-check run cannot stand in for the database suite.
  assert.throws(() => requirePreviewChecks(commit, parse([fast]), "preview"), /Postgres suites/);
  // Failing or cancelled is final, even below an older success.
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    assert.throws(
      () =>
        requirePreviewChecks(
          commit,
          parse([fast, postgres, { ...postgres, id: 100, conclusion }]),
          "preview",
        ),
      /Postgres suites/,
    );
  }

  // Pending: the deployment waits, and only a later success releases it.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const queued = { ...postgres, id: 100, status: "queued", conclusion: null };
  let runs = [fast, postgres, queued];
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

  runs = [fast, postgres, { ...postgres, id: 101 }];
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
  const preview = ["Fast checks"];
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
  const names = ["Fast checks", "Postgres suites"];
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
  const body = JSON.stringify({ total_count: 4, check_runs: [...own, ...other] });
  assert.doesNotThrow(() => requirePreviewChecks(commit, body, "preview", 7));
  // A failed re-run inside the same suite still supersedes its earlier success.
  const rerun = { ...own[0], id: 50, conclusion: "failure" };
  assert.throws(
    () =>
      requirePreviewChecks(
        commit,
        JSON.stringify({ total_count: 5, check_runs: [...own, rerun, ...other] }),
        "preview",
        7,
      ),
    /Fast checks/,
  );
  // Without a suite (a local deploy), every run still counts.
  assert.throws(() => requirePreviewChecks(commit, body, "preview"), /pending/);
});

const head = "c".repeat(40);
const own = { full_name: "ElCabrii/MyTuums" };
const fork = { full_name: "someone/MyTuums" };

/** A merged release pull request whose head passed every production suite. */
function reusable() {
  return {
    pull: {
      number: 9,
      created_at: "2026-12-22T08:30:00Z",
      merged_at: "2026-12-22T10:00:00Z",
      merge_commit_sha: commit,
      base: { ref: "main" },
      head: { sha: head, repo: own },
    },
    pushedTree: "tree",
    headTree: "tree",
    // Parent sha → commits of that parent the head does not have.
    parents: new Map([
      ["base", 0],
      [head, 0],
    ]),
    events: [{ event: "merged", created_at: "2026-12-22T10:00:00Z" }],
    run: {
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      head_sha: head,
      status: "completed",
      conclusion: "success",
      head_repository: own,
      created_at: "2026-12-22T09:00:00Z",
      check_suite_id: 7,
    },
    checks: checks.map((check) => ({ ...check, head_sha: head, check_suite: { id: 7 } })),
  };
}

function reader(state: ReturnType<typeof reusable>) {
  const answers: [prefix: string, body: unknown][] = [
    ["pulls?", [state.pull]],
    [
      `git/commits/${commit}`,
      {
        tree: { sha: state.pushedTree },
        parents: [...state.parents.keys()].map((sha) => ({ sha })),
      },
    ],
    [`git/commits/${head}`, { tree: { sha: state.headTree }, parents: [{ sha: "base" }] }],
    ...[...state.parents].map(([sha, behind_by]): [string, unknown] => [
      `compare/${sha}...${head}`,
      { behind_by },
    ]),
    ["issues/9/events", state.events],
    ["actions/runs?", { total_count: 1, workflow_runs: [state.run] }],
    [`commits/${head}/check-runs`, { total_count: state.checks.length, check_runs: state.checks }],
  ];
  return (path: string) => {
    const answer = answers.find(([prefix]) => path.startsWith(prefix));
    return answer
      ? Promise.resolve(JSON.stringify(answer[1]))
      : Promise.reject(new Error(`Cannot read ${path} from GitHub (404).`));
  };
}

const prove = (state: ReturnType<typeof reusable>) =>
  requireTestedTree(commit, "main", "production", reader(state));

await test("results are reused only for the exact files a pull request passed with", async () => {
  assert.equal(await prove(reusable()), 9);

  const refusals: [string, (state: ReturnType<typeof reusable>) => void, RegExp][] = [
    ["another tree", (s) => (s.headTree = "other"), /files differ/],
    ["a head behind its base", (s) => s.parents.set("base", 1), /did not contain/],
    ["an `ours` merge of unseen commits", (s) => s.parents.set("unseen", 1), /did not contain/],
    ["a commit without parents", (s) => s.parents.clear(), /parents/],
    [
      "only runs older than the pull request",
      (s) => (s.run.created_at = "2026-12-22T08:00:00Z"),
      /since the pull request was opened/,
    ],
    ["a direct push", (s) => (s.pull.merge_commit_sha = head), /No single merged pull request/],
    ["an unmerged pull request", (s) => Object.assign(s.pull, { merged_at: null }), /No single/],
    ["a fork's pull request", (s) => (s.pull.head.repo = fork), /another repository/],
    ["a fork's run", (s) => (s.run.head_repository = fork), /No .* run on the head/],
    ["a push run", (s) => (s.run.event = "push"), /No .* run on the head/],
    ["another workflow", (s) => (s.run.path = ".github/workflows/x.yml"), /No .* run on the head/],
    ["a running run", (s) => (s.run.status = "in_progress"), /Not every/],
    ["a cancelled run", (s) => (s.run.conclusion = "cancelled"), /Not every/],
    ["a missing check", (s) => (s.checks = s.checks.slice(1)), /Verify/],
    ["another app", (s) => s.checks.forEach((c) => (c.app = { slug: "other" })), /Verify/],
    ["another suite", (s) => s.checks.forEach((c) => (c.check_suite = { id: 8 })), /Verify/],
  ];
  for (const conclusion of ["failure", "cancelled", "skipped"])
    refusals.push([
      `a ${conclusion} check`,
      (s) => s.checks.push({ ...s.checks[1], id: 100, conclusion }),
      /E2E tests/,
    ]);
  for (const event of [
    "base_ref_changed",
    "base_ref_deleted",
    "base_ref_force_pushed",
    "automatic_base_change_succeeded",
  ])
    refusals.push([
      `${event} after the run`,
      (s) => s.events.push({ event, created_at: "2026-12-22T09:30:00Z" }),
      /changed or rewritten/,
    ]);
  refusals.push([
    "a pending check",
    (s) =>
      s.checks.push(
        Object.assign({ ...s.checks[1], id: 100 }, { status: "queued", conclusion: null }),
      ),
    /E2E tests check is still pending/,
  ]);
  for (const [name, spoil, expected] of refusals) {
    const state = reusable();
    spoil(state);
    await assert.rejects(prove(state), expected, name);
  }
  await assert.rejects(
    requireTestedTree(commit, "main", "production", () => Promise.reject(new Error("503"))),
    /503/,
  );
});

await test("a run made after a retarget still counts, and preview also needs the native clients", async () => {
  const state = reusable();
  state.pull.base.ref = "release/1.0.0";
  state.run.path = ".github/workflows/ci-fast.yml";
  state.events.push({ event: "base_ref_changed", created_at: "2026-12-22T08:00:00Z" });
  state.checks = ["Fast checks", "Postgres suites", "Native clients"].map((name, id) => ({
    ...state.checks[0],
    id,
    name,
  }));
  const provePreview = () => requireTestedTree(commit, "release/1.0.0", "preview", reader(state));
  assert.equal(await provePreview(), 9);
  state.checks.pop();
  await assert.rejects(provePreview(), /Native clients/);
});

await test("a skipped suite deploys only with proof, and a failure is never replaced by it", async () => {
  const skipped = checks.map((check) => ({ ...check, conclusion: "skipped" }));
  let proofs = 0;
  const deploy = (runs: typeof checks, proveReuse?: () => Promise<number>) =>
    waitForPreviewChecks(
      commit,
      () => Promise.resolve(JSON.stringify({ total_count: runs.length, check_runs: runs })),
      "production",
      undefined,
      proveReuse,
    );
  const proven = () => Promise.resolve((proofs += 1));

  await deploy(skipped, proven);
  assert.equal(proofs, 1);
  await assert.rejects(deploy(skipped), /must pass/);
  await assert.rejects(
    deploy(skipped, () => Promise.reject(new Error("The pushed files differ."))),
    /files differ/,
  );
  for (const conclusion of ["failure", "cancelled"])
    await assert.rejects(
      deploy([...skipped, { ...checks[3], id: 100, conclusion }], proven),
      /Postgres suites/,
    );
  await assert.rejects(deploy(skipped.slice(1), proven), /Verify/);
  assert.equal(proofs, 1);
});

// Wave 5E: re-running an old workflow run replaced the newer release that was live.
await test("only the tip of the branch on GitHub deploys, unless a rollback was asked for", async () => {
  const paths: string[] = [];
  const github = (sha: string) => (path: string) => {
    paths.push(path);
    return Promise.resolve(
      JSON.stringify({ ref: "refs/heads/x", object: { sha, type: "commit" } }),
    );
  };
  await requireBranchTip(commit, "release/1.0.0", github(commit), false);
  assert.deepEqual(paths, ["git/ref/heads/release/1.0.0"]);

  await assert.rejects(
    requireBranchTip(commit, "main", github(head), false),
    (error: Error) => error.message.includes(head) && error.message.includes("--allow-rollback"),
  );
  await requireBranchTip(commit, "main", github(head), true);

  // An answer that names no commit is a refusal, not a match.
  await assert.rejects(requireBranchTip(commit, "main", () => Promise.resolve("[]"), false));
});

/** A checkout whose HEAD and local changes a test can move. */
function checkout() {
  const state = { head: commit, changes: "" };
  return {
    state,
    git: (...args: string[]) => (args[0] === "status" ? state.changes : state.head),
  };
}

await test("a checkout with local changes or another HEAD is refused", () => {
  const { state, git } = checkout();
  assert.doesNotThrow(() => requireCheckout(commit, git));
  state.changes = " M apps/server/src/worker.ts";
  assert.throws(() => requireCheckout(commit, git), /apps\/server\/src\/worker\.ts/);
  state.changes = "";
  state.head = head;
  assert.throws(() => requireCheckout(commit, git), new RegExp(head));
});

// Wave 5E: the build and migrations take minutes, and wrangler bundles what is on disk after them.
await test("a checkout that changes during the build stops the deploy before a Worker is replaced", async () => {
  for (const change of [{ changes: "?? notes.md" }, { head }]) {
    const { state, git } = checkout();
    const ran: string[] = [];
    const step = (description: string, effect?: () => void) => ({
      description,
      run: () => {
        ran.push(description);
        effect?.();
        return Promise.resolve();
      },
    });
    const deploy = runSteps(
      [step("build", () => Object.assign(state, change)), step("replace a Worker")],
      () => requireCheckout(commit, git),
    );
    await assert.rejects(deploy, /unchanged, clean checkout/);
    assert.deepEqual(ran, ["build"]);
  }
});

// Its stand-in for the migration login named a database that the target check refuses.
await test("a dry run prints both plans without any secret", async (t) => {
  delete process.env.MIGRATION_DATABASE_URL;
  const log = t.mock.method(console, "log", () => {});
  for (const target of ["preview", "production"] as const)
    await runPgDeploy({ target, dryRun: true, maintenance: undefined, allowRollback: false });
  const plan = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(plan.length > 0 && plan.every((line) => line.startsWith("[dry-run] ")));
  assert.equal(plan.filter((line) => line.includes("Postgres migrations")).length, 2);
});

// Wave 5E: this step printed "verify … through Access" and checked nothing.
await test("preview's health is read through Access, and an unread one is never reported as verified", async (t) => {
  const origin = "https://preview.mytuums.com";
  const release = "0.10.7+f273c208";
  const warnings = t.mock.method(console, "warn", () => {});
  const requests: { url: string; headers: Headers }[] = [];
  const send: typeof fetch = (url, init) => {
    // SAFETY: the health check always sends a string URL.
    requests.push({ url: url as string, headers: new Headers(init?.headers) });
    return Promise.resolve(Response.json({ status: "ok", release }));
  };

  await verifyPreviewHealth(
    origin,
    release,
    { CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "secret" },
    send,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, `${origin}/health`);
  assert.equal(requests[0].headers.get("cf-access-client-id"), "id.access");
  assert.equal(requests[0].headers.get("cf-access-client-secret"), "secret");
  assert.equal(warnings.mock.callCount(), 0);

  for (const env of [{}, { CF_ACCESS_CLIENT_ID: "id.access" }]) {
    await verifyPreviewHealth(origin, release, env, send);
    assert.match(String(warnings.mock.calls.at(-1)?.arguments[0]), /NOT VERIFIED/);
  }
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(requests.length, 1);
});

// A pull request skips `reuse`. Without `!cancelled()` the jobs that need it are
// skipped with it, and GitHub counts a skipped required check as passed.
await test("every CI job that needs the reuse proof keeps !cancelled()", () => {
  for (const file of ["ci.yml", "ci-fast.yml"]) {
    const url = new URL(`../../../.github/workflows/${file}`, import.meta.url);
    const jobs = readFileSync(url, "utf8").split(/^ {2}(?=[\w-]+:$)/mu);
    const gated = jobs.filter((job) => /^ {4}needs:.*\breuse\b/mu.test(job));
    assert.ok(gated.length >= 4, `${file}: no gated jobs found`);
    for (const job of gated) {
      const condition = /^ {4}if:.*(?:\n {6}.*)*/mu.exec(job)?.[0] ?? "";
      assert.match(condition, /!cancelled\(\)/u, `${file}: ${job.split(":")[0] ?? ""}`);
    }
  }
});
