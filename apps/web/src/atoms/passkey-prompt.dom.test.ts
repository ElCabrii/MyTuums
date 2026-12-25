import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import { installTestAuthClient } from "@/lib/auth-client";
import { authErrorAtom, authPendingAtom, signInWithPasskeyAtom } from "@/atoms/auth";
import { addPasskeyAtom } from "@/atoms/passkey";
import { m } from "@/paraglide/messages.js";

/**
 * Through the real passkey client. The code it answers with comes from the
 * browser's WebAuthn error rather than from Better Auth's own list, so a mocked
 * client agreed with the app while the real one showed "Auth cancelled".
 */
const options = {
  challenge: "AAAA",
  rpId: "localhost",
  rp: { id: "localhost", name: "MyTuums" },
  user: { id: "AAAA", name: "alexmercer", displayName: "Alex" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
};

const client = createAuthClient({
  baseURL: "https://mytuums.test",
  plugins: [passkeyClient()],
  fetchOptions: { customFetchImpl: () => Promise.resolve(Response.json(options)) },
});

/** What the browser's prompt ends with. */
const prompt = vi.fn<() => Promise<never>>();

beforeEach(() => {
  vi.clearAllMocks();
  installTestAuthClient({
    authClient: {
      signIn: { passkey: () => client.signIn.passkey() },
      passkey: { addPasskey: () => client.passkey.addPasskey() },
    },
  });
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: prompt, create: prompt },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
});

const failWith = (name: string) =>
  prompt.mockRejectedValueOnce(new DOMException("The operation was not allowed.", name));

it("shows no error when the passkey prompt is closed while signing in", async () => {
  const store = createStore();
  failWith("NotAllowedError");

  await expect(store.set(signInWithPasskeyAtom)).resolves.toBe("failed");

  expect(prompt).toHaveBeenCalledOnce();
  expect(store.get(authErrorAtom)).toBeNull();
  expect(store.get(authPendingAtom)).toBe(false);
});

it("shows no error when the passkey prompt is closed while adding one", async () => {
  const store = createStore();
  failWith("NotAllowedError");

  await expect(store.set(addPasskeyAtom, "Desk key")).resolves.toBe(false);

  expect(prompt).toHaveBeenCalledOnce();
  expect(store.get(authErrorAtom)).toBeNull();
});

it("says so when the device already has a passkey for the account", async () => {
  const store = createStore();
  failWith("InvalidStateError");

  await store.set(addPasskeyAtom, "Desk key");

  expect(store.get(authErrorAtom)).toBe(m.passkey_already_added());
});

it("shows a translated error when the browser refuses for another reason", async () => {
  const store = createStore();
  failWith("UnknownError");

  await store.set(signInWithPasskeyAtom);

  expect(store.get(authErrorAtom)).toBe(m.common_something_went_wrong());
});
