import { z } from "zod";
import {
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_IMAGE_MAX_COUNT,
  MESSAGE_VOICE_MAX_DURATION_MS,
} from "./constants.js";

/** The send fields oRPC and REST share; each adds its own `body` and file parsing. */
export const sendMessageFields = {
  recipientId: z.string().min(1).optional(),
  conversationId: z.uuid().optional(),
  // `.max` counts code points; the composer and oRPC count UTF-16 units.
  body: z
    .string()
    .trim()
    .max(MESSAGE_BODY_MAX_LENGTH)
    .refine((value) => value.length <= MESSAGE_BODY_MAX_LENGTH),
  images: z.array(z.instanceof(File)).max(MESSAGE_IMAGE_MAX_COUNT).default([]),
  voice: z.instanceof(File).optional(),
  voiceDurationMs: z
    .number()
    .int()
    .min(1)
    .max(MESSAGE_VOICE_MAX_DURATION_MS + 2000)
    .optional(),
  videoId: z.uuid().optional(),
};

/** The send shape both transports hand to `sendMessageWithMedia`. */
export interface SendMessageInput {
  recipientId?: string | undefined;
  conversationId?: string | undefined;
  body: string;
  images: File[];
  voice?: File | undefined;
  voiceDurationMs?: number | undefined;
  videoId?: string | undefined;
}

/** The cross-field rules of a send, with the sentences oRPC always answered. */
export function checkSendMessage(
  { recipientId, conversationId, body, images, voice, voiceDurationMs, videoId }: SendMessageInput,
  ctx: z.RefinementCtx,
) {
  if (!recipientId && !conversationId) {
    ctx.addIssue({ code: "custom", message: "Choose a conversation.", path: ["conversationId"] });
  }
  if (Number(images.length > 0) + Number(Boolean(voice)) + Number(Boolean(videoId)) > 1) {
    ctx.addIssue({
      code: "custom",
      message: "A message can contain one media kind.",
      path: ["images"],
    });
  }
  if (!body && images.length === 0 && !voice && !videoId) {
    ctx.addIssue({ code: "custom", message: "Write a message or attach media.", path: ["body"] });
  }
  if (voice && voiceDurationMs === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "A voice note needs its recorded duration.",
      path: ["voiceDurationMs"],
    });
  }
}
