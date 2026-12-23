import { isSafeRelease, isSafeRequestId, looksOpaque } from "./opaque.js";
import { sanitizeRoutePath } from "./route.js";

/** The contract of `POST /monitoring`, the browser's own error beacon. */
export const CLIENT_ERROR_MAX_BYTES = 4096;

export const CLIENT_ERROR_AREAS = [
  "react",
  "router",
  "api",
  "query",
  "auth",
  "ui",
  "messages",
  "video",
  "media",
  "push",
  "sw",
] as const;
export const CLIENT_ERROR_LEVELS = ["error", "warn"] as const;

export type ClientErrorArea = (typeof CLIENT_ERROR_AREAS)[number];
export type ClientErrorLevel = (typeof CLIENT_ERROR_LEVELS)[number];

/** Fixed names and small numbers only: never a message, a URL or anything a person typed. */
export interface ClientErrorPayload {
  level: ClientErrorLevel;
  area: ClientErrorArea;
  action: string;
  route?: string;
  errorClass?: string;
  status?: number;
  code?: string;
  requestId?: string;
  release?: string;
  stage?: string;
  attempt?: number;
  /** A fixed library code such as hls.js's "bufferStalledError". */
  detailCode?: string;
}

/** A payload rebuilt by `parseClientErrorPayload`: `route` is a template. */
export type SanitizedClientErrorPayload = ClientErrorPayload;

export type ClientErrorResult =
  | { ok: true; payload: SanitizedClientErrorPayload }
  | { ok: false; reason: "too-large" | "invalid-json" | "invalid-payload" };

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const isSlug = (text: string) => /^[a-z0-9_.-]{1,64}$/.test(text) && !looksOpaque(text);
const isIdentifier = (text: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(text) && !looksOpaque(text);

/** Thrown inside the parser only; it becomes "invalid-payload". */
class InvalidField extends Error {}

function optionalText(
  value: JsonValue | undefined,
  isSafe: (text: string) => boolean,
): string | undefined {
  if (value === undefined) return undefined;
  const text = value instanceof Object ? "" : String(value);
  if (value !== text || !isSafe(text)) throw new InvalidField();
  return text;
}

function optionalInteger(
  value: JsonValue | undefined,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (value !== number || !Number.isInteger(number) || number < min || number > max) {
    throw new InvalidField();
  }
  return number;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new InvalidField();
  return value;
}

function rebuild(body: JsonValue): SanitizedClientErrorPayload {
  if (!(body instanceof Object) || Array.isArray(body)) throw new InvalidField();
  const route = optionalText(body.route, () => true);
  const payload: SanitizedClientErrorPayload = {
    level: required(CLIENT_ERROR_LEVELS.find((level) => level === body.level)),
    area: required(CLIENT_ERROR_AREAS.find((area) => area === body.area)),
    action: required(optionalText(body.action, isSlug)),
    route: route === undefined ? undefined : sanitizeRoutePath(route),
    errorClass: optionalText(body.errorClass, isIdentifier),
    status: optionalInteger(body.status, 100, 599),
    code: optionalText(body.code, isIdentifier),
    requestId: optionalText(body.requestId, isSafeRequestId),
    release: optionalText(body.release, isSafeRelease),
    stage: optionalText(body.stage, isSlug),
    attempt: optionalInteger(body.attempt, 0, 100),
    detailCode: optionalText(body.detailCode, isIdentifier),
  };
  return payload;
}

/** Untrusted bytes to an allowlisted payload. Unknown fields are dropped; a bad known one refuses it all. */
export function parseClientErrorPayload(
  body: Uint8Array,
  maxBytes: number = CLIENT_ERROR_MAX_BYTES,
): ClientErrorResult {
  if (body.byteLength > maxBytes) return { ok: false, reason: "too-large" };
  let json: JsonValue;
  try {
    // SAFETY: JSON.parse returns only JSON values; `rebuild` checks every field it reads.
    json = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
    ) as JsonValue;
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  try {
    return { ok: true, payload: rebuild(json) };
  } catch {
    return { ok: false, reason: "invalid-payload" };
  }
}
