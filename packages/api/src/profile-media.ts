import { AppError } from "./errors.js";
import { eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { user } from "@my-tuums/db/schema";
import type { AllowedImageType, ImageKind } from "./constants.js";
import { imageObjectKey, mediaPathFor, type ImageRejection } from "./image.js";
import type { ObjectStorage } from "./object-storage.js";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import type { PgTx } from "./transactions.js";
import { withTransactionRetry } from "./transactions.js";

/**
 * The Postgres port of `../profile-media.ts`. Fresh immutable paths, recorded
 * in an upload intent before any PUT; the publication transaction claims that
 * intent with `DELETE ... RETURNING` before touching the row, exactly as the
 * catalog publisher claims its covers. Storage I/O stays outside every
 * transaction.
 */

/**
 * The refusal strings the avatar/banner upload answers with, mapped at the
 * render boundary. Shared by the oRPC procedure and the REST route so one
 * rejection reason can never read two ways.
 */
export const IMAGE_REJECTION_MESSAGES = {
  type: "That image format isn't supported. Use a PNG, JPEG, WebP or GIF.",
  size: "That image is too large.",
  content: "That file doesn't look like an image.",
} satisfies Record<ImageRejection, string>;

/** The upload procedures' refusal when this environment has no bucket, as D1. */
export function requireStorage(context: { storage: ObjectStorage | null }): ObjectStorage {
  if (!context.storage) {
    throw new AppError("NOT_IMPLEMENTED", {
      message: "Image uploads aren't configured on this server.",
    });
  }
  return context.storage;
}

export interface ReplaceInput {
  kind: ImageKind;
  displayBytes: Uint8Array;
  displayType: AllowedImageType;
  originalBytes: Uint8Array;
  originalType: AllowedImageType;
}

export interface ReplaceResult {
  kind: ImageKind;
  url: string;
  originalUrl: string;
}

export interface RemoveResult {
  kind: ImageKind;
  url: null;
}

/** Claim a live upload intent; the row disappears in the same statement. */
async function claimUpload(tx: PgTx, uploadId: string): Promise<boolean> {
  const claimed = await tx.execute<{ id: string }>(sql`
    delete from media_intent
    where id = ${uploadId} and kind = 'upload' and ready_at > clock_timestamp()
    returning id`);
  return claimed.rows.length > 0;
}

export async function replaceProfileMedia(
  db: PgDatabase,
  storage: ObjectStorage,
  userId: string,
  input: ReplaceInput,
): Promise<ReplaceResult> {
  const id = crypto.randomUUID();
  const scope = `profile:${userId}`;
  const displayKey = imageObjectKey(input.kind, userId, input.displayType, "display", id);
  const originalKey = imageObjectKey(input.kind, userId, input.originalType, "original", id);
  const url = mediaPathFor(displayKey);
  const originalUrl = mediaPathFor(originalKey);

  const uploadId = await beginMediaUpload(db, scope, [url, originalUrl]);
  await storage.put(displayKey, input.displayBytes, input.displayType);
  await storage.put(originalKey, input.originalBytes, input.originalType);

  await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Throwing INSIDE the transaction is what rolls the claim back. Returning
      // an empty result would commit the intent's deletion with no row written,
      // leaving two stored files with no record to reap them (D1 keeps the
      // record).
      if (!(await claimUpload(tx, uploadId))) {
        throw new AppError("CONFLICT", {
          message: "The image upload expired or the account no longer exists.",
        });
      }
      const rows = await tx
        .update(user)
        .set(
          input.kind === "avatar"
            ? { image: url, imageOriginal: originalUrl }
            : { bannerImage: url, bannerImageOriginal: originalUrl },
        )
        .where(eq(user.id, userId))
        .returning({ id: user.id });
      if (rows.length === 0) {
        throw new AppError("CONFLICT", {
          message: "The image upload expired or the account no longer exists.",
        });
      }
      return rows[0];
    }),
  );
  await cleanupMediaIntents(db, storage, scope).catch(() => {
    console.error({ event: "profile_media_cleanup_deferred" });
  });
  return { kind: input.kind, url, originalUrl };
}

export async function removeProfileMedia(
  db: PgDatabase,
  storage: ObjectStorage,
  userId: string,
  kind: ImageKind,
): Promise<RemoveResult> {
  await db
    .update(user)
    .set(
      kind === "avatar"
        ? { image: null, imageOriginal: null }
        : { bannerImage: null, bannerImageOriginal: null },
    )
    .where(eq(user.id, userId));
  await cleanupMediaIntents(db, storage, `profile:${userId}`).catch(() => {
    console.error({ event: "profile_media_cleanup_deferred" });
  });
  return { kind, url: null };
}
