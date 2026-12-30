import { NonRetryableError } from "cloudflare:workflows";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { withRequestDatabase } from "@my-tuums/db/request-database";
import type { PgDatabase } from "@my-tuums/db";
import { readDatabaseUrl } from "@my-tuums/db/database-url";
import {
  checkEnvironmentIdentity,
  createEnvironmentCheck,
  EnvironmentIdentityError,
  environmentFromOrigin,
  readBucketEnvironment,
  readDatabaseEnvironment,
  type EnvironmentIdentityResult,
} from "@my-tuums/db/environment-identity";
import {
  advanceStreamVideo,
  cleanStreamUploads,
  createJobDispatcher,
  createStreamService,
  expireStreamProcessing,
  expireStreamUploads,
  failStreamVideo,
  hasInstance,
  jobIntentInsert,
  pruneExpiredNotifications,
  pruneModerationRecords,
  pruneExpiredPostMatchCards,
  eraseDeletedContent,
  isContentErasureOn,
  deleteAbandonedGroups,
  deleteExpiredSessions,
  deleteStaleLinkCards,
  cleanupNativeAuthorizationCodes,
  purgeDeletedAccounts,
  deliverGamingIntents,
  reconcileGamingLinks,
  queueDeletionReminders,
  monitorDispatchedJobs,
  createR2Storage,
  cleanupMediaIntents,
  cleanupGameCatalogLease,
  readMediaReferences,
  MediaReconcileRefusedError,
  reconcileMedia,
  syncGamesCatalog,
  translateGameSummaries,
  createIgdbTransport,
  CatalogAlreadyCurrent,
  cleanupModerationEmails,
  deliverModerationEmails,
  createEmailSender,
  createAppealTokenSigner,
  createPushSender,
  deliverPushNotifications,
} from "@my-tuums/api/cloudflare-jobs";
import { isWritesBlocked } from "@my-tuums/api/maintenance";
import {
  createDatabaseQueryTracer,
  emitStructuredEvent,
  formatSafeStepFailure,
  reportBackendFailure,
  reportGamingIntentsDelivered,
  reportGamingLinksReconciled,
} from "@my-tuums/observability";
import { translateGameSummary } from "./translate-summary.js";

/**
 * Every scheduled job runs here: moderation email cleanup and delivery, notification
 * retention, push delivery, media/Stream cleanup, the daily inventory,
 * games sync and translation. Link-card images have no separate cron: one that
 * was replaced, or whose card the daily pruning deleted, is a `link:` media
 * intent, cleaned by `clean-media` and the daily inventory.
 *
 * A `pg.Client` lives for one step and is closed before the step returns, so
 * a Workflow replay never reuses a stale session.
 */
type PgJobsEnv = Omit<Env, "GAME_TRANSLATION_ENABLED" | "CONTENT_ERASURE"> & {
  CONTENT_ERASURE: string;
  GAME_TRANSLATION_ENABLED: string;
  WEB_PUSH_PRIVATE_JWK?: string;
  DATABASE_URL: string;
  /** Bound in preview and production; the default build configuration has none. */
  GAMING_API?: Parameters<typeof deliverGamingIntents>[1];
};

type JobParams = { entityId: string };

/**
 * Longer than a visitor's ten seconds. The slowest measured job query is the
 * catalog sync's 100-row upsert batch at 12 ms for the real 5,000-game catalog,
 * so 30 s leaves large headroom.
 */
const JOB_QUERY_TIMEOUT_MILLIS = 30_000;
let identityCheck: (() => Promise<EnvironmentIdentityResult>) | undefined;

/** The jobs Worker may not touch another environment's database or bucket. */
async function requireEnvironment(env: PgJobsEnv): Promise<void> {
  const connectionString = readDatabaseUrl(env);
  identityCheck ??= createEnvironmentCheck(() =>
    checkEnvironmentIdentity({
      environment: environmentFromOrigin(env.WEB_ORIGIN),
      database: () => readDatabaseEnvironment(connectionString),
      bucket: () => readBucketEnvironment(env.MEDIA),
    }),
  );
  const result = await identityCheck();
  if (!result.ok) {
    reportBackendFailure({
      event: "environment_identity_refused",
      service: "jobs",
      source: result.source,
      reason: result.reason,
    });
    throw new EnvironmentIdentityError(result.source, result.reason);
  }
}

function streamService(env: PgJobsEnv) {
  return createStreamService({
    binding: env.STREAM,
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.STREAM_API_TOKEN,
    namespace: env.STREAM_NAMESPACE,
  });
}

const traceQuery = createDatabaseQueryTracer({
  service: "jobs",
  emit(event) {
    // SQLSTATE 22 and 23 are refused values and constraints: ordinary answers, not outages.
    const code = event.dbCode ?? "";
    if (/^2[23]/.test(code)) return;
    // `withTransactionRetry` replays these two; a last refusal still fails its caller.
    const retried = code === "40001" || code === "40P01";
    emitStructuredEvent(retried ? { ...event, level: "warn" } : event);
  },
});

function withDb<T>(env: PgJobsEnv, work: (db: PgDatabase) => Promise<T>): Promise<T> {
  return withRequestDatabase(readDatabaseUrl(env), (request) => work(request.db), {
    applicationName: "mytuums-jobs",
    queryTimeoutMillis: JOB_QUERY_TIMEOUT_MILLIS,
    onQueryTrace: traceQuery,
  });
}

type WorkflowName = "video" | "game-sync" | "maintenance";
type DailyJob = "game-sync" | "inventory" | "prune" | "gaming-links";

/**
 * What Workflows and Cron may persist or show of a failure: a fixed label with
 * the error's class and code. The raw error is left out on purpose, not even as
 * its cause: it can hold SQL and personal data.
 */
function safeFailure(label: string, cause: unknown): Error {
  // A refusal repeats on retry, so it ends the run failed at once (never forced here).
  return cause instanceof MediaReconcileRefusedError
    ? new NonRetryableError(
        formatSafeStepFailure("Media cleanup refused: too many objects look unreferenced", cause),
      )
    : new Error(formatSafeStepFailure(label, cause));
}

type SafeStep = <T>(step: string, label: string, work: () => Promise<T>) => Promise<T>;

/**
 * Logs how a run and its steps end. A run's duration counts from the instance's
 * creation, so a replay keeps it.
 *
 * `safeStep` runs a step's work and lets out only a `safeFailure`. It logs
 * every failed attempt, retries included.
 */
async function observedRun<T>(
  { timestamp }: WorkflowEvent<JobParams>,
  workflow: WorkflowName,
  job: DailyJob | undefined,
  run: (safeStep: SafeStep) => Promise<T>,
): Promise<T> {
  // The engine gives a step's error back without its class, so the raw one waits here.
  let stepError: unknown;
  const safeStep: SafeStep = async (step, label, work) => {
    try {
      const result = await work();
      stepError = undefined;
      return result;
    } catch (error) {
      stepError = error;
      reportBackendFailure(
        { event: "workflow_step_failed", service: "jobs", workflow, step },
        error,
      );
      throw safeFailure(label, error);
    }
  };
  const durationMs = () => Date.now() - Number(timestamp);
  try {
    const result = await run(safeStep);
    const done = { level: "info", service: "jobs", durationMs: durationMs() } as const;
    emitStructuredEvent({ ...done, event: "workflow_completed", workflow });
    if (job) emitStructuredEvent({ ...done, event: "daily_job_completed", job });
    return result;
  } catch (error) {
    if (job)
      reportBackendFailure(
        { event: "daily_job_failed", service: "jobs", job, durationMs: durationMs() },
        stepError ?? error,
      );
    throw error;
  }
}

export class VideoWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
    return observedRun(event, "video", undefined, (safeStep) =>
      this.#process(event, step, safeStep),
    );
  }

  async #process(event: WorkflowEvent<JobParams>, step: WorkflowStep, safeStep: SafeStep) {
    await requireEnvironment(this.env);
    const id = event.payload.entityId;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new Error("Invalid video identifier.");
    try {
      for (let poll = 0; poll < 90; poll += 1) {
        // A poll whose retries are all spent costs this poll, not the video: the
        // 90-poll budget and the database deadline still bound the processing.
        const result = await step
          .do(
            `process-${poll}`,
            {
              retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
              timeout: "2 minutes",
            },
            () =>
              safeStep(
                `process-${poll}`,
                "Video processing step is temporarily unavailable",
                () => {
                  const stream = streamService(this.env);
                  return withDb(this.env, (db) =>
                    advanceStreamVideo(
                      db,
                      {
                        status: (videoId, uid) => stream.status(videoId, uid),
                        uploadCaptions: (videoId, uid, language, text) =>
                          stream.uploadCaptions(
                            videoId,
                            uid,
                            language,
                            new ReadableStream<Uint8Array>({
                              start(controller) {
                                controller.enqueue(new TextEncoder().encode(text));
                                controller.close();
                              },
                            }),
                          ),
                      },
                      id,
                    ),
                  );
                },
              ),
          )
          .catch(() => {
            reportBackendFailure({ event: "video_poll_failed", service: "jobs", poll });
            return "waiting" as const;
          });
        if (result === "done") return { videoId: id };
        await step.sleep(`wait-${poll}`, "20 seconds");
      }
    } catch {
      // Retry exhaustion also needs the atomic failure/notice/cleanup transition.
    }
    await step.do("fail-unfinished-video", () =>
      safeStep(
        "fail-unfinished-video",
        "Video failure recovery is temporarily unavailable",
        async () => {
          await withDb(this.env, (db) => failStreamVideo(db, id));
        },
      ),
    );
    return { videoId: id };
  }
}

export class GameSyncWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
    return observedRun(event, "game-sync", "game-sync", (safeStep) =>
      this.#sync(event, step, safeStep),
    );
  }

  async #sync(event: WorkflowEvent<JobParams>, step: WorkflowStep, safeStep: SafeStep) {
    await requireEnvironment(this.env);
    const match = /^games-(\d{13})$/.exec(event.payload.entityId);
    if (!match) throw new Error("Invalid game sync identifier.");
    const scheduledAt = new Date(Number(match[1]));
    const catalog = await step.do(
      "sync-catalog",
      {
        timeout: "30 minutes",
        // An attempt killed before it releases the catalog lease holds it for up to
        // 30 minutes, so the waits (2, 4, 8, 16, 32 minutes) must outlast it.
        retries: { limit: 5, delay: "2 minutes", backoff: "exponential" },
      },
      () =>
        safeStep("sync-catalog", "Game catalog sync is temporarily unavailable", async () => {
          try {
            const result = await withDb(this.env, (db) =>
              syncGamesCatalog({
                db,
                storage: createR2Storage(this.env.MEDIA),
                transport: createIgdbTransport(),
                clientId: this.env.IGDB_CLIENT_ID,
                clientSecret: this.env.IGDB_CLIENT_SECRET,
                now: () => scheduledAt,
                skipIfCurrent: true,
              }),
            );
            return { status: "published", ...result };
          } catch (error) {
            if (error instanceof CatalogAlreadyCurrent) return { status: "current" };
            throw error;
          }
        }),
    );
    if (this.env.GAME_TRANSLATION_ENABLED !== "true") return catalog;
    let afterGameId = 0;
    let translated = 0;
    let failed = 0;
    let hasMore = false;
    for (let batch = 0; batch < 250; batch += 1) {
      const result = await step.do(
        `translate-summaries-${batch}`,
        {
          timeout: "15 minutes",
          retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
        },
        () =>
          safeStep(
            `translate-summaries-${batch}`,
            "Game description translation is temporarily unavailable",
            () =>
              withDb(this.env, (db) =>
                translateGameSummaries({
                  db,
                  afterGameId,
                  translate: async (text) => {
                    const signal = AbortSignal.timeout(30_000);
                    return translateGameSummary(text, async (chunk) => {
                      const response = await this.env.AI.run(
                        "@cf/meta/m2m100-1.2b",
                        { text: chunk, source_lang: "en", target_lang: "fr" },
                        { signal },
                      );
                      return "translated_text" in response ? (response.translated_text ?? "") : "";
                    });
                  },
                }),
              ),
          ),
      );
      translated += result.translated;
      failed += result.failed;
      afterGameId = result.afterGameId;
      hasMore = result.hasMore;
      if (!hasMore) break;
    }
    return { ...catalog, translations: { translated, failed, hasMore } };
  }
}

export class MaintenanceWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
    const { entityId } = event.payload;
    const job = (["inventory", "prune", "gaming-links"] as const).find((name) =>
      entityId.startsWith(`${name}-`),
    );
    return observedRun(event, "maintenance", job, (safeStep) =>
      this.#maintain(entityId, step, safeStep),
    );
  }

  async #maintain(entityId: string, step: WorkflowStep, safeStep: SafeStep) {
    await requireEnvironment(this.env);
    const prune = /^prune-(\d{13})-(\d{1,9})$/.exec(entityId);
    const inventory = /^inventory-\d{13}$/.test(entityId);
    const gamingLinks = /^gaming-links-\d{13}$/.test(entityId);
    if (!/^recover-\d{13}$/.test(entityId) && !prune && !inventory && !gamingLinks)
      throw new Error("Invalid maintenance identifier.");
    if (inventory) {
      await step.do("reconcile-media", { timeout: "15 minutes" }, () =>
        safeStep("reconcile-media", "Media inventory recovery is temporarily unavailable", () =>
          withDb(this.env, (db) =>
            reconcileMedia({
              storage: createR2Storage(this.env.MEDIA),
              readReferences: () => readMediaReferences(db),
            }),
          ),
        ),
      );
    } else if (gamingLinks) {
      const counts = await reconcileGamingLinks({
        binding: this.env.GAMING_API,
        withDb: (work) => withDb(this.env, work),
        step: (name, work) =>
          step.do(
            name,
            {
              timeout: "5 minutes",
              retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
            },
            () => safeStep(name, "Gaming link check is temporarily unavailable", work),
          ),
      });
      reportGamingLinksReconciled(counts);
    } else if (prune) {
      const erase = isContentErasureOn(this.env.CONTENT_ERASURE);
      for (let batch = 0; batch < 100; batch += 1) {
        const more = await step.do(`prune-${batch}`, () =>
          safeStep(`prune-${batch}`, "Pruning is temporarily unavailable", () =>
            withDb(this.env, async (db) => {
              // Moderation records past their twelve months go before the erasures,
              // which then find the evidence they held free (docs/product.md). Any
              // one with more left keeps the loop, and then the continuation intent, going.
              const results: { hasMore: boolean }[] = [
                await pruneExpiredNotifications(db),
                await pruneModerationRecords(db),
                await pruneExpiredPostMatchCards(db),
              ];
              if (erase)
                results.push(
                  await eraseDeletedContent(db),
                  await deleteAbandonedGroups(db),
                  await deleteExpiredSessions(db),
                );
              let hasMore = results.some((result) => result.hasMore);
              // A cache, so it goes once nothing is left to erase: a failure here ends
              // the run, and must never keep what people deleted in the database.
              if (!hasMore) ({ hasMore } = await deleteStaleLinkCards(db));
              if (batch === 99 && hasMore) {
                const next = `prune-${prune[1]}-${Number(prune[2]) + 1}`;
                await jobIntentInsert(db, { id: next, kind: "maintenance", entityId: next });
              }
              return hasMore;
            }),
          ),
        );
        if (!more) break;
      }
    } else {
      // Filled only between steps, never inside one: a replayed instance gets each
      // finished step's saved result back without running its callback again.
      const failedDuties: string[] = [];
      const duty = async <T extends Rpc.Serializable<T>>(
        name: string,
        label: string,
        work: () => Promise<T>,
        config: WorkflowStepConfig = {},
      ): Promise<T | undefined> => {
        try {
          return await step.do(name, config, () => safeStep(name, label, work));
        } catch {
          failedDuties.push(name);
          reportBackendFailure({ event: "maintenance_duty_failed", service: "jobs", duty: name });
          return undefined;
        }
      };
      // Account deletion (docs/product.md): reminders queue before delivery so
      // they go out in this run, and the purge precedes the media and Stream
      // cleanup that clears the debt its deletions record. Batches are bounded;
      // anything left waits for the next minute.
      await duty(
        "queue-deletion-reminders",
        "Account deletion reminders are temporarily unavailable",
        () =>
          withDb(this.env, async (db) => ({
            queued: await queueDeletionReminders(db),
          })),
      );
      const purge = await duty(
        "purge-deleted-accounts",
        "Account purge is temporarily unavailable",
        async () => {
          const result = await withDb(this.env, (db) => purgeDeletedAccounts(db));
          if (result.failed > 0) {
            // Counts only: which accounts failed is read from the database.
            reportBackendFailure({
              event: "account_purge_failed",
              service: "jobs",
              failed: result.failed,
            });
          }
          return result;
        },
        { timeout: "2 minutes" },
      );
      if (purge && purge.failed > 0) failedDuties.push("purge-deleted-accounts");
      // After the purge, so the unlinks of the accounts it deleted go out in this run.
      await duty(
        "deliver-gaming-intents",
        "Gaming account sync is temporarily unavailable",
        async () => {
          const counts = await withDb(this.env, (db) =>
            deliverGamingIntents(db, this.env.GAMING_API),
          );
          reportGamingIntentsDelivered(counts);
          return { ...counts };
        },
        { timeout: "2 minutes" },
      );
      await duty(
        "clean-moderation-email",
        "Moderation email cleanup is temporarily unavailable",
        () => withDb(this.env, (db) => cleanupModerationEmails(db)),
      );
      await duty(
        "deliver-moderation-email",
        "Moderation email recovery is temporarily unavailable",
        () =>
          withDb(this.env, (db) =>
            deliverModerationEmails({
              db,
              emailSender: { send: createEmailSender(this.env.EMAIL, this.env.EMAIL_FROM) },
              webOrigin: this.env.WEB_ORIGIN,
              appealToken: createAppealTokenSigner(this.env.APPEAL_TOKEN_SECRET),
              requestId: entityId,
            }),
          ),
        { timeout: "2 minutes" },
      );
      // Post-upload and link-card images are media intents on this side, so one
      // duty covers both; the daily inventory reaps anything they miss.
      await duty("clean-media", "Media cleanup is temporarily unavailable", () =>
        withDb(this.env, (db) => cleanupMediaIntents(db, createR2Storage(this.env.MEDIA))),
      );
      await duty(
        "clean-native-codes",
        "Native sign-in code cleanup is temporarily unavailable",
        async () => {
          await withDb(this.env, (db) => cleanupNativeAuthorizationCodes(db));
        },
      );
      await duty(
        "clean-catalog-versions",
        "Catalog cleanup is temporarily unavailable",
        async () => {
          await withDb(this.env, (db) => cleanupGameCatalogLease(db));
        },
      );
      await duty("expire-processing", "Video deadline recovery is temporarily unavailable", () =>
        withDb(this.env, (db) => expireStreamProcessing(db)),
      );
      await duty("expire-uploads", "Video upload expiry is temporarily unavailable", () =>
        withDb(this.env, (db) => expireStreamUploads(db)),
      );
      await duty(
        "clean-stream",
        "Video storage cleanup is temporarily unavailable",
        () => withDb(this.env, (db) => cleanStreamUploads(db, streamService(this.env))),
        {
          timeout: "5 minutes",
          retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
        },
      );
      const pushPrivateKey = this.env.WEB_PUSH_PRIVATE_JWK;
      if (pushPrivateKey) {
        await duty(
          "deliver-browser-push",
          "Browser push delivery is temporarily unavailable",
          async () => {
            const sender = await createPushSender(pushPrivateKey, `mailto:${this.env.EMAIL_FROM}`);
            const counts = { sent: 0, gone: 0, retry: 0 };
            const result = await withDb(this.env, (db) =>
              deliverPushNotifications(db, {
                publicKey: sender.publicKey,
                async send(endpoint) {
                  // The delivery treats a send that throws as one to retry, too.
                  const outcome = await sender.send(endpoint).catch(() => "retry" as const);
                  counts[outcome] += 1;
                  return outcome;
                },
              }),
            );
            emitStructuredEvent({
              event: "push_delivery_summary",
              level: counts.retry > 0 ? "warn" : "info",
              service: "jobs",
              processed: result.processed,
              timedOut: result.timedOut,
              sent: counts.sent,
              gone: counts.gone,
              failed: counts.retry,
            });
            return result;
          },
          { timeout: "3 minutes" },
        );
      }
      if (failedDuties.length > 0)
        throw new Error(`Maintenance duties failed: ${failedDuties.join(", ")}.`);
    }
    return { jobId: entityId };
  }
}

/**
 * The daily jobs and the UTC hour each is due. Every full hour asks for all that are due so far, so
 * a tick lost to an outage or a freeze delays a job, erasures included, by an hour and not a day.
 */
const DAILY_JOBS = [
  { hour: 0, kind: "game-sync", id: (due: number) => `games-${due}` },
  { hour: 3, kind: "maintenance", id: (due: number) => `inventory-${due}` },
  { hour: 4, kind: "maintenance", id: (due: number) => `prune-${due}-0` },
  { hour: 5, kind: "maintenance", id: (due: number) => `gaming-links-${due}` },
] as const;

export default {
  async scheduled(controller, env) {
    // Maintenance mode pauses the minute job; Workflows already running are
    // left alone, since the operator waits for them during the copy.
    const heartbeat = { event: "jobs_cron_heartbeat", level: "info", service: "jobs" } as const;
    if (isWritesBlocked(env.MAINTENANCE_MODE)) {
      emitStructuredEvent({ ...heartbeat, mode: "maintenance_skipped" });
      return;
    }
    const started = Date.now();
    try {
      await requireEnvironment(env);
      await withDb(env, async (db) => {
        const scheduledAt = new Date(controller.scheduledTime);
        const recoveryId = `recover-${controller.scheduledTime}`;
        await jobIntentInsert(db, { id: recoveryId, kind: "maintenance", entityId: recoveryId });
        const workflows = {
          video: env.VIDEO_WORKFLOW,
          maintenance: env.MAINTENANCE_WORKFLOW,
          "game-sync": env.GAME_SYNC_WORKFLOW,
        };
        if (scheduledAt.getUTCMinutes() === 0) {
          for (const { hour, kind, id } of DAILY_JOBS) {
            if (scheduledAt.getUTCHours() < hour) continue;
            const jobId = id(new Date(scheduledAt).setUTCHours(hour, 0, 0, 0));
            // A finished job's intent is deleted, so only its Workflow shows that it ran. When
            // that is unreadable, ask: dispatch never starts a second instance of one id.
            if (await hasInstance(workflows[kind], jobId).catch(() => false)) continue;
            await jobIntentInsert(db, { id: jobId, kind, entityId: jobId });
          }
        }
        const monitoring = await monitorDispatchedJobs(db, workflows);
        const dispatch = await createJobDispatcher(db, workflows).recover();
        emitStructuredEvent({
          ...heartbeat,
          mode: "ok",
          durationMs: Date.now() - started,
          monitored: monitoring.scanned,
          completed: monitoring.completed,
          restarted: monitoring.restarted,
          due: dispatch.scanned,
          dispatched: dispatch.dispatched,
        });
      });
    } catch (error) {
      reportBackendFailure(
        { event: "jobs_cron_failed", service: "jobs", durationMs: Date.now() - started },
        error,
      );
      throw safeFailure("Scheduled job recovery is temporarily unavailable", error);
    }
  },
} satisfies ExportedHandler<PgJobsEnv>;
