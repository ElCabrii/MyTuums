import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import * as z from "zod/mini";
import { VIDEO_INPUT_TYPES, VIDEO_MAX_BYTES } from "@my-tuums/api/constants";
import { cancelVideoUpload } from "@/api/generated/api";
import { reportClientError } from "@/lib/monitoring";
import { store } from "@/lib/store";
import {
  preflightVideo,
  type VideoPreflightRejection,
  type VideoVerifier,
} from "@/lib/video-preflight";
import { uploadVideo, VideoTransferError, type VideoUploadStage } from "@/lib/video-upload";

export interface VideoAttachmentInput {
  videoId: string;
}
interface VideoDraft {
  selectionId: string;
  file: File;
  videoId: string | null;
  status: "uploading" | "paused" | "limit" | "uploaded";
  bytes: number;
  controller: AbortController;
}
export const videoDraftAtomFamily = atomFamily<string, PrimitiveAtom<VideoDraft | null>>(() =>
  atom<VideoDraft | null>(null),
);

export type VideoSelectionVerdict =
  { accepted: true } | { accepted: false; reason: VideoPreflightRejection };

/**
 * Which draft a scope currently holds. Inspecting a video or re-encoding images
 * takes seconds, and the draft they were picked for can be discarded meanwhile:
 * its dialog closed, its owner signed out. Navigation keeps both.
 */
const draftTokenAtomFamily = atomFamily<string, PrimitiveAtom<symbol>>(() => atom(Symbol()));

/** Call it before staging media; the answer says whether that draft still stands. */
export function draftGuard(scope: string): () => boolean {
  const token = store.get(draftTokenAtomFamily(scope));
  return () => store.get(draftTokenAtomFamily(scope)) === token;
}

const MAX_ATTEMPTS = 3;

function cancelSession(videoId: string): void {
  void cancelVideoUpload(videoId).catch(() => {
    // The persisted session also expires server-side if the client is offline.
    console.warn("Video cancellation will be reconciled by session expiry.");
  });
}

/** The unfinished-upload cap is permanent until one finishes; retrying cannot help. */
const videoUploadLimitErrorSchema = z.object({
  code: z.literal("TOO_MANY_REQUESTS"),
  details: z.object({ code: z.literal("VIDEO_UPLOAD_LIMIT") }),
});

/** Transfer state survives component unmounts; only explicit cancel discards it. */
export const resumeVideoUploadAtomFamily = atomFamily((scope: string) =>
  atom(null, async (get, set) => {
    const draftAtom = videoDraftAtomFamily(scope);
    const draft = get(draftAtom);
    if (!draft || draft.controller.signal.aborted || draft.status === "uploaded") return;
    const current = () =>
      get(draftAtom)?.selectionId === draft.selectionId && !draft.controller.signal.aborted;
    const update = (patch: Partial<VideoDraft>) => {
      const latest = get(draftAtom);
      if (latest && current()) set(draftAtom, { ...latest, ...patch });
    };
    update({ status: "uploading" });
    let stage: VideoUploadStage = "begin";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await uploadVideo(draft.file, {
          videoId: get(draftAtom)?.videoId ?? null,
          signal: draft.controller.signal,
          onSession: (videoId) => {
            if (current()) update({ videoId });
            else cancelSession(videoId);
          },
          onProgress: (bytes) => update({ bytes }),
          onStage: (next) => {
            stage = next;
          },
        });
        update({ status: "uploaded", bytes: draft.file.size });
        return;
      } catch (error) {
        if (!current()) return;
        if (videoUploadLimitErrorSchema.safeParse(error).success) {
          update({ status: "limit" });
          return;
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
          continue;
        }
        const transfer = error instanceof VideoTransferError ? error : undefined;
        reportClientError({
          // A transfer without an answer is the person's connection dropping.
          level: transfer && transfer.responseStatus === undefined ? "warn" : "error",
          area: "video",
          action: "upload_failed",
          stage,
          attempt: MAX_ATTEMPTS,
          status: transfer?.responseStatus,
          error,
        });
      }
    }
    update({ status: "paused" });
  }),
);

/**
 * Accepts a chosen video only after local preflight passes (issue #404):
 * duration, orientation-aware dimensions and encoded frame rate are inspected
 * before any draft state exists, so a refusal creates no server upload
 * record and never contacts the provider. The synchronous size/type checks
 * stay first — those refusals answer without waiting on metadata. The
 * verifier rides on the write call — production passes nothing and gets the
 * real preflight; tests substitute verdicts through that interface rather
 * than module mocks.
 */
export const selectVideoAtomFamily = atomFamily((scope: string) =>
  atom(
    null,
    async (
      get,
      set,
      file: File,
      verify: VideoVerifier = preflightVideo,
    ): Promise<VideoSelectionVerdict> => {
      if (file.size <= 0 || file.size > VIDEO_MAX_BYTES) return { accepted: false, reason: "size" };
      if (!VIDEO_INPUT_TYPES.some((type) => type === file.type)) {
        return { accepted: false, reason: "type" };
      }
      const isSameDraft = draftGuard(scope);
      const verdict = await verify(file);
      // Dropped, not refused: the composer that asked is gone.
      if (!isSameDraft()) return { accepted: true };
      if (!verdict.ok) return { accepted: false, reason: verdict.reason };
      const previous = get(videoDraftAtomFamily(scope));
      previous?.controller.abort();
      if (previous?.videoId) cancelSession(previous.videoId);
      set(videoDraftAtomFamily(scope), {
        selectionId: crypto.randomUUID(),
        file,
        videoId: null,
        bytes: 0,
        status: "uploading",
        controller: new AbortController(),
      });
      void set(resumeVideoUploadAtomFamily(scope));
      return { accepted: true };
    },
  ),
);

/** Publication already owns the video; clearing a successful draft must not cancel it. */
export function clearVideoDraft(scope: string, cancel = false): void {
  const draft = store.get(videoDraftAtomFamily(scope));
  draft?.controller.abort();
  store.set(videoDraftAtomFamily(scope), null);
  store.set(draftTokenAtomFamily(scope), Symbol());
  if (cancel && draft?.videoId) cancelSession(draft.videoId);
}

export function clearVideoUploadFamilies(): void {
  for (const scope of videoDraftAtomFamily.getParams()) {
    clearVideoDraft(scope);
    videoDraftAtomFamily.remove(scope);
  }
  for (const scope of resumeVideoUploadAtomFamily.getParams())
    resumeVideoUploadAtomFamily.remove(scope);
  for (const scope of selectVideoAtomFamily.getParams()) selectVideoAtomFamily.remove(scope);
  // A removed scope reads as a new draft, whether or not it ever held a video.
  for (const scope of draftTokenAtomFamily.getParams()) draftTokenAtomFamily.remove(scope);
}
