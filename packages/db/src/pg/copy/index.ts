import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import {
  assertToolTarget,
  confirmTargetWrite,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  PgTargetError,
  type PgTarget,
  type PgToolEnvironment,
} from "../../../scripts/pg-target.js";
import { addSummaries, Checksum, emptySummary, summariesEqual, type Summary } from "./checksum.js";
import {
  bannedSessionSql,
  checkRow,
  DERIVED_CHECKS,
  FOREIGN_KEYS,
  isNumber,
  isText,
  PLANS,
  RowValueError,
  SKIPPED_SOURCES,
  SOURCE_TABLES,
  STALE_CHECKS,
  TARGET_TABLES,
  targetGroups,
  UNIQUE_CHECKS,
  type SourceRow,
  type SourceValue,
  type SqliteValue,
  type TablePlan,
  type TargetRow,
  type TargetValue,
} from "./tables.js";

export { RowValueError } from "./tables.js";
export { canonicalRow, canonicalValue } from "./checksum.js";

/** Anything that stops the copy; every line is safe to print (no row values, no URL). */
export class CopyError extends Error {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = "CopyError";
    this.details = details;
  }
}

export interface CopyOptions {
  /** A SQLite file imported from `wrangler d1 export`, opened read-only. */
  sourcePath: string;
  /** The Postgres target; only `DATABASE_URL`'s value, never printed. */
  databaseUrl: string;
  /** Which recorded environment the target must belong to. */
  environment: PgToolEnvironment;
  /** Continue from the first table that does not match instead of refusing. */
  resume?: boolean;
  confirm: (question: string) => Promise<string>;
  log?: (line: string) => void;
  /** Test seam: runs after the checks and before the first write. */
  beforeLoad?: () => Promise<void> | void;
}

export interface CopyResult {
  /** Rows available per D1 source table. */
  sourceRows: Record<string, number>;
  /** Postgres table name -> row count and checksum after the copy. */
  target: Record<string, Summary>;
  timings: Record<string, number>;
}

const BATCH_ROWS = 500;
const MAX_PARAMETERS = 30_000;
const MAX_PROBLEMS = 25;
const MAX_REFS = 5;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function decodeSourceValue(value: SqliteValue): SourceValue {
  if (value === null || isText(value) || isNumber(value)) return value;
  throw new RowValueError("unexpected SQLite value type (no BLOB columns are copied)");
}

function* decodeRows(rows: Iterable<Record<string, SqliteValue>>): Iterable<SourceRow> {
  for (const values of rows) {
    const row: SourceRow = new Map();
    for (const [key, value] of Object.entries(values)) row.set(key, decodeSourceValue(value));
    yield row;
  }
}

function readRows(source: DatabaseSync, plan: TablePlan, now: number): Iterable<SourceRow> {
  const query = plan.query(now);
  return decodeRows(source.prepare(query.text).iterate(...query.params));
}

function numberCell(value: SqliteValue | undefined, label: string): number {
  if (!isNumber(value)) throw new Error(`copy: ${label} was not a number`);
  return value;
}

function scalarCount(
  source: DatabaseSync,
  text: string,
  params: readonly (string | number)[] = [],
): number {
  const row = source.prepare(text).get(...params);
  return numberCell(row?.n, text);
}

function sourceTableNames(source: DatabaseSync): Set<string> {
  const rows = source.prepare("select name from sqlite_master where type = 'table'").all();
  return new Set(rows.map((row) => String(row.name)));
}

function assertCompleteSource(source: DatabaseSync): void {
  const present = sourceTableNames(source);
  const missing = SOURCE_TABLES.filter((table) => !present.has(table));
  if (missing.length > 0) {
    throw new CopyError("The SQLite file is not a complete D1 export.", [
      `missing tables: ${missing.join(", ")}`,
    ]);
  }
}

export async function assertMigratedTarget(client: pg.Client): Promise<void> {
  // `current_user`, not the login's user name: PlanetScale's carries a branch suffix.
  const { rows } = await client.query<{ table_name: string; table_owner: string; me: string }>(
    `select c.relname as table_name, r.rolname as table_owner, current_user as me
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     join pg_roles r on r.oid = c.relowner
     where n.nspname = 'public' and c.relkind = 'r'`,
  );
  // The deploy marker is infrastructure, not D1 data; it is neither copied nor
  // compared. Every other public table must belong to the copy plan.
  const infrastructure = new Set(["environment_identity"]);
  const present = new Set(rows.map((row) => row.table_name));
  const missing = TARGET_TABLES.filter((table) => !present.has(table));
  const extra = [...present]
    .filter((table) => !TARGET_TABLES.includes(table) && !infrastructure.has(table))
    .sort();
  if (missing.length > 0 || extra.length > 0) {
    throw new CopyError("The Postgres schema is not the committed migration set.", [
      ...(missing.length > 0 ? [`missing tables: ${missing.join(", ")}`] : []),
      ...(extra.length > 0 ? [`unknown tables: ${extra.join(", ")}`] : []),
    ]);
  }
  const foreign = rows.filter((row) => row.table_owner !== row.me).map((row) => row.table_name);
  if (foreign.length > 0) {
    throw new CopyError(
      "The copy login does not own every table; run the migrations with the copy login.",
      [`not owned by ${rows[0]?.me ?? "this role"}: ${foreign.join(", ")}`],
    );
  }
}

interface TriggerState {
  table: string;
  name: string;
  enabled: string;
}

/** Every public user trigger on a planned table, with its `tgenabled` state. */
async function userTriggerStates(client: pg.Client): Promise<TriggerState[]> {
  const { rows } = await client.query<{
    table_name: string;
    trigger_name: string;
    enabled: string;
  }>(
    `select c.relname as table_name, t.tgname as trigger_name, t.tgenabled as enabled
     from pg_trigger t
     join pg_class c on c.oid = t.tgrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and not t.tgisinternal
       and c.relname = any($1::text[])
     order by c.relname, t.tgname`,
    [TARGET_TABLES],
  );
  return rows.map((row) => ({
    table: row.table_name,
    name: row.trigger_name,
    enabled: row.enabled,
  }));
}

async function setUserTriggers(client: pg.Client, disabled: boolean): Promise<void> {
  const action = disabled ? "disable" : "enable";
  for (const table of TARGET_TABLES) {
    await client.query(`alter table ${quote(table)} ${action} trigger user`);
  }
}

/** After the load every user trigger must be back on and every FK validated. */
async function assertTriggerState(client: pg.Client): Promise<string[]> {
  const broken: string[] = [];
  const triggers = await userTriggerStates(client);
  const off = triggers.filter((trigger) => trigger.enabled !== "O");
  if (off.length > 0) {
    broken.push(
      `user triggers not enabled: ${off.map((trigger) => `${trigger.table}.${trigger.name}`).join(", ")}`,
    );
  }
  const { rows } = await client.query<{ conname: string }>(
    `select con.conname from pg_constraint con
     join pg_class c on c.oid = con.conrelid
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and con.contype = 'f' and not con.convalidated
       and c.relname = any($1::text[])`,
    [TARGET_TABLES],
  );
  for (const row of rows) broken.push(`foreign key ${row.conname} is not validated`);
  return broken;
}

/** Freshly migrated means every planned table exists and carries no rows. */
async function assertTargetEmpty(
  client: pg.Client,
  resume: boolean,
  log: (line: string) => void,
): Promise<void> {
  const nonEmpty: string[] = [];
  for (const table of TARGET_TABLES) {
    const { rows } = await client.query<{ present: boolean }>(
      `select exists(select 1 from ${quote(table)} limit 1) as present`,
    );
    if (rows[0]?.present) nonEmpty.push(table);
  }
  if (nonEmpty.length === 0) return;
  if (!resume) {
    throw new CopyError("The Postgres target is not empty; nothing was written.", [
      `tables with rows: ${nonEmpty.join(", ")}`,
      "run against a freshly migrated database, or pass --resume to continue an interrupted copy",
    ]);
  }
  log(`  resuming into a non-empty target (${nonEmpty.length} tables already hold rows)`);
}

interface Report {
  expected: Map<string, Summary>;
  sourceCounts: Record<string, number>;
  problems: string[];
  warnings: string[];
}

function readReport(
  source: DatabaseSync,
  now: number,
  log: (line: string) => void,
  targetWarnings: readonly string[] = [],
): Report {
  const expected = new Map<string, Summary>();
  const sourceCounts: Record<string, number> = {};
  const problems: string[] = [];
  const warnings: string[] = [...targetWarnings];
  let droppedProblems = 0;

  const problem = (text: string) => {
    if (problems.length < MAX_PROBLEMS) problems.push(text);
    else droppedProblems += 1;
  };

  for (const plan of PLANS) {
    sourceCounts[plan.source] = scalarCount(
      source,
      `select count(*) as n from ${quote(plan.source)}`,
    );
    const checksum = new Checksum();
    let index = 0;
    for (const raw of readRows(source, plan, now)) {
      index += 1;
      try {
        const row = plan.map(raw);
        if (row === null) continue;
        checkRow(plan, row);
        checksum.add(row, plan.columns);
      } catch (error) {
        problem(`${plan.source} row ${index}: ${messageOf(error)}`);
      }
    }
    const current = expected.get(plan.target) ?? emptySummary();
    expected.set(plan.target, addSummaries(current, checksum.summary()));
  }

  for (const check of UNIQUE_CHECKS) {
    for (const row of source.prepare(check.sql).all()) {
      const first = numberCell(row.first, check.label);
      const last = numberCell(row.last, check.label);
      const n = numberCell(row.n, check.label);
      problem(`${check.table}: duplicate ${check.label} across rows ${first}..${last} (${n} rows)`);
    }
  }

  for (const check of DERIVED_CHECKS) {
    const rows = source.prepare(check.sql).all();
    if (rows.length > 0) {
      const refs = rows.slice(0, MAX_REFS).map((row) => String(row.id));
      const more = rows.length > MAX_REFS ? ` (+${rows.length - MAX_REFS} more)` : "";
      problem(`${check.table}: rows ${refs.join(", ")}${more}: ${check.label}`);
    }
  }

  for (const link of FOREIGN_KEYS) {
    const rows = source
      .prepare(
        `select rowid as id from ${quote(link.child)} c
         where c.${quote(link.column)} is not null and not exists (
           select 1 from ${quote(link.parent)} p where p.${quote(link.parentColumn)} = c.${quote(link.column)})
         limit ${MAX_REFS + 1}`,
      )
      .all();
    if (rows.length > 0) {
      const refs = rows.slice(0, MAX_REFS).map((row) => String(row.id));
      const more = rows.length > MAX_REFS ? ` (+${rows.length - MAX_REFS} more)` : "";
      problem(
        `${link.child}: rows ${refs.join(", ")}${more} reference a missing ${link.parent}.${link.parentColumn}`,
      );
    }
  }

  for (const check of STALE_CHECKS) {
    const query = check.sql(now);
    const count = scalarCount(source, query.text, query.params);
    if (count > 0) warnings.push(`${check.table}: ${count} ${check.label}`);
  }

  for (const [table, reason] of Object.entries(SKIPPED_SOURCES)) {
    const count = scalarCount(source, `select count(*) as n from ${quote(table)}`);
    sourceCounts[table] = count;
    if (count > 0) warnings.push(`${table}: ${count} rows are not copied (${reason})`);
  }

  const unpublished = scalarCount(
    source,
    `select count(*) as n from "game_catalog_version" where published_at is null`,
  );
  if (unpublished > 0) {
    warnings.push(`game_catalog_version: ${unpublished} unfinished versions are not copied`);
  }

  const bannedSessions = scalarCount(
    source,
    `select count(*) as n from "session" s join "user" u on u.id = s.user_id
     where u.banned = 1 and (u.ban_expires is null or u.ban_expires > ?)`,
    [now],
  );
  if (bannedSessions > 0) {
    warnings.push(
      `session: ${bannedSessions} rows belong to a banned account and are not copied (the session trigger would refuse them)`,
    );
  }

  const bannedSubscriptions = scalarCount(
    source,
    `select count(*) as n from "push_subscription" p where ${bannedSessionSql("p.session_id")}`,
    [now],
  );
  if (bannedSubscriptions > 0) {
    warnings.push(
      `push_subscription: ${bannedSubscriptions} rows belong to a banned account's session and are not copied`,
    );
  }
  const bannedDeliveries = scalarCount(
    source,
    `select count(*) as n from "push_delivery" d where exists (
       select 1 from "push_subscription" p join "session" s on s.id = p.session_id
       join "user" u on u.id = s.user_id
       where p.id = d.subscription_id and u.banned = 1
         and (u.ban_expires is null or u.ban_expires > ?))`,
    [now],
  );
  if (bannedDeliveries > 0) {
    warnings.push(
      `push_delivery: ${bannedDeliveries} rows belong to a banned account's session and are not copied`,
    );
  }

  log("Report (D1 source, before any write):");
  for (const sourceTable of SOURCE_TABLES) {
    const raw = sourceCounts[sourceTable];
    if (raw === undefined) continue;
    log(`  ${sourceTable.padEnd(26)} ${String(raw).padStart(9)} rows`);
  }
  for (const warning of warnings) log(`  warning: ${warning}`);
  for (const text of problems) log(`  problem: ${text}`);
  if (droppedProblems > 0) log(`  problem: ${droppedProblems} more not shown`);

  return { expected, sourceCounts, problems, warnings };
}

type BatchWriter = (rows: TargetRow[]) => Promise<void>;

function insertWriter(client: pg.Client, plan: TablePlan): BatchWriter {
  const names = plan.columns.map((column) => quote(column.name)).join(", ");
  const identity = plan.identityColumn ? "overriding system value " : "";
  return async (rows) => {
    if (rows.length === 0) return;
    const tuples: string[] = [];
    const values: TargetValue[] = [];
    for (const row of rows) {
      const placeholders: string[] = [];
      for (const column of plan.columns) {
        const value = row.get(column.name) ?? null;
        // node-postgres sends a JS array as a Postgres array literal; jsonb must be JSON text.
        values.push(column.kind === "json" && value !== null ? JSON.stringify(value) : value);
        placeholders.push(`$${values.length}`);
      }
      tuples.push(`(${placeholders.join(", ")})`);
    }
    const text = `insert into ${quote(plan.target)} (${names}) ${identity}values ${tuples.join(", ")}`;
    await client.query("begin");
    try {
      await client.query(text, values);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  };
}

async function loadPlan(
  source: DatabaseSync,
  client: pg.Client,
  plan: TablePlan,
  now: number,
  log: (line: string) => void,
): Promise<number> {
  const batchRows = Math.max(
    1,
    Math.min(BATCH_ROWS, Math.floor(MAX_PARAMETERS / plan.columns.length)),
  );
  const write = insertWriter(client, plan);
  let batch: TargetRow[] = [];
  let rows = 0;
  for (const raw of readRows(source, plan, now)) {
    const row = plan.map(raw);
    if (row === null) continue;
    batch.push(row);
    rows += 1;
    if (batch.length >= batchRows) {
      await write(batch);
      batch = [];
    }
  }
  await write(batch);
  log(`  loaded ${plan.target}: ${rows} rows from ${plan.source}`);
  return rows;
}

async function loadGroup(
  source: DatabaseSync,
  client: pg.Client,
  group: { target: string; plans: TablePlan[] },
  now: number,
  log: (line: string) => void,
): Promise<number> {
  let rows = 0;
  for (const plan of group.plans) rows += await loadPlan(source, client, plan, now, log);
  return rows;
}

/** Stream the target table with a ctid walk: bounded memory, no full materialization. */
async function summariseTarget(
  client: pg.Client,
  group: { target: string; plans: TablePlan[] },
): Promise<Summary> {
  const columns = group.plans[0].columns;
  const names = columns.map((column) => quote(column.name)).join(", ");
  const checksum = new Checksum();
  let after: string | null = null;
  for (;;) {
    // node-postgres returns these columns as strings/numbers/booleans/Dates/
    // arrays/objects (the TargetValue shapes), plus the physical ctid.
    const result: pg.QueryResult<{ ctid: string } & Record<string, TargetValue>> =
      await client.query(
        after === null
          ? `select ctid, ${names} from ${quote(group.target)} order by ctid limit 1000`
          : `select ctid, ${names} from ${quote(group.target)} where ctid > $1::tid order by ctid limit 1000`,
        after === null ? [] : [after],
      );
    const rows = result.rows;
    if (rows.length === 0) break;
    for (const row of rows) {
      const target: TargetRow = new Map(Object.entries(row));
      checksum.add(target, columns);
    }
    after = rows[rows.length - 1].ctid;
  }
  return checksum.summary();
}

async function deleteGroup(client: pg.Client, target: string): Promise<void> {
  await client.query(`delete from ${quote(target)}`);
}

async function resetSequences(client: pg.Client): Promise<void> {
  for (const plan of PLANS) {
    if (!plan.identityColumn) continue;
    const column = quote(plan.identityColumn);
    await client.query(
      `select setval(pg_get_serial_sequence($1, $2),
         coalesce((select max(${column}) from ${quote(plan.target)}), 1),
         (select max(${column}) from ${quote(plan.target)}) is not null)`,
      [`public.${plan.target}`, plan.identityColumn],
    );
  }
}

/** Recompute a trigger-maintained derived column, then compare it like any other. */
async function rebuildDerivedColumns(client: pg.Client): Promise<number> {
  const { rowCount } = await client.query(
    `update game g set favorite_count = (
       select count(*) from game_favorite f where f.game_id = g.igdb_id)`,
  );
  return rowCount ?? 0;
}

async function assertForeignKeys(client: pg.Client): Promise<string[]> {
  const broken: string[] = [];
  for (const link of FOREIGN_KEYS) {
    const { rows } = await client.query(
      `select 1 from ${quote(link.child)} c
       where c.${quote(link.column)} is not null and not exists (
         select 1 from ${quote(link.parent)} p
         where p.${quote(link.parentColumn)} = c.${quote(link.column)})
       limit 1`,
    );
    if (rows.length > 0) {
      broken.push(
        `${link.child}.${link.column} has rows with no ${link.parent}.${link.parentColumn}`,
      );
    }
  }
  return broken;
}

function formatSummary(summary: Summary): string {
  return `${summary.rows} rows, checksum ${summary.checksum}`;
}

/**
 * Check the source, load it into a freshly migrated target, then compare every
 * table. Triggers are disabled for the load connection only, so copied rows do
 * not double counts or mint new cleanup/notification work.
 */
export async function copyD1ToPg(options: CopyOptions): Promise<CopyResult> {
  const started = performance.now();
  const log = options.log ?? console.log;
  let target: PgTarget;
  try {
    target = resolvePgTarget({ DATABASE_URL: options.databaseUrl });
  } catch (error) {
    if (error instanceof PgTargetError) throw new CopyError(error.message);
    throw error;
  }
  if (!target.direct) {
    throw new CopyError(
      "The copy needs a direct connection; a pooled address cannot hold the load's session setting.",
    );
  }
  const record = assertToolTarget(options.environment, target);
  await confirmTargetWrite(
    target,
    options.confirm,
    targetConfirmation(options.environment, target, record),
  );

  let source: DatabaseSync;
  try {
    source = new DatabaseSync(options.sourcePath, { readOnly: true });
  } catch (error) {
    throw new CopyError(`Cannot open the SQLite source read-only: ${messageOf(error)}`);
  }

  const client = new pg.Client({
    connectionString: target.url,
    application_name: "mytuums-copy",
  });
  const timings: Record<string, number> = {};
  let connected = false;
  let triggersDisabled = false;
  try {
    assertCompleteSource(source);

    await client.connect();
    connected = true;

    const checkStart = performance.now();
    log(`Copying into ${targetLabel(target)} (direct connection).`);
    await assertMigratedTarget(client);
    await assertTargetEmpty(client, options.resume === true, log);

    // A SIGKILL during a load leaves ALTER TABLE ... DISABLE TRIGGER USER
    // behind. Resuming re-enables them; a fresh run refuses instead of
    // silently copying with triggers off.
    const targetWarnings: string[] = [];
    const disabledTriggers = (await userTriggerStates(client)).filter(
      (trigger) => trigger.enabled === "D",
    );
    if (disabledTriggers.length > 0) {
      if (options.resume !== true) {
        throw new CopyError("A previous run left user triggers disabled; nothing was written.", [
          `tables: ${[...new Set(disabledTriggers.map((trigger) => trigger.table))].join(", ")}`,
          "pass --resume to re-enable them and continue the copy",
        ]);
      }
      await setUserTriggers(client, false);
      targetWarnings.push(
        `target: the previous interrupted run left ${disabledTriggers.length} user triggers disabled; --resume re-enabled them`,
      );
    }

    const now = Date.now();
    const report = readReport(source, now, log, targetWarnings);
    if (report.problems.length > 0) {
      throw new CopyError("D1 checks failed; nothing was written.", report.problems);
    }
    log("D1 checks passed.");
    // A seam that can fail is awaited so its failure reaches the same cleanup.
    await options.beforeLoad?.();
    timings.check = Math.round(performance.now() - checkStart);

    const groups = targetGroups();
    const actual = new Map<string, Summary>();
    let resumeFrom = 0;
    timings.resume = 0;
    if (options.resume === true) {
      const resumeStart = performance.now();
      for (const group of groups) actual.set(group.target, await summariseTarget(client, group));
      const firstMismatch = groups.findIndex(
        (group) => !summariesEqual(actual.get(group.target)!, report.expected.get(group.target)!),
      );
      resumeFrom = firstMismatch === -1 ? groups.length : firstMismatch;
      log(
        resumeFrom === groups.length
          ? "Resume: every table already matches; nothing to load."
          : `Resume: continuing from ${groups[resumeFrom].target}.`,
      );
      timings.resume = Math.round(performance.now() - resumeStart);
    } else {
      for (const group of groups) actual.set(group.target, emptySummary());
    }

    const loadStart = performance.now();
    if (resumeFrom < groups.length) {
      // Mark before the disable loop: a failure midway leaves earlier tables
      // disabled, and the outer finally must re-enable them.
      triggersDisabled = true;
      await setUserTriggers(client, true);
      try {
        for (let index = groups.length - 1; index >= resumeFrom; index -= 1) {
          await deleteGroup(client, groups[index].target);
        }
        for (let index = resumeFrom; index < groups.length; index += 1) {
          const group = groups[index];
          await loadGroup(source, client, group, now, log);
          actual.set(group.target, await summariseTarget(client, group));
        }
      } finally {
        await setUserTriggers(client, false);
        triggersDisabled = false;
      }
    }
    timings.load = Math.round(performance.now() - loadStart);

    const finaliseStart = performance.now();
    await resetSequences(client);
    const rebuilt = await rebuildDerivedColumns(client);
    log(`Recomputed game.favorite_count on ${rebuilt} rows.`);
    actual.set(
      "game",
      await summariseTarget(
        client,
        groups.find((group) => group.target === "game")!,
      ),
    );
    timings.finalise = Math.round(performance.now() - finaliseStart);

    const compareStart = performance.now();
    const brokenLinks = await assertForeignKeys(client);
    const triggerProblems = await assertTriggerState(client);
    const mismatches = groups
      .filter(
        (group) => !summariesEqual(actual.get(group.target)!, report.expected.get(group.target)!),
      )
      .map(
        (group) =>
          `${group.target}: source ${formatSummary(report.expected.get(group.target)!)}, target ${formatSummary(actual.get(group.target)!)}`,
      );
    timings.compare = Math.round(performance.now() - compareStart);

    if (brokenLinks.length > 0 || mismatches.length > 0 || triggerProblems.length > 0) {
      throw new CopyError("Comparison failed.", [
        ...mismatches,
        ...brokenLinks,
        ...triggerProblems,
      ]);
    }

    const targetSummary: Record<string, Summary> = {};
    let copiedRows = 0;
    for (const group of groups) {
      targetSummary[group.target] = actual.get(group.target)!;
      copiedRows += actual.get(group.target)!.rows;
    }
    timings.total = Math.round(performance.now() - started);
    log(
      `Copy complete: ${groups.length} tables, ${copiedRows} rows; every count, checksum and foreign key matches.`,
    );
    log(
      `Timings (ms): check ${timings.check}, load ${timings.load}, finalise ${timings.finalise}, compare ${timings.compare}, total ${timings.total}.`,
    );
    return { sourceRows: report.sourceCounts, target: targetSummary, timings };
  } finally {
    if (connected) {
      if (triggersDisabled) await setUserTriggers(client, false).catch(() => {});
      await client.end().catch(() => {});
    }
    source.close();
  }
}
