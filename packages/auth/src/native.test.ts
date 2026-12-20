import { describe, expect, it } from "vitest";
import {
  NATIVE_DEVICE_NAME_MAX_LENGTH,
  type NativeAuthorizationInput,
  isAllowedNativeRedirect,
  nativeRedirectUrl,
  parseNativeAuthorization,
} from "./native.js";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const APP_REDIRECT = "mytuums://auth/callback";

const request = (overrides: NativeAuthorizationInput = {}) => ({
  platform: "ios",
  redirect_uri: APP_REDIRECT,
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  state: "abc123",
  ...overrides,
});

describe("isAllowedNativeRedirect", () => {
  it.each([
    ["ios", APP_REDIRECT],
    ["android", APP_REDIRECT],
    ["desktop", "http://127.0.0.1:51234/callback"],
    ["desktop", "http://127.0.0.1:1/"],
    ["desktop", "http://127.0.0.1:65535"],
    ["desktop", "http://[::1]:8080/auth/callback"],
  ])("accepts %s %s", (platform, uri) => {
    expect(isAllowedNativeRedirect(platform, uri)).toBe(true);
  });

  it.each([
    // Hosts that merely start with, or contain, a loopback address.
    "http://127.0.0.1.evil.com:8080/callback",
    "http://127.0.0.1@evil.com:8080/callback",
    "http://evil.com@127.0.0.1:8080/callback",
    "http://user:pass@127.0.0.1:8080/callback",
    "http://127.0.0.1:8080@evil.com/callback",
    "http://evil.com/127.0.0.1:8080/callback",
    // RFC 8252 section 8.3: `localhost` may resolve to a non-loopback address.
    "http://localhost:8080/callback",
    // Other loopback addresses, other schemes, no port, port 0 or too large.
    "http://127.0.0.2:8080/callback",
    "https://127.0.0.1:8080/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:0/callback",
    "http://127.0.0.1:65536/callback",
    "http://127.0.0.1:080/callback",
    "http://[::1]/callback",
    "http://[::2]:8080/callback",
    // Anything beyond host, port and a plain path.
    "http://127.0.0.1:8080/callback?x=1",
    "http://127.0.0.1:8080/callback#frag",
    "http://127.0.0.1:8080/../evil",
    "http://127.0.0.1:8080//evil.com",
    "http://127.0.0.1:8080/call back",
    "http://127.0.0.1:8080/%2e%2e/evil",
    "http://127.0.0.1:8080/\\evil",
    ` http://127.0.0.1:8080/callback`,
    `http://127.0.0.1:8080/${"a".repeat(200)}`,
    "http://127.0.0.1:8080/callback\n",
    // The mobile custom scheme is not a desktop loopback and vice versa.
    APP_REDIRECT,
  ])("refuses %j for desktop", (uri) => {
    expect(isAllowedNativeRedirect("desktop", uri)).toBe(false);
  });

  it.each([
    "mytuums://auth/callback?x=1",
    "mytuums://auth/callback#x",
    "mytuums://auth/callback/",
    "mytuums://auth/other",
    "mytuums://evil/callback",
    "MYTUUMS://auth/callback",
    "mytuums:auth/callback",
    "mytuums://user@auth/callback",
    "myapp://auth/callback",
    "javascript:alert(1)",
    "https://mytuums.com/auth/callback",
    "http://127.0.0.1:8080/callback",
    "",
  ])("refuses %j for ios and android", (uri) => {
    expect(isAllowedNativeRedirect("ios", uri)).toBe(false);
    expect(isAllowedNativeRedirect("android", uri)).toBe(false);
  });

  it("refuses an unknown platform", () => {
    expect(isAllowedNativeRedirect("web", APP_REDIRECT)).toBe(false);
  });
});

describe("parseNativeAuthorization", () => {
  it("accepts a complete request", () => {
    expect(parseNativeAuthorization(request({ device_name: "Pixel 9" }))).toEqual({
      ok: true,
      value: {
        platform: "ios",
        redirectUri: APP_REDIRECT,
        codeChallenge: CHALLENGE,
        state: "abc123",
        deviceName: "Pixel 9",
      },
    });
  });

  it("treats a missing or blank device name as absent and trims it", () => {
    for (const device_name of [undefined, "", "   "]) {
      expect(parseNativeAuthorization(request({ device_name }))).toMatchObject({
        ok: true,
        value: { deviceName: null },
      });
    }
    expect(parseNativeAuthorization(request({ device_name: "  Gab's iPhone " }))).toMatchObject({
      value: { deviceName: "Gab's iPhone" },
    });
  });

  it.each([
    ["a missing platform", { platform: undefined }],
    ["an unknown platform", { platform: "web" }],
    ["a missing redirect_uri", { redirect_uri: undefined }],
    ["a redirect outside the allow-list", { redirect_uri: "https://evil.example/cb" }],
    ["a desktop redirect on ios", { redirect_uri: "http://127.0.0.1:80/cb" }],
    ["a missing challenge", { code_challenge: undefined }],
    ["a short challenge", { code_challenge: "abc" }],
    ["a padded challenge", { code_challenge: `${CHALLENGE.slice(0, 42)}=` }],
    ["the plain method", { code_challenge_method: "plain" }],
    ["a missing method", { code_challenge_method: undefined }],
    ["a missing state", { state: undefined }],
    ["an empty state", { state: "" }],
    ["a long state", { state: "s".repeat(257) }],
    ["a state with a space", { state: "a b" }],
    [
      "a device name over the bound",
      { device_name: "d".repeat(NATIVE_DEVICE_NAME_MAX_LENGTH + 1) },
    ],
    ["a device name with a control character", { device_name: "evil\u0000name" }],
    ["a device name with a bidi override", { device_name: "name‮txt" }],
    ["a device name with a URL", { device_name: "https://evil.example/login" }],
  ])("refuses %s", (_label, overrides) => {
    expect(parseNativeAuthorization(request(overrides)).ok).toBe(false);
  });

  it("measures the device name in characters, not UTF-16 units", () => {
    const name = "😀".repeat(NATIVE_DEVICE_NAME_MAX_LENGTH);
    expect(parseNativeAuthorization(request({ device_name: name })).ok).toBe(true);
  });
});

describe("nativeRedirectUrl", () => {
  it("appends parameters, encoding them", () => {
    expect(nativeRedirectUrl(APP_REDIRECT, { code: "c", state: "a&b=c" })).toBe(
      "mytuums://auth/callback?code=c&state=a%26b%3Dc",
    );
    expect(
      nativeRedirectUrl("http://127.0.0.1:8080/cb", { error: "access_denied", state: "s" }),
    ).toBe("http://127.0.0.1:8080/cb?error=access_denied&state=s");
  });
});
