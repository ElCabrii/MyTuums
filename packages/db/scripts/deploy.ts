import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { z } from "zod";
import { unstable_readConfig } from "wrangler";
import { waitForLinkFetcher } from "./link-fetcher-ready.js";
import { waitForHealthy } from "./deploy-health.js";
import {
  currentCheckSuite,
  githubHeaders,
  repositoryReader,
  requireDeploymentBranch,
  requireTestedTree,
  waitForPreviewChecks,
  type ReadRepository,
} from "./preview-deploy-checks.js";
import {
  LIVE_MODE,
  MAINTENANCE_MODES,
  type MaintenanceMode,
  workerDeployArgs,
} from "./worker-deploy.js";
import {
  assertHostedTarget,
  readPgEnvironments,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  PgTargetError,
  type PgEnvironment,
  type PgTarget,
} from "./target.js";
import { assertMigrationHistory, runPgMigrate } from "./migrate.js";
import { runPgGrant } from "./grant.js";
import type { EnvironmentName } from "../src/environment-identity.js";

export { readPgEnvironments };
export type { PgEnvironment };

/**
 * Plan 003 item 4: the Postgres deployment. It refuses to start against the
 * wrong database or bucket, applies the committed Postgres migrations and
 * grants, writes the identity markers, then replaces jobs and the app with the
 * pg configs and runs the existing health checks.
 *
 * Nothing here prints a connection string. The migration login comes from
 * MIGRATION_DATABASE_URL, and only after its host matches the one recorded in
 * `pg-environments.json`.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));

export type PgDeployTarget = "preview" | "production";

export class PgDeployError extends Error {}

/** `wrangler secret list` names only; the output never carries a secret value. */
export function secretNames(output: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new PgDeployError("Cannot read the Worker's secret names; wrangler returned no JSON.");
  }
  const list = z.array(z.object({ name: z.string() })).safeParse(parsed);
  if (!list.success) throw new PgDeployError("Cannot read the Worker's secret names.");
  return list.data.map((item) => item.name);
}

/** Both Workers read the app login's pooled URL from this one secret. */
export function assertDatabaseSecret(worker: string, names: readonly string[]): void {
  if (!names.includes("DATABASE_URL")) {
    throw new PgDeployError(
      `The ${worker} Worker is missing the DATABASE_URL secret; ` +
        "set it with wrangler secret put DATABASE_URL before deploying.",
    );
  }
}

/** The migration login must be direct and on the branch recorded for the target. */
export function assertMigrationTarget(
  target: PgDeployTarget,
  migrationTarget: PgTarget,
  environment: PgEnvironment,
): void {
  try {
    assertHostedTarget(target, migrationTarget, environment);
  } catch (error) {
    if (error instanceof PgTargetError) throw new PgDeployError(error.message);
    throw error;
  }
}

export interface ExistingMarkers {
  database: EnvironmentName | null;
  bucket: EnvironmentName | null;
  /** Accounts in the target database; null when it is not migrated yet. */
  accounts: number | null;
}

/** Existing markers must agree; missing ones are written by this deployment. */
export function assertMarkers(target: PgDeployTarget, markers: ExistingMarkers): void {
  if (markers.database !== null && markers.database !== target) {
    throw new PgDeployError(
      `The ${target} database identity marker names ${markers.database}; refusing to deploy.`,
    );
  }
  if (markers.bucket !== null && markers.bucket !== target) {
    throw new PgDeployError(
      `The ${target} bucket identity marker names ${markers.bucket}; refusing to deploy.`,
    );
  }
  // Matching markers alone cannot prevent deployment onto an empty database.
  if (!markers.accounts) {
    throw new PgDeployError(
      `The ${target} database has no accounts: restore the Postgres backup first; refusing to deploy.`,
    );
  }
}

export interface PgDeployInput {
  target: PgDeployTarget;
  environment: PgEnvironment;
  bucketName: string;
  webOrigin: string;
  migrationTarget: PgTarget;
  /**
   * Written to both Workers on every deploy. Undefined means no `--maintenance`
   * flag: the first step keeps the live mode, or refuses during a freeze.
   */
  maintenance: MaintenanceMode | undefined;
  /** The app's `/health` names it, so the last step can tell it from the version it replaces. */
  release: string;
}

export interface PgDeployStep {
  description: string;
  run: () => Promise<void>;
  /** The Worker this step puts live. */
  worker?: string;
}

function pnpm(args: string[]): void {
  execFileSync("pnpm", args, { cwd: root, stdio: "inherit" });
}

function appConfigPath(target: PgDeployTarget): string {
  return `${root}apps/server/wrangler.${target}.jsonc`;
}

function workerName(target: PgDeployTarget, role: "app" | "jobs"): string {
  return `mytuums-${target}-${role}`;
}

/** Both Workers read DATABASE_URL; read only secret names, never values. */
function checkDatabaseSecret(target: PgDeployTarget, role: "app" | "jobs"): void {
  const filter = role === "app" ? "@my-tuums/server" : "@my-tuums/jobs";
  let output: string;
  try {
    output = execFileSync(
      "pnpm",
      [
        "--filter",
        filter,
        "exec",
        "wrangler",
        "secret",
        "list",
        "--config",
        `wrangler.${target}.jsonc`,
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    // SAFETY: execFileSync rejects with the child's stderr attached.
    const stderr = (error as { stderr?: string | Buffer }).stderr?.toString().trim() ?? "";
    throw new PgDeployError(
      `Cannot list the ${workerName(target, role)} Worker's secrets${stderr ? `: ${stderr}` : "."}`,
    );
  }
  assertDatabaseSecret(workerName(target, role), secretNames(output));
}

async function readDatabaseState(
  target: PgTarget,
): Promise<{ marker: EnvironmentName | null; accounts: number | null }> {
  const client = new pg.Client({
    connectionString: target.url,
    application_name: "mytuums-deploy",
  });
  await client.connect();
  try {
    const table = await client.query<{ present: boolean }>(
      "select to_regclass('public.environment_identity') is not null as present",
    );
    const users = await client.query<{ n: number | null }>(
      `select case when to_regclass('public."user"') is null then null
         else (select count(*)::int from public."user") end as n`,
    );
    const accounts = users.rows[0]?.n ?? null;
    if (!table.rows[0]?.present) return { marker: null, accounts };
    const result = await client.query<{ environment: string }>(
      "select environment from public.environment_identity where id",
    );
    const parsed = z
      .enum(["preview", "production", "development", "test"])
      .safeParse(result.rows[0]?.environment);
    return { marker: parsed.success ? parsed.data : null, accounts };
  } finally {
    await client.end().catch(() => {});
  }
}

async function checkMigrationHistory(target: PgTarget): Promise<void> {
  const client = new pg.Client({
    connectionString: target.url,
    application_name: "mytuums-deploy",
  });
  await client.connect();
  try {
    await assertMigrationHistory(client);
  } finally {
    await client.end().catch(() => {});
  }
}

function readBucketMarker(input: PgDeployInput): EnvironmentName | null {
  try {
    const output = execFileSync(
      "pnpm",
      [
        "exec",
        "wrangler",
        "r2",
        "object",
        "get",
        `${input.bucketName}/environment.json`,
        "--pipe",
        "--remote",
        "--jurisdiction",
        "eu",
        "--config",
        appConfigPath(input.target),
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const parsed = z
      .object({ environment: z.enum(["preview", "production", "development", "test"]) })
      .safeParse(JSON.parse(output));
    return parsed.success ? parsed.data.environment : null;
  } catch (error) {
    // A missing object is the first-deploy case; anything else means the bucket
    // could belong to another environment, so refuse rather than overwrite.
    // SAFETY: execFileSync rejects with an error that carries the child's stderr.
    const stderr = (error as { stderr?: string | Buffer }).stderr?.toString() ?? "";
    if (/does not exist|NoSuchKey|not found/iu.test(stderr)) return null;
    throw new PgDeployError(`Cannot read the ${input.target} bucket identity marker; refusing.`);
  }
}

async function checkMarkers(input: PgDeployInput): Promise<void> {
  const state = await readDatabaseState(input.migrationTarget);
  assertMarkers(input.target, {
    database: state.marker,
    bucket: readBucketMarker(input),
    accounts: state.accounts,
  });
}

function writeBucketMarker(input: PgDeployInput): void {
  execFileSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "r2",
      "object",
      "put",
      `${input.bucketName}/environment.json`,
      "--pipe",
      "--remote",
      "--jurisdiction",
      "eu",
      "--content-type",
      "application/json",
      "--config",
      appConfigPath(input.target),
    ],
    {
      cwd: root,
      input: JSON.stringify({ environment: input.target }),
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
}

// `deployments status --json`: the versions of the latest deployment.
const deploymentSchema = z.object({ versions: z.array(z.object({ version_id: z.string() })) });
// `versions view --json`: bindings are read loosely; only MAINTENANCE_MODE's own entry is held to a shape.
const versionSchema = z.object({
  resources: z.object({ bindings: z.array(z.record(z.string(), z.unknown())) }),
});
const maintenanceBindingSchema = z.object({
  type: z.literal("plain_text"),
  name: z.literal("MAINTENANCE_MODE"),
  text: z.enum(MAINTENANCE_MODES),
});

/** Wrangler prints nothing before `--json` output (printBanner is off), but skip any leading line. */
export function parseWranglerJson<T>(stdout: string, schema: z.ZodType<T>): T {
  const start = stdout.search(/[{[]/u);
  if (start < 0) throw new PgDeployError("wrangler returned no JSON.");
  return schema.parse(JSON.parse(stdout.slice(start)));
}

/** The version ids of the latest deployment; none at all is unreadable, never "open". */
export function deploymentVersionIds(stdout: string): string[] {
  const { versions } = parseWranglerJson(stdout, deploymentSchema);
  if (versions.length === 0) throw new PgDeployError("The latest deployment lists no versions.");
  return versions.map((version) => version.version_id);
}

/**
 * A version's MAINTENANCE_MODE. The Worker reads an absent variable as `off`;
 * a binding of that name with any other type or value is refused.
 */
export function versionMaintenance(stdout: string): MaintenanceMode {
  const { bindings } = parseWranglerJson(stdout, versionSchema).resources;
  const binding = bindings.find((item) => item.name === "MAINTENANCE_MODE");
  return binding === undefined ? "off" : maintenanceBindingSchema.parse(binding).text;
}

/**
 * Only wrangler's own wording: the CLI's "has no deployments" error and the
 * Workers API's not-found code. Any other failure (a missing config, a bad
 * login, the network) is not "never deployed".
 */
export function isNeverDeployed(stderr: string): boolean {
  return /The Worker \S+ has no deployments\.|\[code: 10007\]/u.test(stderr);
}

/** Runs one wrangler read for a Worker and returns stdout; a failure carries stderr. */
type WranglerRead = (args: string[]) => string;

function wranglerRead(target: PgDeployTarget, role: "app" | "jobs"): WranglerRead {
  const filter = role === "app" ? "@my-tuums/server" : "@my-tuums/jobs";
  return (args) => {
    try {
      return execFileSync(
        "pnpm",
        [
          "--filter",
          filter,
          "exec",
          "wrangler",
          ...args,
          "--json",
          "--config",
          `wrangler.${target}.jsonc`,
        ],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      // SAFETY: execFileSync rejects with the child's stderr attached.
      const stderr = (error as { stderr?: string | Buffer }).stderr?.toString().trim() ?? "";
      throw new PgDeployError(stderr || "wrangler failed without output.");
    }
  };
}

function unreadable(target: PgDeployTarget, role: "app" | "jobs", cause: unknown): PgDeployError {
  const detail = (cause instanceof Error ? cause.message : String(cause)).slice(0, 300);
  return new PgDeployError(
    `Cannot read the live MAINTENANCE_MODE of ${workerName(target, role)}; refusing to deploy without ` +
      `knowing whether writes are frozen. Pass --maintenance=writes-blocked or --maintenance=off to ` +
      `deploy anyway. Detail: ${detail}`,
  );
}

/**
 * The live `MAINTENANCE_MODE` of a deployed Worker, from the Workers API with
 * the token the deploy already uses; null when the Worker has never been
 * deployed. Every other failure of either read refuses with one message.
 */
export function readLiveMaintenance(
  target: PgDeployTarget,
  role: "app" | "jobs",
  read: WranglerRead = wranglerRead(target, role),
): MaintenanceMode | null {
  let status: string;
  try {
    status = read(["deployments", "status"]);
  } catch (error) {
    if (error instanceof PgDeployError && isNeverDeployed(error.message)) return null;
    throw unreadable(target, role, error);
  }
  try {
    const modes = deploymentVersionIds(status).map((id) =>
      versionMaintenance(read(["versions", "view", id])),
    );
    return modes.includes("writes-blocked") ? "writes-blocked" : "off";
  } catch (error) {
    throw unreadable(target, role, error);
  }
}

/**
 * An explicit `--maintenance` is always obeyed. Without it the deploy keeps
 * the live mode: it proceeds with `off` when both Workers are open, and
 * refuses when either is frozen or a mode cannot be read (fail closed). A
 * Worker that has never been deployed has nothing to protect.
 */
export function resolveMaintenance(
  target: PgDeployTarget,
  explicit: MaintenanceMode | undefined,
  read: (role: "app" | "jobs") => MaintenanceMode | null = (role) =>
    readLiveMaintenance(target, role),
): MaintenanceMode {
  if (explicit !== undefined) return explicit;
  const live = (["app", "jobs"] as const).map((role) => ({
    worker: workerName(target, role),
    mode: read(role),
  }));
  if (live.some(({ mode }) => mode === "writes-blocked")) {
    const state = live.map(({ worker, mode }) => `${worker}: ${mode ?? "not deployed"}`).join(", ");
    throw new PgDeployError(
      `Writes are frozen (${state}); nothing was changed. Pass --maintenance=writes-blocked to deploy and ` +
        "keep the freeze, or --maintenance=off to lift it on purpose.",
    );
  }
  return "off";
}
export function pgDeploySteps(
  input: PgDeployInput,
  readMaintenance?: (role: "app" | "jobs") => MaintenanceMode | null,
): PgDeployStep[] {
  assertMigrationTarget(input.target, input.migrationTarget, input.environment);
  const target = input.target;
  // Set by the first step; every Worker deploy reads it only after that ran.
  let maintenance = input.maintenance;
  const mode = (): MaintenanceMode => {
    if (maintenance === undefined)
      throw new PgDeployError("The maintenance mode was not resolved.");
    return maintenance;
  };
  const planned = (app: "@my-tuums/jobs" | "@my-tuums/server") =>
    workerDeployArgs(app, `wrangler.${target}.jsonc`, maintenance ?? LIVE_MODE);
  const release = ["--var", `RELEASE:${input.release}`];

  const steps: PgDeployStep[] = [
    {
      description:
        maintenance === undefined
          ? `read the live MAINTENANCE_MODE of ${workerName(target, "app")} and ${workerName(target, "jobs")}; stop if writes are frozen`
          : `use the explicit MAINTENANCE_MODE:${maintenance}; the live mode is not read`,
      // A refusal rejects like every other step's failure.
      run: () =>
        Promise.resolve().then(() => {
          maintenance = resolveMaintenance(target, maintenance, readMaintenance);
          console.log(`Both Workers will be deployed with MAINTENANCE_MODE:${maintenance}.`);
        }),
    },
    {
      description: `check ${target} database and bucket identity markers, and that the database holds the copied accounts`,
      run: () => checkMarkers(input),
    },
    // The migrations step refuses the same, but only once the new link fetcher is live.
    {
      description: `check the committed migrations against those the ${target} database ran`,
      run: () => checkMigrationHistory(input.migrationTarget),
    },
    {
      description: `check ${workerName(target, "app")} has the DATABASE_URL secret`,
      run: () => Promise.resolve(checkDatabaseSecret(target, "app")),
    },
    {
      description: `check ${workerName(target, "jobs")} has the DATABASE_URL secret`,
      run: () => Promise.resolve(checkDatabaseSecret(target, "jobs")),
    },
    { description: "pnpm build", run: () => Promise.resolve(pnpm(["build"])) },
    {
      description: `pnpm --filter @my-tuums/link-fetcher exec wrangler deploy --config wrangler.${target}.jsonc`,
      run: () =>
        Promise.resolve(
          pnpm([
            "--filter",
            "@my-tuums/link-fetcher",
            "exec",
            "wrangler",
            "deploy",
            "--config",
            `wrangler.${target}.jsonc`,
          ]),
        ),
    },
    {
      description: `wait for the ${target} link fetcher`,
      run: () => waitForLinkFetcher(target),
    },
    {
      description: `Postgres migrations on ${targetLabel(input.migrationTarget)} as the migration login`,
      run: () =>
        runPgMigrate({
          target: input.migrationTarget,
          environment: target,
          // The host and branch were checked above; CI cannot type the phrase.
          confirm: () =>
            Promise.resolve(targetConfirmation(target, input.migrationTarget, input.environment)),
        }),
    },
    {
      description: `grant app role ${input.environment.appRole} and record environment ${target}`,
      run: () =>
        runPgGrant({
          target: input.migrationTarget,
          appRole: input.environment.appRole,
          environment: target,
          confirm: () =>
            Promise.resolve(targetConfirmation(target, input.migrationTarget, input.environment)),
        }),
    },
    {
      description:
        `wrangler r2 object put ${input.bucketName}/environment.json --pipe --remote ` +
        `--jurisdiction eu --config apps/server/wrangler.${target}.jsonc`,
      run: () => Promise.resolve(writeBucketMarker(input)),
    },
    // The build and migrations take minutes: look again just before the Workers are replaced.
    // Safe to refuse here: migrations are additive and a rerun finishes the deploy (docs/operations.md).
    ...(input.maintenance === undefined
      ? [
          {
            description: `re-read the live MAINTENANCE_MODE of ${workerName(target, "app")} and ${workerName(target, "jobs")}; stop if writes became frozen`,
            run: () =>
              Promise.resolve().then(() => {
                maintenance = resolveMaintenance(target, input.maintenance, readMaintenance);
              }),
          },
        ]
      : []),
    {
      description: `pnpm ${planned("@my-tuums/jobs").join(" ")}`,
      worker: workerName(target, "jobs"),
      run: () =>
        Promise.resolve(
          pnpm(workerDeployArgs("@my-tuums/jobs", `wrangler.${target}.jsonc`, mode())),
        ),
    },
    {
      description: `pnpm ${[...planned("@my-tuums/server"), ...release].join(" ")}`,
      worker: workerName(target, "app"),
      run: () =>
        Promise.resolve(
          pnpm([
            ...workerDeployArgs("@my-tuums/server", `wrangler.${target}.jsonc`, mode()),
            ...release,
          ]),
        ),
    },
  ];

  if (target === "production") {
    steps.push({
      description:
        "pnpm --filter @my-tuums/branding exec wrangler deploy --config wrangler.production.jsonc",
      run: () =>
        Promise.resolve(
          pnpm([
            "--filter",
            "@my-tuums/branding",
            "exec",
            "wrangler",
            "deploy",
            "--config",
            "wrangler.production.jsonc",
          ]),
        ),
    });
    steps.push({
      description: `wait for ${input.webOrigin}/health to report ok for ${input.release}`,
      run: () => waitForHealthy(input.webOrigin, fetch, { release: input.release }),
    });
  } else {
    steps.push({
      description: `verify ${input.webOrigin}/health through Access`,
      run: () => verifyPreviewHealth(input.webOrigin, input.release),
    });
  }
  return steps;
}

/**
 * Preview answers only through Cloudflare Access, so this needs the service token of
 * docs/operations.md. Without it nothing can be read, and the deploy says so.
 */
export async function verifyPreviewHealth(
  origin: string,
  release: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<void> {
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = env;
  if (id && secret) {
    const headers = { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
    return waitForHealthy(origin, send, { headers, release });
  }
  // In CI an annotation, or a green job would hide it.
  console.warn(
    `${env.GITHUB_ACTIONS ? "::warning::" : ""}NOT VERIFIED: ${origin}/health was not read. Set CF_ACCESS_CLIENT_ID ` +
      "and CF_ACCESS_CLIENT_SECRET, or open it through Access before reopening writes.",
  );
}

const appSchema = z.object({
  r2_buckets: z.array(z.object({ bucket_name: z.string() })).min(1),
  vars: z.object({ WEB_ORIGIN: z.string(), GOOGLE_ANALYTICS: z.enum(["enabled", "disabled"]) }),
});

function readAppConfig(target: PgDeployTarget) {
  return appSchema.parse(unstable_readConfig({ config: appConfigPath(target) }));
}

/**
 * What `/health` and a browser error report name: "0.10.7+f273c208", or the version alone without a
 * commit.
 */
export function appRelease(version: string, commit?: string): string {
  return commit ? `${version}+${commit.slice(0, 8)}` : version;
}

function packageVersion(): string {
  const manifest = readFileSync(`${root}package.json`, "utf8");
  return z.object({ version: z.string() }).parse(JSON.parse(manifest)).version;
}

const readGit = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

/** The build, the migrations and wrangler all use the files on disk: they must be `commit`'s. */
export function requireCheckout(commit: string, git = readGit): void {
  // The tree first: a commit made between the two reads still moves HEAD.
  const changes = git("status", "--porcelain");
  const head = git("rev-parse", "HEAD");
  if (head === commit && !changes) return;
  throw new PgDeployError(
    `Deployment requires an unchanged, clean checkout of ${commit}. ` +
      (changes ? `Local changes:\n${changes}` : `HEAD is ${head}.`),
  );
}

/** An older commit, such as a re-run workflow's, must not replace the newer release that is live. */
export async function requireBranchTip(
  commit: string,
  branch: string,
  read: ReadRepository,
  allowRollback: boolean,
): Promise<void> {
  const tip = z
    .object({ object: z.object({ sha: z.string() }) })
    .parse(JSON.parse(await read(`git/ref/heads/${branch}`))).object.sha;
  if (tip === commit) return;
  if (!allowRollback)
    throw new PgDeployError(
      `${branch} on GitHub is at ${tip}, not ${commit}; nothing was changed. Deploy its latest ` +
        "commit, or pass --allow-rollback to deploy this one on purpose.",
    );
  console.log(`Rollback: deploying ${commit} although ${branch} on GitHub is at ${tip}.`);
}

/** The commit CI names, or the checkout's. */
function deploymentCommit(): string {
  return z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(
      process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA ?? readGit("rev-parse", "HEAD"),
    );
}

async function assertDeployment(
  target: PgDeployTarget,
  commit: string,
  allowRollback: boolean,
): Promise<void> {
  const branch =
    process.env.WORKERS_CI_BRANCH ??
    process.env.GITHUB_REF_NAME ??
    readGit("branch", "--show-current");
  requireDeploymentBranch(target, branch);
  requireCheckout(commit);
  const headers = githubHeaders(process.env.GITHUB_TOKEN);
  const read = repositoryReader(headers);
  await waitForPreviewChecks(
    commit,
    () => read(`commits/${commit}/check-runs?per_page=100`),
    target,
    await currentCheckSuite(headers),
    () => requireTestedTree(commit, branch, target, read),
  );
  // After the wait: a newer commit can land while the checks run.
  await requireBranchTip(commit, branch, read, allowRollback);
}

/** The build and the migrations take minutes, so the checkout is read again before every step. */
export async function runSteps(steps: PgDeployStep[], checkCheckout: () => void): Promise<void> {
  const live: string[] = [];
  for (const step of steps) {
    console.log(step.description);
    try {
      checkCheckout();
      await step.run();
    } catch (error) {
      if (!live.length || !(error instanceof Error)) throw error;
      throw new PgDeployError(
        `${error.message}\nALREADY LIVE with this release: ${live.join(" and ")}. ` +
          `Not finished: "${step.description}" and every step after it. Fix the cause and run the deploy again.`,
        { cause: error },
      );
    }
    if (step.worker) live.push(step.worker);
  }
}

export async function runPgDeploy(options: {
  target: PgDeployTarget;
  dryRun: boolean;
  maintenance: MaintenanceMode | undefined;
  allowRollback: boolean;
}): Promise<void> {
  const { target, dryRun, maintenance, allowRollback } = options;
  const environments = readPgEnvironments();
  const environment = environments[target];
  const app = readAppConfig(target);
  const migrationUrl = process.env.MIGRATION_DATABASE_URL;
  let migrationTarget: PgTarget;
  if (migrationUrl !== undefined) {
    migrationTarget = resolvePgTarget({ DATABASE_URL: migrationUrl });
  } else if (dryRun) {
    // Dry runs need no login and no secret: the recorded host and branch stand in for them.
    migrationTarget = resolvePgTarget({
      DATABASE_URL: `postgres://dry-run.${environment.branch}@${environment.host}/postgres`,
    });
  } else {
    throw new PgDeployError(
      "Set MIGRATION_DATABASE_URL to the migration login's direct connection before deploying.",
    );
  }

  const commit = deploymentCommit();
  const release = appRelease(packageVersion(), commit);
  const input: PgDeployInput = {
    target,
    environment,
    bucketName: app.r2_buckets[0]?.bucket_name ?? "",
    webOrigin: app.vars.WEB_ORIGIN,
    migrationTarget,
    maintenance,
    release,
  };
  const steps = pgDeploySteps(input);
  if (dryRun) {
    for (const step of steps) console.log(`[dry-run] ${step.description}`);
    return;
  }

  await assertDeployment(target, commit, allowRollback);
  if (
    !process.env.VITE_GOOGLE_CLIENT_ID ||
    process.env.VITE_SOCIAL_PROVIDERS !== "google,discord,twitch"
  ) {
    throw new PgDeployError(
      "Supply the target's public Google client ID and VITE_SOCIAL_PROVIDERS=google,discord,twitch before building.",
    );
  }
  process.env.VITE_WEB_ORIGIN = app.vars.WEB_ORIGIN;
  process.env.VITE_GOOGLE_ANALYTICS = app.vars.GOOGLE_ANALYTICS;
  process.env.VITE_APP_RELEASE = release;
  console.log(`Deploying verified ${target} commit to Postgres ${targetLabel(migrationTarget)}.`);
  await runSteps(steps, () => requireCheckout(commit));
  console.log(
    target === "production"
      ? "Production is deployed on Postgres and /health reports ok. Verify provider behavior before reopening writes or schedules."
      : "Preview deployment commands completed. Verify provider behavior before reopening writes or schedules.",
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { values } = parseArgs({
      options: {
        target: { type: "string", default: "preview" },
        "dry-run": { type: "boolean", default: false },
        maintenance: { type: "string" },
        "allow-rollback": { type: "boolean", default: false },
      },
    });
    await runPgDeploy({
      target: z.enum(["preview", "production"]).parse(values.target),
      dryRun: values["dry-run"] === true,
      maintenance: z.enum(MAINTENANCE_MODES).optional().parse(values.maintenance),
      allowRollback: values["allow-rollback"] === true,
    });
  } catch (error) {
    console.error(
      error instanceof PgDeployError || error instanceof Error
        ? error.message
        : "Postgres deployment failed. Check the target, markers and the first error before retrying.",
    );
    process.exitCode = 1;
  }
}
