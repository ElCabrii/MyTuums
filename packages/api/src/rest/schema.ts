import { z } from "zod";
import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { APP_ERROR_CODES } from "./codes.js";

export const isoDateTime = z.iso.datetime();
export const gameMentionsSchema = z.record(z.string(), z.string());

export const pageOf = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const restErrorCodeSchema = z.enum(APP_ERROR_CODES);
export const restErrorBodySchema = z.object({
  code: restErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export const restErrorSchema = z.object({ error: restErrorBodySchema });
export const clientTooOldErrorSchema = z.object({
  error: z.object({
    code: z.enum(["CLIENT_TOO_OLD"]),
    message: z.string(),
    details: z.object({
      platform: z.enum(["ios", "android", "desktop"]),
      minimum: z.string(),
    }),
  }),
});

export function jsonResponse<Schema extends z.ZodType>(schema: Schema, description: string) {
  return { content: { "application/json": { schema } }, description };
}

export function errorResponse(description: string) {
  return jsonResponse(restErrorSchema, description);
}

export const usernameParam = z.object({
  username: z.string().trim().min(USERNAME_MIN_LENGTH).max(USERNAME_MAX_LENGTH),
});
