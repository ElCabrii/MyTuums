import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { z } from "zod";
import { queryClientAtom } from "jotai-tanstack-query";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { browserPushAtom, toggleBrowserPushAtom } from "@/atoms/browser-push";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient } from "@/test/factories";

const PUBLIC_KEY = "AQID";
const conflict = () => new RestApiError(409, { code: "CONFLICT", message: "Taken." });
const save = vi.fn<(body: string) => Promise<object>>();

/** A browser that kept the subscription of a login whose cookie is gone; each new one gets the next endpoint. */
function installBrowser() {
  let count = 1;
  const make = () => {
    const endpoint = `https://push.test/${String(count++)}`;
    const unsubscribe = vi.fn(() => {
      current = null;
      return Promise.resolve(true);
    });
    return {
      endpoint,
      options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
      unsubscribe,
    };
  };
  const kept = make();
  let current: ReturnType<typeof make> | null = kept;
  const pushManager = {
    getSubscription: () => Promise.resolve(current),
    subscribe: vi.fn(() => Promise.resolve((current ??= make()))),
  };
  const registration = { active: {}, update: () => Promise.resolve(), pushManager };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: () => Promise.resolve("granted"),
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: () => Promise.resolve(registration) },
  });
  return { kept, pushManager };
}

async function turnOn() {
  const store = createStore();
  store.set(queryClientAtom, createTestQueryClient());
  setTestSession(signedInSession());
  store.sub(browserPushAtom, () => {});
  store.sub(toggleBrowserPushAtom, () => {});
  await vi.waitFor(() => expect(store.get(browserPushAtom).data?.publicKey).toBe(PUBLIC_KEY));
  return store.get(toggleBrowserPushAtom).mutateAsync(true);
}
const savedEndpoints = () =>
  save.mock.calls.map(
    ([body]) => z.object({ endpoint: z.string() }).parse(JSON.parse(body)).endpoint,
  );

beforeEach(() => {
  save.mockReset();
  installTestRestFetch((_url: string, init?: RequestInit) =>
    init?.method === "PUT"
      ? save(z.string().parse(init.body))
      : Promise.resolve({ publicKey: PUBLIC_KEY, endpoint: null }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("turning browser push on", () => {
  it("replaces an endpoint that an earlier login still holds, and saves the new one", async () => {
    const { kept, pushManager } = installBrowser();
    save.mockRejectedValueOnce(conflict()).mockResolvedValue({ enabled: true });

    await turnOn();

    expect(kept.unsubscribe).toHaveBeenCalledOnce();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect(savedEndpoints()).toEqual(["https://push.test/1", "https://push.test/2"]);
  });

  it("reports a second conflict instead of trying again", async () => {
    const { pushManager } = installBrowser();
    save.mockImplementation(() => Promise.reject(conflict()));

    await expect(turnOn()).rejects.toMatchObject({ status: 409 });
    expect(save).toHaveBeenCalledTimes(2);
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
  });

  it("keeps the subscription when saving fails for any other reason", async () => {
    const { kept } = installBrowser();
    save.mockRejectedValue(
      new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "Paused." }),
    );

    await expect(turnOn()).rejects.toMatchObject({ status: 503 });
    expect(save).toHaveBeenCalledOnce();
    expect(kept.unsubscribe).not.toHaveBeenCalled();
  });
});
