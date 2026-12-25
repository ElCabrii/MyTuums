import type { GifTarget } from "@/lib/gif-pipeline";
import { ImageError } from "@/lib/media-layout";
import { reportClientError } from "@/lib/monitoring";
import type { GifWorkerRequest, GifWorkerResponse } from "@/lib/gif-variant-worker";

/** For a broken worker only: a file it refuses is the person's to fix. */
function reportWorkerFailure(stage: "start" | "run" | "message", cause?: unknown): void {
  reportClientError({ area: "media", action: "gif_worker_failed", stage, error: cause });
}

/**
 * Runs the animated-GIF codec in a dedicated worker and returns the re-encoded
 * display object. A fresh worker per upload keeps requests independent and
 * lets cancellation terminate the whole decode instead of leaving a queued
 * frame loop alive after the user has moved on. Aborting `signal` does that.
 */
export async function createAnimatedGifVariant(
  file: File,
  target: GifTarget,
  signal?: AbortSignal,
): Promise<File> {
  let source: ArrayBuffer;
  try {
    source = await file.arrayBuffer();
  } catch {
    throw new ImageError("decode");
  }
  signal?.throwIfAborted();

  return new Promise<File>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./gif-variant-worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      reportWorkerFailure("start", error);
      reject(new ImageError("decode"));
      return;
    }

    let settled = false;
    const finish = (result: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      result();
    };
    const cancel = () => finish(() => reject(new DOMException("GIF cancelled", "AbortError")));
    signal?.addEventListener("abort", cancel, { once: true });

    worker.onmessage = (event: MessageEvent<GifWorkerResponse>) => {
      const response = event.data;
      if (response.ok) {
        finish(() => resolve(new File([response.bytes], file.name, { type: "image/gif" })));
      } else {
        if (response.unexpectedError) reportWorkerFailure("run", response.unexpectedError);
        finish(() => reject(new ImageError(response.problem)));
      }
    };
    // Uncaught in the worker, or its script never loaded.
    worker.onerror = () => {
      reportWorkerFailure("run");
      finish(() => reject(new ImageError("decode")));
    };
    worker.onmessageerror = () => {
      reportWorkerFailure("message");
      finish(() => reject(new ImageError("decode")));
    };

    const request: GifWorkerRequest = { source, target };
    try {
      worker.postMessage(request, [source]);
    } catch (error) {
      reportWorkerFailure("message", error);
      finish(() => reject(new ImageError("decode")));
    }
  });
}
