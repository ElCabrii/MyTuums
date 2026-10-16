import { describe, expect, it } from "vitest";
import {
  APPLE_CLIENT_SECRET_LIFETIME_SECONDS,
  appleClientSecret,
  revokeAppleToken,
} from "./apple.js";

/** A throwaway P-256 key in the PKCS #8 PEM form Apple's `.p8` downloads use. */
async function p8Key() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const body = btoa(String.fromCharCode(...der));
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${body.replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----`,
    publicKey: pair.publicKey,
  };
}

function decodeSegment(segment: string): string {
  return atob(segment.replaceAll("-", "+").replaceAll("_", "/"));
}

function bytes(segment: string): Uint8Array<ArrayBuffer> {
  const binary = atob(segment.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

const credentials = {
  clientId: "com.mytuums.web",
  teamId: "ABCDE12345",
  keyId: "KEY1234567",
};

describe("appleClientSecret", () => {
  it("is an ES256 JWT Apple can verify, valid for less than six months", async () => {
    const key = await p8Key();
    const now = Date.UTC(2026, 9, 16);
    const secret = await appleClientSecret({ ...credentials, privateKey: key.pem }, now);
    const [header, claims, signature] = secret.split(".");

    expect(JSON.parse(decodeSegment(header))).toEqual({
      alg: "ES256",
      typ: "JWT",
      kid: "KEY1234567",
    });
    expect(JSON.parse(decodeSegment(claims))).toEqual({
      iss: "ABCDE12345",
      sub: "com.mytuums.web",
      aud: "https://appleid.apple.com",
      iat: now / 1000,
      exp: now / 1000 + APPLE_CLIENT_SECRET_LIFETIME_SECONDS,
    });
    expect(APPLE_CLIENT_SECRET_LIFETIME_SECONDS).toBeLessThan(15_777_000);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key.publicKey,
        bytes(signature),
        new TextEncoder().encode(`${header}.${claims}`),
      ),
    ).toBe(true);
  });
});

describe("revokeAppleToken", () => {
  it("posts the token and the minted secret to Apple's revocation endpoint", async () => {
    const requests: { url: string; body: string }[] = [];
    const transport: typeof fetch = async (url, init) => {
      const request = new Request(url, init);
      requests.push({ url: request.url, body: await request.text() });
      return new Response(null, { status: 200 });
    };

    const revoked = await revokeAppleToken(
      credentials,
      "minted.secret.jwt",
      { value: "refresh-token", kind: "refresh_token" },
      transport,
    );

    expect(revoked).toBe(true);
    expect(requests[0]?.url).toBe("https://appleid.apple.com/auth/revoke");
    expect(Object.fromEntries(new URLSearchParams(requests[0]?.body))).toEqual({
      client_id: "com.mytuums.web",
      client_secret: "minted.secret.jwt",
      token: "refresh-token",
      token_type_hint: "refresh_token",
    });
  });

  it("reports failure instead of throwing, so a deletion is never blocked", async () => {
    const failing: typeof fetch = () => Promise.reject(new Error("network down"));
    expect(
      await revokeAppleToken(credentials, "s", { value: "t", kind: "access_token" }, failing),
    ).toBe(false);
  });
});
