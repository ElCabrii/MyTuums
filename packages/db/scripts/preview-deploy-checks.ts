import timers from "node:timers/promises";
import { z } from "zod";

export type DeploymentTarget = "preview" | "production";

const REPOSITORY = "ElCabrii/MyTuums";

const requiredChecks = {
  preview: ["Fast checks", "Postgres suites"],
  production: ["Verify", "E2E tests", "Docker image builds", "Postgres suites"],
};

/** What a pull request must have passed for its files to deploy without testing them again. */
const reusableProof = {
  preview: {
    workflow: ".github/workflows/ci-fast.yml",
    checks: [...requiredChecks.preview, "Native clients"],
  },
  production: { workflow: ".github/workflows/ci.yml", checks: requiredChecks.production },
};

/** Timeline events that leave earlier pull request runs testing a different merge. */
const MOVED_BASE_EVENTS = new Set([
  "base_ref_changed",
  "base_ref_deleted",
  "base_ref_force_pushed",
  "automatic_base_change_succeeded",
]);

class PendingPreviewChecksError extends Error {}
/** CI skipped a suite on this commit, so only a reused pull request result can stand in. */
class SkippedPreviewChecksError extends Error {}

/** Prevent a release branch from ever targeting production, or main from overwriting preview. */
export function requireDeploymentBranch(target: DeploymentTarget, branch: string) {
  const allowed = target === "production" ? branch === "main" : /^release\/.+/.test(branch);
  if (!allowed)
    throw new Error(`${target} deployment is not allowed from branch ${JSON.stringify(branch)}.`);
}

/** A newer failed run must supersede an older successful run for the same commit. */
export function requirePreviewChecks(
  commit: string,
  responseBody: string,
  target: DeploymentTarget,
  /**
   * Inside GitHub Actions, the deploying workflow run's check suite. Its jobs
   * already gate the deploy job; a PR run on the same commit is a different
   * suite and must not hold the deploy behind the one shared runner.
   */
  checkSuiteId?: number,
  names: readonly string[] = requiredChecks[target],
) {
  const checks = z
    .object({
      total_count: z.number().int(),
      check_runs: z.array(
        z.object({
          id: z.number().int(),
          name: z.string(),
          head_sha: z.string(),
          status: z.string(),
          conclusion: z.string().nullable(),
          app: z.object({ slug: z.string() }),
          check_suite: z.object({ id: z.number().int() }).optional(),
        }),
      ),
    })
    .parse(JSON.parse(responseBody));
  if (checks.total_count > 100)
    throw new Error("Too many check runs; inspect CI before deploying.");
  let pendingCheck: string | undefined;
  let skippedCheck: string | undefined;
  for (const name of names) {
    const latest = checks.check_runs
      .filter(
        (check) =>
          check.name === name &&
          check.head_sha === commit &&
          check.app.slug === "github-actions" &&
          (checkSuiteId === undefined || check.check_suite?.id === checkSuiteId),
      )
      .sort((a, b) => b.id - a.id)[0];
    if (
      latest?.conclusion === null &&
      (latest.status === "queued" || latest.status === "in_progress")
    ) {
      pendingCheck ??= name;
      continue;
    }
    if (latest?.status === "completed" && latest.conclusion === "skipped") {
      skippedCheck ??= name;
      continue;
    }
    if (latest?.status !== "completed" || latest.conclusion !== "success")
      throw new Error(`The ${name} check must pass on the exact commit before deployment.`);
  }
  if (pendingCheck)
    throw new PendingPreviewChecksError(`The ${pendingCheck} check is still pending.`);
  if (skippedCheck)
    throw new SkippedPreviewChecksError(
      `The ${skippedCheck} check must pass on the exact commit before deployment.`,
    );
}

/** Reads one repository REST path and returns the response body. */
export type ReadRepository = (path: string) => Promise<string>;

export function repositoryReader(headers: Headers): ReadRepository {
  return async (path) => {
    const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/${path}`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Cannot read ${path} from GitHub (${response.status}).`);
    return response.text();
  };
}

export function githubHeaders(token: string | undefined): Headers {
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

const repository = z.object({ full_name: z.string() }).nullable();
const pullsSchema = z.array(
  z.object({
    number: z.number().int(),
    created_at: z.string(),
    merged_at: z.string().nullable(),
    merge_commit_sha: z.string().nullable(),
    base: z.object({ ref: z.string() }),
    head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/), repo: repository }),
  }),
);
const commitSchema = z.object({
  tree: z.object({ sha: z.string() }),
  parents: z.array(z.object({ sha: z.string() })).min(1),
});
const compareSchema = z.object({ behind_by: z.number().int() });
const eventsSchema = z.array(z.object({ event: z.string(), created_at: z.string() }));
const runsSchema = z.object({
  total_count: z.number().int(),
  workflow_runs: z.array(
    z.object({
      path: z.string(),
      event: z.string(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      head_repository: repository,
      created_at: z.string(),
      check_suite_id: z.number().int(),
    }),
  ),
});

/**
 * Proof that `commit` carries exactly the files a pull request into `branch`
 * already passed with: the same tree as its head, which already contained
 * everything the commit merged, with every suite green. Throws with the reason
 * otherwise; an unreadable or unexpected answer is a refusal too. Returns the
 * pull request.
 */
export async function requireTestedTree(
  commit: string,
  branch: string,
  target: DeploymentTarget,
  read: ReadRepository,
): Promise<number> {
  const get = async <T>(path: string, schema: z.ZodType<T>) =>
    schema.parse(JSON.parse(await read(path)));

  const merged = (
    await get(
      `pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=50`,
      pullsSchema,
    )
  ).filter(
    (pull) =>
      pull.merged_at !== null && pull.merge_commit_sha === commit && pull.base.ref === branch,
  );
  const [pull] = merged;
  if (!pull || merged.length > 1)
    throw new Error(`No single merged pull request into ${branch} produced this commit.`);
  if (pull.head.repo?.full_name !== REPOSITORY)
    throw new Error("The pull request comes from another repository.");
  const head = pull.head.sha;

  const [pushed, tested] = await Promise.all([
    get(`git/commits/${commit}`, commitSchema),
    get(`git/commits/${head}`, commitSchema),
  ]);
  if (pushed.tree.sha !== tested.tree.sha)
    throw new Error("The pushed files differ from the pull request head.");
  // Every parent, not only the branch's: `merge -s ours` keeps the head's files
  // while claiming a parent the head never saw.
  for (const { sha } of pushed.parents) {
    const { behind_by } = await get(`compare/${sha}...${head}?per_page=1`, compareSchema);
    if (behind_by !== 0) throw new Error("The pull request head did not contain a merged parent.");
  }

  const events = await get(`issues/${pull.number}/events?per_page=100`, eventsSchema);
  if (events.length >= 100) throw new Error("Too long a pull request history to check its base.");

  const { workflow, checks: names } = reusableProof[target];
  const listed = await get(
    `actions/runs?head_sha=${head}&event=pull_request&per_page=100`,
    runsSchema,
  );
  if (listed.total_count > 100) throw new Error("Too many workflow runs on the head.");
  const runs = listed.workflow_runs.filter(
    (run) =>
      run.path === workflow &&
      run.event === "pull_request" &&
      run.head_sha === head &&
      run.head_repository?.full_name === REPOSITORY,
  );
  if (!runs.some((run) => run.created_at >= pull.created_at))
    throw new Error(`No ${workflow} run on the head since the pull request was opened.`);
  if (runs.some((run) => run.status !== "completed" || run.conclusion !== "success"))
    throw new Error(`Not every pull request run of ${workflow} on the head succeeded.`);
  // A run tests the head merged into the base of that moment. That equals the head
  // tree only while the base has since moved forward, on the same branch.
  const rebased = events.filter(({ event }) => MOVED_BASE_EVENTS.has(event));
  if (runs.some((run) => rebased.some(({ created_at }) => run.created_at <= created_at)))
    throw new Error("The pull request's base was changed or rewritten after a run on its head.");
  const checkRuns = await read(`commits/${head}/check-runs?per_page=100`);
  for (const run of runs) requirePreviewChecks(head, checkRuns, target, run.check_suite_id, names);
  return pull.number;
}

/** Push and PR checks can overlap; wait for pending checks without accepting stale successes. */
export async function waitForPreviewChecks(
  commit: string,
  readChecks: () => Promise<string>,
  target: DeploymentTarget,
  checkSuiteId?: number,
  /** Called only when CI skipped a suite on the commit; throws unless its result is proven. */
  proveReuse?: () => Promise<number>,
) {
  const deadline = Date.now() + 30 * 60_000;
  let waitingLogged = false;
  while (Date.now() < deadline) {
    const responseBody = await readChecks();
    try {
      requirePreviewChecks(commit, responseBody, target, checkSuiteId);
      return;
    } catch (error) {
      if (error instanceof SkippedPreviewChecksError && proveReuse) {
        const pull = await proveReuse();
        console.log(`Same files as pull request #${pull}, which passed; its results are reused.`);
        return;
      }
      if (!(error instanceof PendingPreviewChecksError)) throw error;
      if (!waitingLogged) {
        console.log("Waiting for pending CI checks on the deployment commit.");
        waitingLogged = true;
      }
      await timers.setTimeout(10_000);
    }
  }
  throw new Error("Timed out waiting for required CI checks before deployment.");
}

/** The check suite of the workflow run this deploy runs in, or undefined outside GitHub Actions. */
export async function currentCheckSuite(headers: Headers): Promise<number | undefined> {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId) return undefined;
  const body = await repositoryReader(headers)(`actions/runs/${encodeURIComponent(runId)}`);
  return z.object({ check_suite_id: z.number().int() }).parse(JSON.parse(body)).check_suite_id;
}
