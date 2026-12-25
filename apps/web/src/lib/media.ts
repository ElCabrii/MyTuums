import {
  ALLOWED_IMAGE_TYPES,
  IMAGE_LIMITS,
  MAX_IMAGE_MEGAPIXELS,
  POST_ATTACHMENT_MAX_BYTES,
  POST_ATTACHMENT_MAX_HEIGHT,
  POST_ATTACHMENT_MAX_MEGAPIXELS,
  POST_ATTACHMENT_MAX_WIDTH,
  type ImageKind,
} from "@my-tuums/api/constants";
import { imageDimensions } from "@my-tuums/api/dimensions";
import { acceptPostImage, pickedImageMaxBytes } from "@my-tuums/api/post-image";
import type { ComposerAttachment } from "@/atoms/composer";
import { gifWithoutMetadata } from "@/lib/gif-metadata";
import { calculateDisplayLayout, ImageError, type Crop } from "@/lib/media-layout";
import { createAnimatedGifVariant } from "@/lib/gif-variant-client";

export {
  calculateCropFrame,
  calculateCropRect,
  calculateDisplayLayout,
  clampCrop,
  DEFAULT_CROP,
  ImageError,
  minCropScale,
  type Crop,
  type CropRect,
  type DisplayLayout,
  type ImageProblem,
  type ImageSize,
} from "@/lib/media-layout";

/**
 * Turning picked files into the objects one upload carries.
 *
 * Everything here runs in the browser, on purpose. Re-encoding server-side
 * would mean `sharp` and its platform-specific native binary in the server
 * image, for a job a canvas already does — and the canvas has a second property
 * that matters more than the saved dependency: whatever goes in, what comes out
 * is genuinely raster bytes the browser itself produced. A renamed HTML file or
 * a script-bearing SVG cannot survive the round trip.
 *
 * The two upload slots disagree about the ORIGINAL, and both are product
 * requirements:
 *
 * - A profile's original is uploaded untouched so a user can refit their
 *   picture later without having lost pixels; what feeds, headers and profiles
 *   render is the display variant this module produces beside it — a small
 *   WebP, so megabytes of original never travel down a timeline. That original
 *   keeps whatever metadata it arrived with, deliberately, behind
 *   profile-media authorization.
 * - A post attachment keeps NO original. Posts are feed-wide content served to
 *   any signed-in viewer, so the only object stored is the one this module
 *   makes. A still is re-encoded, and a canvas encode carries no metadata by
 *   construction: no EXIF block, no GPS coordinates, no camera info survive into
 *   the bytes we hold (issue #207). A GIF is copied without its metadata blocks.
 *
 * None of this is trusted by the server, which sniffs the magic bytes of
 * whatever actually arrives (`packages/api/src/image.ts`,
 * `packages/api/src/post-image.ts`). This is the cooperative path, not the
 * security boundary.
 */

/** What the file picker should offer, as an `accept` attribute. */
export const IMAGE_ACCEPT = ALLOWED_IMAGE_TYPES.join(",");

/**
 * WebP encode quality for the display variants whose only job is to render
 * small: feeds, headers and the profile frame never draw a banner above its
 * native pixels, so 0.85 — the usual knee, visually indistinguishable from 1.0
 * at these sizes for roughly a third of the bytes — holds.
 */
const DISPLAY_VARIANT_WEBP_QUALITY = 0.85;

/**
 * Avatars encode a notch higher because one surface reads them differently:
 * the profile page's full-size viewer (`ImageViewer`) scales this same object
 * toward the viewport, where the knee's blocking starts to show. Feeds still
 * downscale, so nothing else changes; the enlarged avatar ceiling
 * (`IMAGE_LIMITS.avatar`) absorbs the extra bytes.
 */
const AVATAR_DISPLAY_VARIANT_WEBP_QUALITY = 0.9;

function isAllowedType(type: string): boolean {
  return ALLOWED_IMAGE_TYPES.some((allowed) => allowed === type);
}

/**
 * The client-side refusals that can be decided before any decode: the type
 * must be in the allowlist and the original must be within the slot's byte cap.
 *
 * Extracted from `createDisplayVariantImpl` so the crop editor can refuse a
 * file before it ever opens — an SVG or an over-cap original has no crop worth
 * choosing, and showing the editor for it would only delay the same refusal.
 * The byte cap is the original's, not the display's: it is what we are willing
 * to *read* before shrinking, and it is also the cap the original object is
 * checked against server-side, so a file that passes here cannot be rejected
 * on bytes later.
 */
export async function validateImageFile(file: File, kind: ImageKind): Promise<void> {
  await refuseBeforeDecode(file, IMAGE_LIMITS[kind].maxOriginalBytes, MAX_IMAGE_MEGAPIXELS);
}

/**
 * The pre-decode refusals shared by every upload slot: an allowlisted type, a
 * non-empty source within `maxBytes`, and — from the header alone, before
 * any decode — a megapixel ceiling. Returns the bytes it read.
 *
 * The megapixel check exists because a 400 MP flat-colour PNG is ~200 KB and
 * decodes to a gigabyte of pixels; the byte cap never sees it. It has to run
 * before *any* caller decodes — including the crop editor, which decodes to
 * measure the source, so a bomb would freeze the tab merely by being selected.
 * The server enforces the same ceilings; rejecting here saves the browser the
 * decode. It reads the whole file because a JPEG gives its size only after its
 * EXIF, and a phone's EXIF holds a thumbnail. A file whose header is unparseable
 * skips the pre-check — the server still holds the line.
 */
async function refuseBeforeDecode(
  file: File,
  maxBytes: number,
  maxMegapixels: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isAllowedType(file.type)) throw new ImageError("type");
  if (file.size === 0 || file.size > maxBytes) {
    throw new ImageError("size");
  }

  const bytes = await readFileBytes(file);
  const headerDims = imageDimensions(bytes, file.type);
  if (headerDims && headerDims.width * headerDims.height > maxMegapixels * 1_000_000) {
    throw new ImageError("size");
  }
  return bytes;
}

/**
 * The type to ask the canvas for: WebP, or JPEG for a JPEG source where the browser
 * has no WebP encoder. Safari silently answers with PNG there, so heavy for a photo
 * that it had to lose three quarters of its pixels to fit. A JPEG has no transparency
 * to keep. A blank canvas tells, without making Safari encode the whole photo twice.
 */
async function encodeTypeFor(file: File): Promise<string> {
  if (file.type !== "image/jpeg") return "image/webp";
  const probe = await toBlob(document.createElement("canvas"), 1).catch(() => null);
  return probe?.type === "image/webp" ? "image/webp" : "image/jpeg";
}

/**
 * Re-encodes `file` no larger than the slot's display bounds, never scaling up: to
 * WebP, or on a browser without WebP encode support to JPEG (from a JPEG) or PNG.
 *
 * WebP because it is in `ALLOWED_IMAGE_TYPES` and is markedly smaller than PNG for
 * photographs. Banners are always encoded 3:1 (see `calculateDisplayLayout`); how
 * that composition is framed on a profile — and how much of it survives at the
 * widest and narrowest viewports — is owned by `lib/banner-frame.ts`. The crop editor
 * fixes that source-region outline in place and moves the image beneath it.
 *
 * With a `crop` — what the editor in
 * `components/settings/image-crop-dialog.tsx` produces — the chosen region
 * replaces those defaults and is baked into these pixels. That is the whole of
 * how a crop persists: there is no crop column, and every surface that renders
 * the image reads this one object. The untouched original remains the source
 * of truth, so a later re-crop starts from the full picture rather than from
 * an already-cropped copy.
 */
export async function createDisplayVariantImpl(
  file: File,
  kind: ImageKind,
  crop?: Crop,
): Promise<File> {
  await validateImageFile(file, kind);

  if (file.type === "image/gif") {
    return createAnimatedGifVariant(file, {
      kind,
      crop,
      maxBytes: IMAGE_LIMITS[kind].maxDisplayBytes,
    });
  }

  const bitmap = await decode(file);

  try {
    const layout = calculateDisplayLayout(
      { width: bitmap.width, height: bitmap.height },
      kind,
      crop,
    );

    const canvas = document.createElement("canvas");
    canvas.width = layout.width;
    canvas.height = layout.height;

    const context = canvas.getContext("2d");
    if (!context) throw new ImageError("decode");
    const encodeType = await encodeTypeFor(file);
    let blob: Blob;
    while (true) {
      // Assigning canvas dimensions clears the canvas, so the draw precedes
      // every encode attempt — including the retries below.
      // The retry loop below halves the canvas; the destination size scales
      // with it so a retried encode is the same composition, smaller — not the
      // original composition clipped to a corner. The destination origin is
      // always the canvas origin: the crop window is a region of the source
      // with nothing around it, so there is no offset to scale.
      const shrinkX = canvas.width / layout.width;
      const shrinkY = canvas.height / layout.height;
      context.drawImage(
        bitmap,
        layout.sourceX,
        layout.sourceY,
        layout.sourceWidth,
        layout.sourceHeight,
        0,
        0,
        layout.destinationWidth * shrinkX,
        layout.destinationHeight * shrinkY,
      );

      blob = await toBlob(
        canvas,
        kind === "avatar" ? AVATAR_DISPLAY_VARIANT_WEBP_QUALITY : DISPLAY_VARIANT_WEBP_QUALITY,
        encodeType,
      );
      if (blob.size <= IMAGE_LIMITS[kind].maxDisplayBytes) break;

      // Valid dimensions do not bound the bytes: a noisy 3840x1280 banner can
      // exceed the display byte cap, a PNG fallback most of all. Retry at half
      // resolution. This preserves a 1920px-wide sample on the first retry and
      // guarantees progress without raising the upload/storage budget.
      if (canvas.width === 1 && canvas.height === 1) throw new ImageError("size");
      canvas.width = Math.max(1, Math.floor(canvas.width / 2));
      canvas.height = Math.max(1, Math.floor(canvas.height / 2));
    }

    // `canvas.toBlob` falls back to `image/png` when it cannot encode the type
    // asked for — silently, with no error — so the type must be read off the
    // result, never asserted. Labelling PNG bytes as WebP is exactly the
    // declared-vs-actual mismatch the server's sniffer rejects, and the user
    // would then see "that file doesn't look like an image" about a file the
    // browser itself just produced. A type outside the allowlist is not a File
    // worth sending.
    const { type } = blob;
    if (!isAllowedType(type)) throw new ImageError("decode");
    return new File([blob], `${kind}-display.${type.slice("image/".length)}`, { type });
  } finally {
    // Bitmaps hold decoded pixel data outside the JS heap; without this an
    // avatar preview loop would retain every image the user auditioned.
    bitmap.close();
  }
}

/**
 * Chooses the source rectangle and output size for one display variant.
 *
 * With a `crop` (the editor's output) the layout uses the chosen region, never
 * upscaled — see the branch at the top. Without one it uses the slot's
 * canonical centered composition.
 *
 * Avatars are always 1:1. Every avatar surface is square before applying its
 * round mask, so baking the chosen square into the display variant keeps the
 * editor and the rendered result on the same composition. The untouched
 * original remains available for a future refit.
 *
 * Banners are always 3:1. The crop window is a region of the source: it can
 * zoom in from, and pan within, the default composition, but never leave it —
 * the default window already spans the source's full width or full height
 * (issue #273). The profile banner displays that one composition with its
 * height clamped (see `lib/banner-frame.ts`), so extreme viewports trim edges
 * of it rather than re-choosing the crop. The editor shows the source around a
 * fixed outline of this actual 3:1 crop before it is encoded.
 *
 * The math itself lives in `lib/media-layout.ts` — re-exported above — because
 * `lib/gif-variant-worker.ts` needs the identical `calculateDisplayLayout` a
 * GIF frame is cropped and scaled with, and a worker cannot import this
 * module (its top-level scope reaches for `document`).
 */

/**
 * Live binding so test harnesses can substitute a no-op variant creator and
 * exercise upload flows without running the real image pipeline.
 */
export let createDisplayVariant: (file: File, kind: ImageKind, crop?: Crop) => Promise<File> =
  createDisplayVariantImpl;

/** Test seam: swaps the variant creator the upload atoms call through. */
export function installTestDisplayVariant<Creator>(creator: Creator): void {
  // SAFETY: test creators implement the (file, kind) contract and resolve the
  // display upload object the atoms forward to the transport boundary.
  createDisplayVariant = creator as typeof createDisplayVariant;
}

/**
 * Turns a picked post attachment into the only object a post stores.
 *
 * Unlike the profile slots there is no original beside it: post attachments
 * are feed-wide content any signed-in viewer can fetch, so the stored bytes
 * are exactly what this returns. A still is freshly encoded raster with no
 * metadata by construction (issue #207). A phone photo's EXIF block — GPS
 * coordinates, camera and device info, timestamps — never reaches storage,
 * because a canvas encode cannot reproduce metadata: it emits pixels and nothing
 * else.
 *
 * The output honours the same bounds the server enforces on an accepted
 * attachment: never scaled up, at most 4096 px per side, and the byte loop
 * keeps shrinking until the result fits `POST_ATTACHMENT_MAX_BYTES`. WebP at
 * the display variant's quality. Where a browser lacks WebP encoding, a JPEG
 * stays a JPEG and the rest becomes PNG, so a transparent picture survives as
 * transparency instead of being flattened onto black by a JPEG step.
 *
 * A GIF already within those bounds is copied without its metadata: encoding its
 * frames again made a small one many times heavier. Only one with a side over
 * 4096 px goes through the codec.
 *
 * Aborting `signal` ends the codec's worker, or a still's next encode, and rejects.
 *
 * The returned File keeps the picker's name: it is transient — the server
 * mints its own object key and never persists a filename — and keeping it
 * leaves the composer's preview labels stable across processing. The File's
 * `type`, not its name, is what tells the truth about the bytes.
 */
export async function createPostAttachmentImpl(file: File, signal?: AbortSignal): Promise<File> {
  const bytes = await refuseBeforeDecode(
    file,
    pickedImageMaxBytes(file.type),
    POST_ATTACHMENT_MAX_MEGAPIXELS,
  );

  if (file.type === "image/gif") {
    if (acceptPostImage(bytes, file.type).ok) {
      return new File([gifWithoutMetadata(bytes)], file.name, { type: file.type });
    }
    return createAnimatedGifVariant(
      file,
      {
        maxWidth: POST_ATTACHMENT_MAX_WIDTH,
        maxHeight: POST_ATTACHMENT_MAX_HEIGHT,
        maxBytes: POST_ATTACHMENT_MAX_BYTES,
      },
      signal,
    );
  }

  signal?.throwIfAborted();
  const bitmap = await decode(file);

  try {
    const scale = Math.min(
      POST_ATTACHMENT_MAX_WIDTH / bitmap.width,
      POST_ATTACHMENT_MAX_HEIGHT / bitmap.height,
      1,
    );
    // Whole pixels throughout, floored at 1 and capped so rounding can never
    // push a side past the bound the server measures from the same header.
    let width = Math.max(1, Math.round(bitmap.width * scale));
    let height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new ImageError("decode");

    const encodeType = await encodeTypeFor(file);
    let blob: Blob;
    while (true) {
      signal?.throwIfAborted();
      // Assigning the dimensions clears the canvas, so redraw precedes every
      // encode attempt — including the retries below.
      canvas.width = width;
      canvas.height = height;
      context.drawImage(bitmap, 0, 0, width, height);

      blob = await toBlob(canvas, DISPLAY_VARIANT_WEBP_QUALITY, encodeType);
      if (blob.size <= POST_ATTACHMENT_MAX_BYTES) break;

      // A detailed picture can exceed the cap despite valid dimensions, a
      // lossless PNG fallback most of all. Retry at half resolution —
      // preserving progress toward the cap — instead of refusing; 1x1 is
      // where giving up is the honest answer.
      if (width === 1 && height === 1) throw new ImageError("size");
      width = Math.max(1, Math.floor(width / 2));
      height = Math.max(1, Math.floor(height / 2));
    }

    // Read the type off the result, never assert webp — `canvas.toBlob`
    // falls back to PNG silently when it cannot encode the type asked for, and
    // labelling one as the other is exactly the declared-vs-actual mismatch
    // the server's sniffer rejects. A type outside the allowlist is not a File
    // worth sending.
    const { type } = blob;
    if (!isAllowedType(type)) throw new ImageError("decode");
    return new File([blob], file.name, { type });
  } finally {
    // Bitmaps hold decoded pixel data outside the JS heap; release it even
    // when an encode attempt fails mid-loop.
    bitmap.close();
  }
}

/**
 * Live binding so test harnesses can substitute a no-op attachment processor
 * and exercise composer flows without running the real image pipeline.
 */
export let createPostAttachment: (file: File, signal?: AbortSignal) => Promise<File> =
  createPostAttachmentImpl;

/** Test seam: swaps the attachment processor the composer calls through. */
export function installTestPostAttachment<Processor>(processor: Processor): void {
  // SAFETY: test processors implement the (file, signal) => Promise<File> contract
  // and resolve the upload object the composer forwards to the transport.
  createPostAttachment = processor as typeof createPostAttachment;
}

/** Reads selected bytes through the browser's FileReader contract (jsdom included). */
function readFileBytes(file: File): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new ImageError("decode"));
    };
    reader.onerror = () => reject(new ImageError("decode"));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Stages picked images behind the ones already staged, shared by the post and
 * message composers. Returns the new list and the first problem met: "invalid"
 * for a file refused (the first one is kept, staging continues after it) or
 * "limit" for a count or total-size stop (it overrides "invalid" and ends the
 * batch, keeping the files staged so far).
 *
 * `onProgress` gets the position of each file as its turn comes, from 1. Aborting
 * `signal` ends the batch: the caller drops what this returns.
 */
export async function stageImages(
  files: File[],
  staged: ComposerAttachment[],
  limits: { maxCount: number; maxTotalBytes: number },
  { signal, onProgress }: { signal?: AbortSignal; onProgress?: (position: number) => void } = {},
): Promise<{ next: ComposerAttachment[]; error: "invalid" | "limit" | null }> {
  const next = [...staged];
  let totalBytes = next.reduce((sum, attachment) => sum + attachment.file.size, 0);
  let error: "invalid" | "limit" | null = null;

  for (const [index, file] of files.entries()) {
    if (signal?.aborted) break;
    onProgress?.(index + 1);

    if (file.size <= 0 || file.size > pickedImageMaxBytes(file.type)) {
      error ??= "invalid";
      continue;
    }

    if (next.length >= limits.maxCount) {
      error = "limit";
      break;
    }

    let accepted: boolean;
    try {
      // A long side or a heavy still is no reason to refuse: processing shrinks it below.
      accepted = acceptPostImage(await readFileBytes(file), file.type, { picked: true }).ok;
    } catch {
      accepted = false;
    }
    if (!accepted) {
      error ??= "invalid";
      continue;
    }

    // What joins the draft is the processed object, never the picked bytes:
    // processing strips EXIF/GPS metadata and bounds what an upload can weigh.
    // A processing failure is the same refusal as a byte-level one — the file
    // simply never joins.
    let processed: File;
    try {
      processed = await createPostAttachment(file, signal);
    } catch {
      error ??= "invalid";
      continue;
    }

    // The batch budget counts what will actually be uploaded, so the cap is
    // measured against the processed objects, never the picked originals: a
    // re-encode can outweigh its source (a PNG fallback on a browser without
    // WebP encode), and the per-file cap above only bounds the source. This
    // keeps a staged batch inside the server's own total.
    if (totalBytes + processed.size > limits.maxTotalBytes) {
      error = "limit";
      break;
    }

    next.push({ id: crypto.randomUUID(), file: processed });
    totalBytes += processed.size;
  }

  return { next, error };
}

async function decode(file: File): Promise<ImageBitmap> {
  try {
    // `imageOrientation` passed explicitly rather than left to the default:
    // the spec's default changed from "none" to "from-image" mid-flight and
    // browsers moved at different times. Implicit, a portrait phone photo
    // renders sideways on some browsers — and, worse, would disagree with the
    // untouched original, which an `<img>` always renders upright.
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // A file that claims to be an image and cannot be decoded is the exact
    // case the type check above cannot catch, since `File.type` comes from the
    // OS's extension mapping rather than the bytes.
    throw new ImageError("decode");
  }
}

function toBlob(canvas: HTMLCanvasElement, quality: number, type = "image/webp"): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new ImageError("decode"));
      },
      type,
      quality,
    );
  });
}
