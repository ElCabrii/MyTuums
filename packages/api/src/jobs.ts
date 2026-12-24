import type { Workflow, WorkflowInstance } from "@cloudflare/workers-types";
import { and, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { jobIntent } from "@my-tuums/db/schema";
import { textIn } from "./sql.js";

type JobKind = typeof jobIntent.$inferSelect.kind;
type JobParams = { entityId: string };

/** Only the native Workflow capabilities the dispatcher uses. */
export interface JobWorkflow {
  create(...args: Parameters<Workflow<JobParams>["create"]>): Promise<Pick<WorkflowInstance, "id">>;
  get(id: string): Promise<Pick<WorkflowInstance, "status">>;
}

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;
const due = sql`${jobIntent.nextAttemptAt} <= ${timestamp}`;

/**
 * Include this insert in the same transaction as the work's source
 * transition. The conditional INSERT ... SELECT and the primary key keep a
 * retry from minting a second obligation.
 */
export async function jobIntentInsert(
  db: Pick<PgDatabase, "execute">,
  args: { id: string; kind: JobKind; entityId: string },
  when: SQL = sql`true`,
) {
  await db.execute(sql`
    insert into job_intent (id, kind, entity_id, attempts, next_attempt_at, dispatched_at, created_at)
    select ${args.id}, ${args.kind}, ${args.entityId}, 0, ${timestamp}, null, ${timestamp}
    where ${when}
    on conflict (id) do nothing`);
}

/** A handle alone is not proof that an instance exists: read its status. An unknown id may throw. */
export async function hasInstance(workflow: Pick<JobWorkflow, "get">, id: string) {
  const instance = await workflow.get(id);
  return (await instance.status()).status !== "unknown";
}

/** Each Worker recovers only the kinds for which it owns a Workflow binding. */
export function createJobDispatcher(
  db: Pick<PgDatabase, "select" | "update">,
  workflows: Partial<Record<JobKind, JobWorkflow>>,
) {
  async function dispatch(id: string): Promise<boolean> {
    const [job] = await db
      .select()
      .from(jobIntent)
      .where(and(eq(jobIntent.id, id), isNull(jobIntent.dispatchedAt)));
    if (!job) return true;
    const workflow = workflows[job.kind];
    if (!workflow) return false;
    try {
      try {
        await workflow.create({ id: job.id, params: { entityId: job.entityId } });
      } catch {
        // A duplicate ID or lost creation acknowledgement can already have a
        // durable instance.
        if (!(await hasInstance(workflow, job.id)))
          throw new Error("Workflow creation is unconfirmed.");
      }
      await db
        .update(jobIntent)
        .set({ dispatchedAt: timestamp })
        .where(and(eq(jobIntent.id, job.id), isNull(jobIntent.dispatchedAt)));
      return true;
    } catch {
      await db
        .update(jobIntent)
        .set({
          attempts: sql`${jobIntent.attempts} + 1`,
          nextAttemptAt: sql`${timestamp}
            + least(3600000, 30000 * power(2, least(${jobIntent.attempts}, 7)))
            * interval '1 millisecond'`,
        })
        .where(and(eq(jobIntent.id, job.id), isNull(jobIntent.dispatchedAt)));
      console.error({ event: "job_dispatch_deferred", jobId: job.id, kind: job.kind });
      return false;
    }
  }
  return {
    dispatch,
    async recover() {
      const jobs = await db
        .select({ id: jobIntent.id })
        .from(jobIntent)
        .where(
          and(isNull(jobIntent.dispatchedAt), textIn(jobIntent.kind, Object.keys(workflows)), due),
        )
        .orderBy(jobIntent.nextAttemptAt, jobIntent.id)
        .limit(50);
      let dispatched = 0;
      for (const job of jobs) if (await dispatch(job.id)) dispatched += 1;
      return { scanned: jobs.length, dispatched };
    },
  };
}

export type JobDispatcher = Pick<ReturnType<typeof createJobDispatcher>, "dispatch">;

export interface MonitoredWorkflow {
  get(id: string): Promise<Pick<WorkflowInstance, "status" | "restart">>;
}

const MAX_RECOVERY_RESTARTS = 3;

/**
 * Instance creation is not completion. Retry an errored instance under its
 * original ID, leaving application idempotency/deadline guards in charge.
 * Only confirmed completion retires the intent, except errored minute-recovery
 * intents, which are retired after three restarts. Unconfirmed status returns
 * to dispatch under the same ID, covering expired provider instance retention.
 */
export async function monitorDispatchedJobs(
  db: Pick<PgDatabase, "select" | "update" | "delete">,
  workflows: Partial<Record<JobKind, MonitoredWorkflow>>,
) {
  const jobs = await db
    .select()
    .from(jobIntent)
    .where(
      and(isNotNull(jobIntent.dispatchedAt), textIn(jobIntent.kind, Object.keys(workflows)), due),
    )
    .orderBy(jobIntent.nextAttemptAt, jobIntent.id)
    .limit(50);
  let completed = 0;
  let restarted = 0;
  for (const job of jobs) {
    const workflow = workflows[job.kind];
    if (!workflow) continue;
    try {
      const instance = await workflow.get(job.id);
      const status = await instance.status();
      if (status.status === "complete") {
        const removed = await db
          .delete(jobIntent)
          .where(and(eq(jobIntent.id, job.id), isNotNull(jobIntent.dispatchedAt)))
          .returning({ id: jobIntent.id });
        completed += removed.length;
      } else if (status.status === "errored") {
        // Cron files a fresh minute-recovery intent every minute, so a stale one
        // that keeps failing is retired instead of restarting without a ceiling.
        if (
          job.kind === "maintenance" &&
          job.id.startsWith("recover-") &&
          job.attempts >= MAX_RECOVERY_RESTARTS
        ) {
          await db
            .delete(jobIntent)
            .where(and(eq(jobIntent.id, job.id), isNotNull(jobIntent.dispatchedAt)));
          console.error({ event: "job_retired", jobId: job.id, kind: job.kind });
          continue;
        }
        await instance.restart();
        restarted += 1;
        await db
          .update(jobIntent)
          .set({
            attempts: sql`${jobIntent.attempts} + 1`,
            nextAttemptAt: sql`${timestamp}
              + least(3600000, 60000 * power(2, least(${jobIntent.attempts}, 6)))
              * interval '1 millisecond'`,
          })
          .where(eq(jobIntent.id, job.id));
        console.error({ event: "job_restarted", jobId: job.id, kind: job.kind });
      } else {
        if (status.status === "unknown") throw new Error("Workflow status is unconfirmed.");
        // Paused and terminated instances reflect explicit operator actions.
        await db
          .update(jobIntent)
          .set({ nextAttemptAt: sql`${timestamp} + interval '1 minute'` })
          .where(eq(jobIntent.id, job.id));
      }
    } catch {
      await db
        .update(jobIntent)
        .set({ dispatchedAt: null, nextAttemptAt: sql`${timestamp} + interval '1 minute'` })
        .where(eq(jobIntent.id, job.id));
      console.error({ event: "job_monitor_deferred", jobId: job.id, kind: job.kind });
    }
  }
  return { scanned: jobs.length, completed, restarted };
}
