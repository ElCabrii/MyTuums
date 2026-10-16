/**
 * Compact JWS signing over Web Crypto (no Node crypto, no dependency), for the
 * provider credentials this app mints at runtime: Sign in with Apple's client
 * secret (ES256), APNs provider tokens (ES256) and Google service-account
 * assertions for FCM (RS256). The same primitive `packages/api/src/web-push.ts`
 * uses for VAPID: ECDSA P-256 with SHA-256, whose IEEE P1363 signature is
 * exactly the JWS `ES256` encoding.
 */
export type JwtAlgorithm = "ES256" | "RS256";

/** A non-exportable Web Crypto signing key, in whichever runtime's typing. */
export type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface JwtHeader {
  alg: JwtAlgorithm;
  typ: "JWT";
  kid?: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** The DER bytes inside a PEM `PRIVATE KEY` block (PKCS #8, as Apple `.p8` files and Google service-account keys are). */
function pkcs8FromPem(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(body)) throw new Error("Expected a PKCS #8 PEM private key.");
  const binary = atob(body);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Imports a PKCS #8 PEM private key for signing with `algorithm`. Never exportable. */
export function importSigningKey(pem: string, algorithm: JwtAlgorithm): Promise<SigningKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8FromPem(pem),
    algorithm === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** A compact JWS over `claims`, with `alg` and the optional `kid` in its header. */
export async function signJwt(
  key: SigningKey,
  algorithm: JwtAlgorithm,
  claims: Record<string, string | number>,
  keyId?: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const header: JwtHeader = { alg: algorithm, typ: "JWT" };
  if (keyId !== undefined) header.kid = keyId;
  const signingInput = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign(
    algorithm === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" },
    key,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}
