import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runPgMigrate } from "../../scripts/migrate-pg.js";
import { committedPgMigrationsFolder } from "./testing.js";

/** The one local development database; it deliberately does not end in `_test`. */
export const DEVELOPMENT_DATABASE = "mytuums_development";
export const DEVELOPMENT_PORT = 55434;
export const DEVELOPMENT_ADMIN_URL =
  "postgres://mytuums:mytuums_local_only@127.0.0.1:55434/postgres";
export const DEVELOPMENT_COMPOSE_FILE = fileURLToPath(
  new URL("../../compose.dev.yml", import.meta.url),
);
const DEVELOPMENT_SERVICE = "postgres";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const IDENTIFIER = /^[a-z0-9_]+$/;

const run = promisify(execFile);

/**
 * The destructive development helpers must never reach a test database or a
 * remote host. These guards run before any connection is opened.
 */
export function assertDevelopmentDatabaseName(database: string): void {
  if (!IDENTIFIER.test(database) || database.length > 63)
    throw new Error(
      `refusing development database "${database}": the name must be a safe identifier`,
    );
  if (database.endsWith("_test"))
    throw new Error(`refusing development database "${database}": test databases end in _test`);
}

export function assertDevelopmentHost(connectionString: string): void {
  const { hostname, search } = new URL(connectionString);
  if (!LOOPBACK_HOSTS.has(hostname) || search !== "")
    throw new Error(`refusing database host "${hostname}": development only runs on localhost`);
}

function adminUrl(connectionString: string): URL {
  const url = new URL(connectionString);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    throw new Error("the development database address must be postgres://");
  assertDevelopmentHost(connectionString);
  return url;
}

/** The development database URL derived from the local admin address. */
export function developmentDatabaseUrl(admin = DEVELOPMENT_ADMIN_URL): string {
  const url = adminUrl(admin);
  assertDevelopmentDatabaseName(DEVELOPMENT_DATABASE);
  url.pathname = `/${DEVELOPMENT_DATABASE}`;
  return url.toString();
}

function portMessage(): Error {
  return new Error(
    `Port ${DEVELOPMENT_PORT} is already in use by another program; stop it and run pnpm dev again.`,
  );
}

async function dockerInfo(): Promise<void> {
  try {
    await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 });
  } catch (error) {
    // SAFETY: execFile rejects with a Node error carrying an errno code.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "Docker is not installed; install Docker Engine with Compose and run pnpm dev again.",
        { cause: error },
      );
    throw new Error("Docker is not running; start Docker and run pnpm dev again.", {
      cause: error,
    });
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

async function serviceRunning(): Promise<boolean> {
  try {
    const { stdout } = await run(
      "docker",
      ["compose", "-f", DEVELOPMENT_COMPOSE_FILE, "ps", "--status", "running", "--services"],
      { timeout: 15_000 },
    );
    return stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .includes(DEVELOPMENT_SERVICE);
  } catch {
    return false;
  }
}

/** Starts the local Postgres service when it is not already running. */
export async function ensureDevelopmentService(): Promise<void> {
  await dockerInfo();
  if (!(await serviceRunning()) && (await portOpen(DEVELOPMENT_PORT))) throw portMessage();
  try {
    await run("docker", ["compose", "-f", DEVELOPMENT_COMPOSE_FILE, "up", "-d", "--wait"], {
      timeout: 120_000,
    });
  } catch (error) {
    // SAFETY: execFile rejects with a child-process error that carries stderr.
    const stderr = String((error as { stderr?: string }).stderr ?? "");
    if (/port is already allocated|address already in use/iu.test(stderr)) throw portMessage();
    throw new Error(
      "Could not start the local Postgres container; run pnpm dev:db:down and try pnpm dev again.",
      { cause: error },
    );
  }
}

/**
 * Creates the development database when it is missing, then applies the same
 * migrations as `db:migrate:pg`. `fresh` is true when the schema was absent, so
 * the caller seeds only a new database.
 */
export async function prepareDevelopmentDatabase(options: { adminUrl?: string } = {}): Promise<{
  fresh: boolean;
}> {
  const admin = adminUrl(options.adminUrl ?? DEVELOPMENT_ADMIN_URL);
  const url = developmentDatabaseUrl(admin.toString());
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  let fresh: boolean;
  try {
    const existing = await client.query("select 1 from pg_database where datname = $1", [
      DEVELOPMENT_DATABASE,
    ]);
    fresh = existing.rowCount === 0;
    if (fresh) {
      await client.query(
        `CREATE DATABASE "${DEVELOPMENT_DATABASE}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE template0`,
      );
    }
  } finally {
    await client.end();
  }
  if (!fresh) {
    // The admin connection sits on `postgres`; look for the schema in the
    // development database itself.
    const development = new pg.Client({ connectionString: url });
    await development.connect();
    try {
      const schema = await development.query<{ present: boolean }>(
        "select to_regclass('public.game') is not null as present",
      );
      fresh = schema.rows[0]?.present !== true;
    } finally {
      await development.end();
    }
  }
  try {
    await runPgMigrate({
      target: {
        url,
        host: new URL(url).hostname,
        database: DEVELOPMENT_DATABASE,
        direct: true,
      },
      environment: "development",
      // The guards above already proved this is the fixed local development
      // database; the interactive host confirmation belongs to hosted tools.
      confirm: () => Promise.resolve(new URL(url).hostname),
      migrationsFolder: committedPgMigrationsFolder,
      log: () => {},
    });
  } catch (error) {
    throw new Error(
      "Postgres migration failed; check the local Postgres container, then run pnpm dev:db:reset and pnpm dev again.",
      { cause: error },
    );
  }
  return { fresh };
}

/** Drops and recreates the development database after an exact typed confirmation. */
export async function resetDevelopmentDatabase(
  confirm: (question: string) => Promise<string>,
): Promise<void> {
  const admin = adminUrl(DEVELOPMENT_ADMIN_URL);
  assertDevelopmentDatabaseName(DEVELOPMENT_DATABASE);
  const answer = await confirm(
    `This deletes the local development database "${DEVELOPMENT_DATABASE}". Type "${DEVELOPMENT_DATABASE}" to confirm: `,
  );
  if (answer.trim() !== DEVELOPMENT_DATABASE)
    throw new Error("Confirmation did not match; nothing was dropped.");
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${DEVELOPMENT_DATABASE}" WITH (FORCE)`);
    await client.query(
      `CREATE DATABASE "${DEVELOPMENT_DATABASE}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE template0`,
    );
  } finally {
    await client.end();
  }
}
