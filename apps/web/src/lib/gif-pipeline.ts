import { applyPalette, GIFEncoder, quantize } from "gifenc";
import { decompressFrame, parseGIF, type ParsedFrame, type ParsedGif } from "gifuct-js";
import { GIF_MAX_CUMULATIVE_PIXELS, type ImageKind } from "@my-tuums/api/constants";
import { gifFrameSummary, gifWithinLimits } from "@my-tuums/api/post-image";
import {
  calculateDisplayLayout,
  ImageError,
  type Crop,
  type DisplayLayout,
} from "@/lib/media-layout";

declare module "gifenc" {
  interface GifEncoderInstance {
    /** The bytes written so far, without a copy. */
    bytesView(): Uint8Array;
  }
}

/**
 * Decode → composite → crop/scale → re-encode, for one animated GIF: a profile
 * picture, or a post image wider or taller than an attachment may be. Every other
 * post GIF is copied (`gif-metadata.ts`).
 *
 * `canvas.toBlob()` — what every other type in `lib/media.ts` re-encodes
 * through — exports a single still frame; it cannot be the animation path
 * (issue #201). This module is pure JS instead of canvas-based: no `document`,
 * no `OffscreenCanvas`, nothing DOM-only. That is what lets it run inside a
 * worker (`gif-variant-worker.ts`, off the main thread — a 500-frame,
 * 4096-square attachment would otherwise freeze the tab for the length of the
 * decode) AND be unit-tested in plain Node via an encode→decode round trip,
 * neither of which a canvas implementation could do.
 *
 * `gifuct-js` decodes; `gifenc` encodes. Both are pure JS with no native
 * bindings, chosen over `ImageDecoder` (Chromium/Firefox only, no compatible
 * fallback the issue asks for) and over piping through a canvas-based codec
 * (which would reintroduce the DOM dependency this module exists to avoid).
 */

/** Either profile slot's crop + bounds, or a post attachment's plain max-fit box. */
export type GifTarget =
  | { kind: ImageKind; crop?: Crop; maxBytes: number }
  | { maxWidth: number; maxHeight: number; maxBytes: number };

export interface AnimatedGifResult {
  bytes: Uint8Array;
  frameCount: number;
}

type GifFrameEntry = ParsedGif["frames"][number];
type GifImageFrameEntry = Extract<GifFrameEntry, { image: unknown }>;
type RgbaColor = readonly [red: number, green: number, blue: number, alpha: number];

const TRANSPARENT_BACKGROUND: RgbaColor = [0, 0, 0, 0];

function isImageFrame(frame: GifFrameEntry): frame is GifImageFrameEntry {
  return "image" in frame;
}

/**
 * The NETSCAPE2.0 application extension's loop count, or `-1` (gifenc's "play
 * once") when the source carries none. A source with no loop extension is not
 * "loop forever by default" — browsers play it once — so the re-encode must
 * reproduce absence, not default it to `0` (gifenc's "forever").
 *
 * The block's payload, after `js-binary-schema-parser` strips the sub-block
 * length prefixes, is `[loopSubBlockId, repeatLow, repeatHigh]`.
 */
function loopCount(parsed: ParsedGif): number {
  for (const frame of parsed.frames) {
    if (!("application" in frame)) continue;

    // gifuct-js exposes the application identifier and authentication code as
    // one blockSize-character string. NETSCAPE's standard values occupy the
    // first eight and final three characters respectively.
    const applicationId = frame.application.id.slice(0, 8);
    const authenticationCode = frame.application.id.slice(8);
    if (
      applicationId === "NETSCAPE" &&
      authenticationCode === "2.0" &&
      frame.application.blocks.length >= 3
    ) {
      return frame.application.blocks[1] | (frame.application.blocks[2] << 8);
    }
  }
  return -1;
}

/** The logical screen's opaque global-palette background, when the GIF defines one. */
function logicalScreenBackground(parsed: ParsedGif): RgbaColor {
  const color = parsed.lsd.gct.exists ? parsed.gct[parsed.lsd.backgroundColorIndex] : undefined;
  return color ? [color[0], color[1], color[2], 255] : TRANSPARENT_BACKGROUND;
}

/** Draws one frame's patch onto the shared canvas; a transparent source pixel leaves the canvas untouched. */
function drawPatch(canvas: Uint8ClampedArray, canvasWidth: number, frame: ParsedFrame): void {
  const { left, top, width, height } = frame.dims;
  const patch = frame.patch;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const srcIndex = (y * width + x) * 4;
      if (patch[srcIndex + 3] === 0) continue;
      const dstIndex = ((top + y) * canvasWidth + (left + x)) * 4;
      canvas[dstIndex] = patch[srcIndex];
      canvas[dstIndex + 1] = patch[srcIndex + 1];
      canvas[dstIndex + 2] = patch[srcIndex + 2];
      canvas[dstIndex + 3] = 255;
    }
  }
}

function fillRect(
  canvas: Uint8ClampedArray,
  canvasWidth: number,
  dims: { left: number; top: number; width: number; height: number },
  color: RgbaColor,
): void {
  for (let y = 0; y < dims.height; y += 1) {
    for (let x = 0; x < dims.width; x += 1) {
      const index = ((dims.top + y) * canvasWidth + (dims.left + x)) * 4;
      canvas[index] = color[0];
      canvas[index + 1] = color[1];
      canvas[index + 2] = color[2];
      canvas[index + 3] = color[3];
    }
  }
}

/**
 * Crops `region` out of `source` and box-samples it down to `targetWidth` ×
 * `targetHeight`. At 1:1 (the common no-crop, no-downscale case) every output
 * box is exactly one source pixel, so this reduces to a plain copy — the same
 * "zoom 1 is a no-op" property `calculateCropRect` guarantees for the still
 * image path holds here too.
 */
function resampleRegion(
  source: Uint8ClampedArray,
  sourceWidth: number,
  region: { x: number; y: number; width: number; height: number },
  targetWidth: number,
  targetHeight: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(targetWidth * targetHeight * 4);
  const scaleX = region.width / targetWidth;
  const scaleY = region.height / targetHeight;

  for (let ty = 0; ty < targetHeight; ty += 1) {
    const sy0 = Math.floor(ty * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.floor((ty + 1) * scaleY));
    for (let tx = 0; tx < targetWidth; tx += 1) {
      const sx0 = Math.floor(tx * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.floor((tx + 1) * scaleX));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          const index = ((region.y + sy) * sourceWidth + (region.x + sx)) * 4;
          r += source[index];
          g += source[index + 1];
          b += source[index + 2];
          a += source[index + 3];
          count += 1;
        }
      }

      const outIndex = (ty * targetWidth + tx) * 4;
      out[outIndex] = count ? r / count : 0;
      out[outIndex + 1] = count ? g / count : 0;
      out[outIndex + 2] = count ? b / count : 0;
      out[outIndex + 3] = count ? a / count : 0;
    }
  }

  return out;
}

function hasTransparency(rgba: Uint8ClampedArray): boolean {
  for (let index = 3; index < rgba.length; index += 4) {
    // GIF transparency is 1-bit: anything more than half-transparent is worth
    // spending a palette slot on, matching gifenc's own `oneBitAlpha` threshold.
    if (rgba[index] <= 127) return true;
  }
  return false;
}

/** The post-attachment layout: max-fit within bounds, no crop, never upscaled — mirrors `createPostAttachmentImpl`. */
function fitLayout(
  source: { width: number; height: number },
  maxWidth: number,
  maxHeight: number,
): DisplayLayout {
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height, 1);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  return {
    sourceX: 0,
    sourceY: 0,
    sourceWidth: source.width,
    sourceHeight: source.height,
    destinationWidth: width,
    destinationHeight: height,
    width,
    height,
  };
}

/** gifuct-js throws whatever a corrupt file trips over; for us that is an unreadable file. */
function readGif<Result>(read: () => Result): Result {
  try {
    return read();
  } catch {
    throw new ImageError("decode");
  }
}

export function processAnimatedGif(source: ArrayBuffer, target: GifTarget): AnimatedGifResult {
  // The server's own check, and it has to come first: gifuct-js trusts the file, and an
  // LZW code size over 8 had it allocate `1 << size` entries until the worker died.
  const summary = gifFrameSummary(new Uint8Array(source));
  if (!summary) throw new ImageError("decode");
  if (!gifWithinLimits(summary)) throw new ImageError("size");

  const parsed = readGif(() => parseGIF(source));
  const frames = parsed.frames.filter(isImageFrame);
  if (frames.length !== summary.frames) throw new ImageError("decode");
  const screen = { width: parsed.lsd.width, height: parsed.lsd.height };
  // Each frame is composed and encoded whole, however small the part it changes.
  if (frames.length * screen.width * screen.height > GIF_MAX_CUMULATIVE_PIXELS) {
    throw new ImageError("size");
  }

  const layout =
    "kind" in target
      ? calculateDisplayLayout(screen, target.kind, target.crop)
      : fitLayout(screen, target.maxWidth, target.maxHeight);

  // Too heavy at one size: try half of it, as `media.ts` does for a still.
  let { width, height } = layout;
  while (true) {
    const bytes = encodeFrames(parsed, frames, { ...layout, width, height }, target.maxBytes);
    if (bytes) return { bytes, frameCount: frames.length };
    if (width === 1 && height === 1) throw new ImageError("size");
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
  }
}

/**
 * Re-encodes the animation at `layout`'s size, or returns `null` as soon as it
 * outweighs `maxBytes`.
 *
 * One frame at a time goes through decode, composite, crop/scale and encode. Holding
 * them all decoded took about 1 GB for a long GIF.
 *
 * Compositing draws each frame on the full logical screen, honouring GIF disposal
 * semantics. `calculateDisplayLayout`'s source rect is defined in that space, so the
 * same rect crops every frame correctly regardless of a frame's own (possibly much
 * smaller) sub-rect.
 */
function encodeFrames(
  parsed: ParsedGif,
  frames: GifImageFrameEntry[],
  layout: DisplayLayout,
  maxBytes: number,
): Uint8Array | null {
  const screen = { left: 0, top: 0, width: parsed.lsd.width, height: parsed.lsd.height };
  const background = logicalScreenBackground(parsed);
  const canvas = new Uint8ClampedArray(screen.width * screen.height * 4);
  fillRect(canvas, screen.width, screen, background);

  // The resampling window: with a crop it is the crop rect — which the zoom floor
  // keeps inside the logical screen (issue #273), so there is no overhang to
  // letterbox — and without one it is the centered default frame.
  const region = {
    x: layout.sourceX,
    y: layout.sourceY,
    width: layout.sourceWidth,
    height: layout.sourceHeight,
  };
  const repeat = loopCount(parsed);

  const encoder = GIFEncoder();
  for (const entry of frames) {
    const frame = readGif(() => decompressFrame(entry, parsed.gct, true));
    const disposal = frame.disposalType ?? 0;
    // Disposal applies AFTER this frame is shown, but "restore to previous"
    // restores what the canvas looked like BEFORE this frame was drawn, so the
    // snapshot has to be taken now.
    const previousState = disposal === 3 ? canvas.slice() : null;

    drawPatch(canvas, screen.width, frame);
    const resampled = resampleRegion(canvas, screen.width, region, layout.width, layout.height);
    // The file's own delay: gifuct-js turns "none" into 100 ms, and enough of those
    // would push an animation the server accepts past its duration limit.
    const delay = (entry.gce?.delay ?? 0) * 10;

    // Each encoded frame is the FULL composited canvas, not a delta, so the
    // decoder must clear before drawing the next one (`dispose: 2`) —
    // otherwise a pixel this source cleared via disposalType 2 (restore to
    // background) would incorrectly show the previous frame's leftover pixel
    // showing through, since a "do not dispose" decoder never clears it.
    if (hasTransparency(resampled)) {
      const palette = quantize(resampled, 256, {
        format: "rgba4444",
        oneBitAlpha: true,
        clearAlpha: true,
        clearAlphaColor: 0x00,
      });
      const index = applyPalette(resampled, palette, "rgba4444");
      // `clearAlpha` normalises every transparent pixel to the same RGBA
      // before quantizing, so they collapse onto one palette entry — there is
      // at most one alpha-0 slot to find.
      const transparentIndex = palette.findIndex((color) => color[3] === 0);
      encoder.writeFrame(index, layout.width, layout.height, {
        palette,
        delay,
        repeat,
        dispose: 2,
        transparent: transparentIndex >= 0,
        transparentIndex: transparentIndex >= 0 ? transparentIndex : 0,
      });
    } else {
      const palette = quantize(resampled, 256, { format: "rgb565" });
      const index = applyPalette(resampled, palette, "rgb565");
      encoder.writeFrame(index, layout.width, layout.height, {
        palette,
        delay,
        repeat,
        dispose: 2,
      });
    }
    // `>=`: the trailer still adds a byte.
    if (encoder.bytesView().byteLength >= maxBytes) return null;

    if (disposal === 2) {
      fillRect(canvas, screen.width, frame.dims, background);
    } else if (previousState) {
      canvas.set(previousState);
    }
  }
  encoder.finish();
  return encoder.bytes();
}
