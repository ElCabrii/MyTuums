import type { z } from "zod";

/** SHA-256 in unpadded base64url is always 43 ASCII characters. */
const SIGNATURE_LENGTH = 43;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Unpadded base64url. The one encoder, kept here because this module loads
 * nothing but zod's types: `native-auth.ts` would bring Better Auth into
 * whatever imports it.
 */
export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** Capabilities have one textual representation, including unused padding bits. */
function decode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL_RE.test(value)) return null;
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
      char.charCodeAt(0),
    );
    return base64Url(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * HMAC-SHA256 capabilities use Web Crypto verification, which compares in
 * constant time, and the format base64url(payload).base64url(signature). The
 * entrypoint supplies its secret explicitly; importing this module never reads
 * environment variables. `schema` must pin a `purpose` no other token has: one
 * secret signs several kinds of token, and that alone keeps them apart. The
 * caller checks the expiry.
 */
export function createTokenSigner<Payload>(
  secret: string,
  { name, maxLength, schema }: { name: string; maxLength: number; schema: z.ZodType<Payload> },
) {
  if (secret.trim().length < 32)
    throw new Error(`${name} signing requires a secret of at least 32 characters.`);
  const encoder = new TextEncoder();
  // Import inside the first request, since Workers disallow top-level async I/O.
  let key: ReturnType<typeof crypto.subtle.importKey> | undefined;
  function signingKey() {
    key ??= crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    return key;
  }

  async function sign(payload: Payload): Promise<string> {
    const json = JSON.stringify(schema.parse(payload));
    if (json.length > maxLength) throw new Error(`${name} token is too large.`);
    const body = base64Url(encoder.encode(json));
    if (body.length + 1 + SIGNATURE_LENGTH > maxLength)
      throw new Error(`${name} token is too large.`);
    const signature = await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(body));
    return `${body}.${base64Url(new Uint8Array(signature))}`;
  }

  /** The signed payload, or null for anything this secret did not sign with this schema. */
  async function open(raw: string): Promise<Payload | null> {
    // Bound allocation and cryptographic work even outside the route schema.
    if (raw.length === 0 || raw.length > maxLength) return null;
    const dot = raw.lastIndexOf(".");
    if (dot <= 0) return null;
    const body = raw.slice(0, dot);
    const encodedSignature = raw.slice(dot + 1);
    if (encodedSignature.length !== SIGNATURE_LENGTH) return null;
    const provided = decode(encodedSignature);
    const bytes = decode(body);
    if (!provided || !bytes) return null;
    if (!(await crypto.subtle.verify("HMAC", await signingKey(), provided, encoder.encode(body))))
      return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
      );
    } catch {
      return null;
    }
    const result = schema.safeParse(parsed);
    return result.success ? result.data : null;
  }
  return { sign, open };
}
