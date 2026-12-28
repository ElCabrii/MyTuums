import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import type { z } from "zod";
import { POST_ATTACHMENT_MAX_BYTES, POST_ATTACHMENT_MAX_TOTAL_BYTES } from "./constants.js";
import type { ApiServices, SessionUser } from "./context.js";
import { AppError } from "./errors.js";
import { catalogGames } from "./gaming-accounts.js";
import { matchCardRefused } from "./match-card.js";
import { acceptPostImage, type ImageRejection } from "./post-image.js";
import type { createPostInput } from "./post-input.js";
import { beginPostMediaUpload } from "./post-media-upload.js";
import {
  cleanupDeletedPostAttachments,
  postAttachmentRows,
  preparePostAttachments,
  writePostAttachments,
  type PostAttachmentInput,
} from "./post-media.js";
import { deletePost } from "./post-mutations.js";
import { publishPost, resolvePostTarget } from "./post-publication.js";
import { requireStorage } from "./profile-media.js";
import { steamGameCardRefused } from "./steam-game-card.js";
import { accountPrivacyDefault } from "./users.js";
import { requireVideoUploads, videoAction } from "./videos.js";

const POST_IMAGE_REJECTIONS = {
  type: "That image format isn't supported. Use a PNG, JPEG, WebP or GIF.",
  size: "That image is too large.",
  content: "That file doesn't look like an image.",
} satisfies Record<ImageRejection, string>;

function rejectPostImage(reason: ImageRejection): never {
  throw new AppError("BAD_REQUEST", { message: POST_IMAGE_REJECTIONS[reason] });
}

/** Validate every file before writing any object or upload intent. */
async function readPostAttachments(files: readonly File[]): Promise<PostAttachmentInput[]> {
  let declaredTotal = 0;
  for (const file of files) {
    if (
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      file.size > POST_ATTACHMENT_MAX_BYTES
    ) {
      rejectPostImage("size");
    }
    declaredTotal += file.size;
    if (declaredTotal > POST_ATTACHMENT_MAX_TOTAL_BYTES) rejectPostImage("size");
  }

  const attachments: PostAttachmentInput[] = [];
  let actualTotal = 0;
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) rejectPostImage("size");
    actualTotal += bytes.byteLength;
    if (actualTotal > POST_ATTACHMENT_MAX_TOTAL_BYTES) rejectPostImage("size");

    const verdict = acceptPostImage(bytes, file.type);
    if (
      !verdict.ok ||
      !verdict.type ||
      verdict.width === undefined ||
      verdict.height === undefined
    ) {
      rejectPostImage(verdict.reason ?? "content");
    }
    attachments.push({ bytes, type: verdict.type, width: verdict.width, height: verdict.height });
  }
  return attachments;
}

export async function createPost(
  services: Pick<
    ApiServices,
    "db" | "storage" | "videoUploads" | "matchCardToken" | "steamGameCardToken"
  >,
  author: SessionUser,
  input: z.output<typeof createPostInput>,
) {
  if (input.content.includes("\u0000")) {
    throw new AppError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
  }
  const { db } = services;
  const matchCard = input.matchCardToken
    ? await services.matchCardToken.verify(input.matchCardToken, author.id)
    : null;
  if (input.matchCardToken && !matchCard) throw matchCardRefused();
  const steamGame = input.steamGameCardToken
    ? await services.steamGameCardToken.verify(input.steamGameCardToken, author.id)
    : null;
  if (input.steamGameCardToken && !steamGame) throw steamGameCardRefused();
  // Hidden targets look nonexistent; removed ones stay replyable/quotable. Publication
  // refuses them under its own locks, so asking first only spares a useless upload.
  const uploads = input.attachments.length > 0 || Boolean(input.videoId);
  const missing = async (postId: string | undefined) =>
    uploads && postId !== undefined && !(await resolvePostTarget(db, author.id, postId));
  if (await missing(input.parentId)) {
    throw new AppError("NOT_FOUND", { message: "The post you replied to no longer exists." });
  }
  if (await missing(input.quotedPostId)) {
    throw new AppError("NOT_FOUND", { message: "The post you quoted no longer exists." });
  }

  const mediaInputs = await readPostAttachments(input.attachments);
  const postId = crypto.randomUUID();
  const prepared = preparePostAttachments(author.id, postId, mediaInputs);
  const storage = prepared.length > 0 ? requireStorage(services) : null;
  const isPrivate = input.isPrivate ?? (await accountPrivacyDefault(db, author.id));

  const responseDefaults = {
    removed: false,
    deleted: false,
    removedReason: null,
    editedAt: null,
    unavailable: false,
    accountDeleted: false,
    private: false,
    author: {
      id: author.id,
      name: author.name,
      username: author.username ?? null,
      displayUsername: author.displayUsername ?? null,
      image: author.image ?? null,
    },
    likeCount: 0,
    replyCount: 0,
    repostCount: 0,
    viewerHasLiked: false,
    viewerHasReposted: false,
    viewerHasBookmarked: false,
    repostedBy: null,
  };

  const videoId = input.videoId;
  if (videoId) {
    const submitted = await videoAction(() =>
      requireVideoUploads(services).submit({
        videoId,
        authorId: author.id,
        content: input.content,
        parentId: input.parentId ?? null,
        quotedPostId: input.quotedPostId ?? null,
        isPrivate,
        caption: null,
        captionLanguage: null,
      }),
    );
    return {
      ...submitted,
      content: input.content,
      parentId: input.parentId ?? null,
      quotedPostId: input.quotedPostId ?? null,
      createdAt: new Date(),
      ...responseDefaults,
      attachments: [],
      matchCard: null,
      steamGameCard: null,
    };
  }

  // Before publication, so that a failed read cannot answer an error for a published post.
  const igdbId = steamGame?.steamGameCard.igdbId ?? null;
  const game = igdbId === null ? null : ((await catalogGames(db, [igdbId])).get(igdbId) ?? null);

  if (storage) {
    await beginPostMediaUpload(
      db,
      postId,
      prepared.map(({ key }) => key),
    );
    try {
      await writePostAttachments(storage, prepared);
    } catch {
      throw new AppError("INTERNAL_SERVER_ERROR", { message: "Failed to store post images." });
    }
  }

  // A failed transaction leaves the intent for recovery; a committed one leaves live rows.
  const created = await publishPost(db, {
    postId,
    authorId: author.id,
    content: input.content,
    parentId: input.parentId ?? null,
    quotedPostId: input.quotedPostId ?? null,
    isPrivate,
    attachments: postAttachmentRows(prepared),
    imageUpload: storage !== null,
    matchCard,
    steamGameCard: steamGame,
  });

  return {
    ...created,
    ...responseDefaults,
    attachments: prepared.map(
      ({ id, mediaPath, position, contentType, byteSize, width, height }) => ({
        id,
        url: mediaPath,
        position,
        contentType,
        byteSize,
        width,
        height,
      }),
    ),
    matchCard: matchCard?.matchCard ?? null,
    steamGameCard: steamGame && { ...steamGame.steamGameCard, game },
  };
}

export async function deletePostAndCleanUp(
  { db, storage }: Pick<ApiServices, "db" | "storage">,
  authorId: string,
  postId: string,
) {
  const result = await deletePost(db, authorId, postId);
  await cleanupDeletedPostAttachments(db, storage, postId);
  return result;
}
