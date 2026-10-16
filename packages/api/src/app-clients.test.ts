import { describe, expect, it } from "vitest";
import { isAllowedRedirectUri } from "./app-clients.js";

const production = "https://mytuums.com";
const preview = "https://preview.mytuums.com";

describe("isAllowedRedirectUri", () => {
  it("accepts only the exact https callbacks on the environment's own origin for mobile apps", () => {
    expect(
      isAllowedRedirectUri(
        production,
        "mytuums-android",
        "https://mytuums.com/app/callback/android",
      ),
    ).toBe(true);
    expect(
      isAllowedRedirectUri(production, "mytuums-ios", "https://mytuums.com/app/callback/ios"),
    ).toBe(true);
    for (const uri of [
      "https://mytuums.com/app/callback/ios", // another platform's callback
      "https://mytuums.com/app/callback/android/", // not exact
      "https://mytuums.com/app/callback/android?next=/", // extra query
      "https://preview.mytuums.com/app/callback/android", // another environment
      "https://mytuums.com.attacker.example/app/callback/android",
      "http://mytuums.com/app/callback/android",
    ])
      expect(isAllowedRedirectUri(production, "mytuums-android", uri), uri).toBe(false);
  });

  it("allows the debug builds' private-use scheme outside production only", () => {
    const debug = "com.mytuums.app.debug:/oauth/callback/android";
    expect(isAllowedRedirectUri(preview, "mytuums-android", debug)).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:5173", "mytuums-android", debug)).toBe(true);
    expect(isAllowedRedirectUri(production, "mytuums-android", debug)).toBe(false);
  });

  it("accepts the desktop loopback callback on any unprivileged port, and nothing else", () => {
    for (const uri of [
      "http://127.0.0.1:49152/oauth/callback",
      "http://127.0.0.1:1024/oauth/callback",
      "http://[::1]:65535/oauth/callback",
    ])
      expect(isAllowedRedirectUri(production, "mytuums-desktop", uri), uri).toBe(true);
    for (const uri of [
      "http://localhost:49152/oauth/callback", // a name can resolve elsewhere (RFC 8252 §8.3)
      "http://127.0.0.1/oauth/callback", // no port
      "http://127.0.0.1:80/oauth/callback", // privileged port
      "http://127.0.0.1:49152/other",
      "http://127.0.0.1:49152/oauth/callback?x=1",
      "http://user@127.0.0.1:49152/oauth/callback",
      "https://127.0.0.1:49152/oauth/callback",
      "http://127.0.0.2:49152/oauth/callback",
      "http://127.0.0.1:49152/oauth/callback#fragment",
    ])
      expect(isAllowedRedirectUri(production, "mytuums-desktop", uri), uri).toBe(false);
  });
});
