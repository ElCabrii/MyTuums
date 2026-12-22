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
  jobIntentInsert,
  pruneExpiredNotifications,
  pruneModerationRecords,
  eraseDeletedContent,
  isContentErasureOn,
  deleteAbandonedGroups,
  deleteExpiredSessions,
  cleanupNativeAuthorizationCodes,
  purgeDeletedAccounts,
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
import { translateGameSummary } from "./translate-summary.js";

/**
 * Every scheduled job runs here: moderation email cleanup and delivery, notification
 * retention, push delivery, media/Stream cleanup, the daily inventory,
 * games sync and translation. Link-card images have no separate cron; their
 * replaced objects are `link:` media intents and are cleaned by `clean-media`
 * and the daily inventory.
 *
 * A `pg.Client` lives for one step and is closed before the step returns, so
 * a Workflow replay never reuses a stale session.
 */
type PgJobsEnv = Omit<Env, "GAME_TRANSLATION_ENABLED" | "CONTENT_ERASURE"> & {
  CONTENT_ERASURE: string;
  GAME_TRANSLATION_ENABLED: string;
  WEB_PUSH_PRIVATE_JWK?: string;
  DATABASE_URL: string;
};

type JobParams = { entityId: string };

/**
 * Longer than a visitor's ten seconds. The slowest measured job query is the
 * catalog sync's 100-row upsert batch at 12 ms for the real 5,000-game catalog,
 * so 30 s leaves large headroom. The app role's server-side `statement_timeout`
 * is also 30 s, so a stuck query is cut off even if the client timer does not
 * fire.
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
    console.error({
      event: "environment_identity_refused",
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

function withDb<T>(env: PgJobsEnv, work: (db: PgDatabase) => Promise<T>): Promise<T> {
  return withRequestDatabase(readDatabaseUrl(env), (request) => work(request.db), {
    applicationName: "mytuums-jobs",
    queryTimeoutMillis: JOB_QUERY_TIMEOUT_MILLIS,
  });
}

export class VideoWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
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
            async () => {
              try {
                const stream = streamService(this.env);
                return await withDb(this.env, (db) =>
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
              } catch {
                throw new Error("Video processing step is temporarily unavailable.");
              }
            },
          )
          .catch(() => {
            console.error({ event: "video_poll_failed", poll });
            return "waiting" as const;
          });
        if (result === "done") return { videoId: id };
        await step.sleep(`wait-${poll}`, "20 seconds");
      }
    } catch {
      // Retry exhaustion also needs the atomic failure/notice/cleanup transition.
    }
    await step.do("fail-unfinished-video", async () => {
      try {
        await withDb(this.env, (db) => failStreamVideo(db, id));
      } catch {
        throw new Error("Video failure recovery is temporarily unavailable.");
      }
    });
    return { videoId: id };
  }
}

export class GameSyncWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
    await requireEnvironment(this.env);
    const match = /^games-(\d{13})$/.exec(event.payload.entityId);
    if (!match) throw new Error("Invalid game sync identifier.");
    const scheduledAt = new Date(Number(match[1]));
    const catalog = await step.do(
      "sync-catalog",
      {
        timeout: "30 minutes",
        retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
      },
      async () => {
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
        }
        throw new Error("Game catalog sync is temporarily unavailable.");
      },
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
        async () => {
          try {
            return await withDb(this.env, (db) =>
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
            );
          } catch {
            throw new Error("Game description translation is temporarily unavailable.");
          }
        },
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

// A refusal repeats on retry, so it ends the run failed at once (never forced here).
function inventoryFailure(refused: boolean): Error {
  return refused
    ? new NonRetryableError("Media cleanup refused: too many objects look unreferenced.")
    : new Error("Media inventory recovery is temporarily unavailable.");
}

type Duty = () => Promise<Rpc.Serializable<unknown>>;

export class MaintenanceWorkflow extends WorkflowEntrypoint<PgJobsEnv, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep) {
    await requireEnvironment(this.env);
    const entityId = event.payload.entityId;
    const prune = /^prune-(\d{13})-(\d{1,9})$/.exec(entityId);
    const inventory = /^inventory-\d{13}$/.test(entityId);
    if (!/^recover-\d{13}$/.test(entityId) && !prune && !inventory)
      throw new Error("Invalid maintenance identifier.");
    if (inventory) {
      await step.do("reconcile-media", { timeout: "15 minutes" }, async () => {
        try {
          return await withDb(this.env, (db) =>
            reconcileMedia({
              storage: createR2Storage(this.env.MEDIA),
              readReferences: () => readMediaReferences(db),
            }),
          );
        } catch (error) {
          throw inventoryFailure(error instanceof MediaReconcileRefusedError);
        }
      });
    } else if (prune) {
      const erase = isContentErasureOn(this.env.CONTENT_ERASURE);
      for (let batch = 0; batch < 100; batch += 1) {
        const more = await step.do(`prune-${batch}`, async () => {
          try {
            return await withDb(this.env, async (db) => {
              // Moderation records past their twelve months go before the erasures,
              // which then find the evidence they held free (docs/product.md). Any
              // one with more left keeps the loop, and then the continuation intent, going.
              const results: { hasMore: boolean }[] = [
                await pruneExpiredNotifications(db),
                await pruneModerationRecords(db),
              ];
              if (erase)
                results.push(
                  await eraseDeletedContent(db),
                  await deleteAbandonedGroups(db),
                  await deleteExpiredSessions(db),
                );
              const hasMore = results.some((result) => result.hasMore);
              if (batch === 99 && hasMore) {
                const next = `prune-${prune[1]}-${Number(prune[2]) + 1}`;
                await jobIntentInsert(db, { id: next, kind: "maintenance", entityId: next });
              }
              return hasMore;
            });
          } catch {
            throw new Error("Pruning is temporarily unavailable.");
          }
        });
        if (!more) break;
      }
    } else {
      const failedDuties: string[] = [];
      const duty = async (
        name: string,
        ...rest: [callback: Duty] | [config: WorkflowStepConfig, callback: Duty]
      ) => {
        try {
          if (rest.length === 1) await step.do(name, rest[0]);
          else await step.do(name, rest[0], rest[1]);
        } catch {
          failedDuties.push(name);
          console.error({ event: "maintenance_duty_failed", duty: name });
        }
      };
      // Account deletion (docs/product.md): reminders queue before delivery so
      // they go out in this run, and the purge precedes the media and Stream
      // cleanup that clears the debt its deletions record. Batches are bounded;
      // anything left waits for the next minute.
      await duty("queue-deletion-reminders", async () => {
        try {
          return await withDb(this.env, async (db) => ({
            queued: await queueDeletionReminders(db),
          }));
        } catch {
          throw new Error("Account deletion reminders are temporarily unavailable.");
        }
      });
      await duty("purge-deleted-accounts", { timeout: "2 minutes" }, async () => {
        try {
          const result = await withDb(this.env, (db) => purgeDeletedAccounts(db));
          if (result.failed > 0) {
            // Counts only: which accounts failed is read from the database.
            console.error({ event: "account_purge_failed", failed: result.failed });
            failedDuties.push("purge-deleted-accounts");
          }
          return result;
        } catch {
          throw new Error("Account purge is temporarily unavailable.");
        }
      });
      await duty("clean-moderation-email", async () => {
        try {
          return await withDb(this.env, (db) => cleanupModerationEmails(db));
        } catch {
          throw new Error("Moderation email cleanup is temporarily unavailable.");
        }
      });
      await duty("deliver-moderation-email", { timeout: "2 minutes" }, async () => {
        try {
          return await withDb(this.env, (db) =>
            deliverModerationEmails({
              db,
              emailSender: { send: createEmailSender(this.env.EMAIL, this.env.EMAIL_FROM) },
              webOrigin: this.env.WEB_ORIGIN,
              appealToken: createAppealTokenSigner(this.env.APPEAL_TOKEN_SECRET),
              requestId: entityId,
            }),
          );
        } catch {
          throw new Error("Moderation email recovery is temporarily unavailable.");
        }
      });
      // Post-upload and link-card images are media intents on this side, so one
      // duty covers both; the daily inventory reaps anything they miss.
      await duty("clean-media", async () => {
        try {
          return await withDb(this.env, (db) =>
            cleanupMediaIntents(db, createR2Storage(this.env.MEDIA)),
          );
        } catch {
          throw new Error("Media cleanup is temporarily unavailable.");
        }
      });
      await duty("clean-native-codes", async () => {
        try {
          await withDb(this.env, (db) => cleanupNativeAuthorizationCodes(db));
        } catch {
          throw new Error("Native sign-in code cleanup is temporarily unavailable.");
        }
      });
      await duty("clean-catalog-versions", async () => {
        try {
          await withDb(this.env, (db) => cleanupGameCatalogLease(db));
        } catch {
          throw new Error("Catalog cleanup is temporarily unavailable.");
        }
      });
      await duty("expire-processing", async () => {
        try {
          return await withDb(this.env, (db) => expireStreamProcessing(db));
        } catch {
          throw new Error("Video deadline recovery is temporarily unavailable.");
        }
      });
      await duty("expire-uploads", async () => {
        try {
          return await withDb(this.env, (db) => expireStreamUploads(db));
        } catch {
          throw new Error("Video upload expiry is temporarily unavailable.");
        }
      });
      await duty(
        "clean-stream",
        {
          timeout: "5 minutes",
          retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
        },
        async () => {
          try {
            return await withDb(this.env, (db) => cleanStreamUploads(db, streamService(this.env)));
          } catch {
            throw new Error("Video storage cleanup is temporarily unavailable.");
          }
        },
      );
      const pushPrivateKey = this.env.WEB_PUSH_PRIVATE_JWK;
      if (pushPrivateKey) {
        await duty("deliver-browser-push", { timeout: "3 minutes" }, async () => {
          try {
            const sender = await createPushSender(pushPrivateKey, `mailto:${this.env.EMAIL_FROM}`);
            return await withDb(this.env, (db) => deliverPushNotifications(db, sender));
          } catch {
            throw new Error("Browser push delivery is temporarily unavailable.");
          }
        });
      }
      if (failedDuties.length > 0)
        throw new Error(`Maintenance duties failed: ${failedDuties.join(", ")}.`);
    }
    return { jobId: entityId };
  }
}

export default {
  async scheduled(controller, env) {
    // Maintenance mode pauses the minute job; Workflows already running are
    // left alone, since the operator waits for them during the copy.
    if (isWritesBlocked(env.MAINTENANCE_MODE)) return;
    await requireEnvironment(env);
    try {
      await withDb(env, async (db) => {
        const scheduledAt = new Date(controller.scheduledTime);
        const recoveryId = `recover-${controller.scheduledTime}`;
        await jobIntentInsert(db, { id: recoveryId, kind: "maintenance", entityId: recoveryId });
        if (scheduledAt.getUTCHours() === 0 && scheduledAt.getUTCMinutes() === 0) {
          const gameId = `games-${controller.scheduledTime}`;
          await jobIntentInsert(db, { id: gameId, kind: "game-sync", entityId: gameId });
        }
        if (scheduledAt.getUTCHours() === 3 && scheduledAt.getUTCMinutes() === 0) {
          const inventoryId = `inventory-${controller.scheduledTime}`;
          await jobIntentInsert(db, {
            id: inventoryId,
            kind: "maintenance",
            entityId: inventoryId,
          });
        }
        if (scheduledAt.getUTCHours() === 4 && scheduledAt.getUTCMinutes() === 0) {
          const pruneId = `prune-${controller.scheduledTime}-0`;
          await jobIntentInsert(db, { id: pruneId, kind: "maintenance", entityId: pruneId });
        }
        const workflows = {
          video: env.VIDEO_WORKFLOW,
          maintenance: env.MAINTENANCE_WORKFLOW,
          "game-sync": env.GAME_SYNC_WORKFLOW,
        };
        const monitoring = await monitorDispatchedJobs(db, workflows);
        const dispatch = await createJobDispatcher(db, workflows).recover();
        console.log({ event: "jobs_recovered", monitoring, dispatch });
      });
    } catch {
      throw new Error("Scheduled job recovery is temporarily unavailable.");
    }
  },
} satisfies ExportedHandler<PgJobsEnv>;
