import { beforeEach, expect, it, vi } from "vitest";
import { stampReturningVisitor } from "@/lib/returning-visitor";

interface PromptMoment {
  isDismissedMoment: () => boolean;
  getDismissedReason: () => string;
}

/**
 * Issue #577: a refused One Tap sign-in used to leave the page as if nothing had
 * happened. Better Auth's real plugin runs here; Google's script and the network are fakes.
 */
const google = {
  initialize: vi.fn<(options: { callback: (answer: { credential: string }) => void }) => void>(),
  prompt: vi.fn<(listener: (moment: PromptMoment) => void) => void>(),
};
const pickAccount = () => google.initialize.mock.lastCall?.[0].callback({ credential: "token" });
const request = vi.fn<typeof fetch>();
const onRefused = vi.fn<(reason: string) => void>();

/** A fresh module each time: the prompt is offered once per document. */
async function prompt() {
  vi.resetModules();
  const { installTestAuthClient } = await import("@/lib/auth-client");
  installTestAuthClient({ shouldOfferOneTap: true });
  const { promptOneTap } = await import("@/lib/one-tap");
  promptOneTap(onRefused);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", request);
  Object.assign(window, { googleScriptInitialized: true, google: { accounts: { id: google } } });
  stampReturningVisitor();
});

it.each([
  ["code", { code: "BANNED_USER", message: "You have been banned." }, "BANNED_USER"],
  ["bare message", { message: "account not linked" }, "account not linked"],
])("reports a refused sign-in by its %s", async (_kind, body, reason) => {
  request.mockResolvedValue(Response.json(body, { status: 401 }));
  await prompt();
  await vi.waitFor(() => expect(google.prompt).toHaveBeenCalled());
  expect(onRefused).not.toHaveBeenCalled();

  pickAccount();
  await vi.waitFor(() => expect(onRefused.mock.calls).toEqual([[reason]]));
});

const dismiss = (reason: string) =>
  google.prompt.mock.lastCall?.[0]({
    isDismissedMoment: () => true,
    getDismissedReason: () => reason,
  });

// Google does not promise which of the two it calls first.
it.each([
  ["the account", [pickAccount, () => dismiss("credential_returned")]],
  ["the closed prompt", [() => dismiss("credential_returned"), pickAccount]],
])("reports a lost connection once when Google announces %s first", async (_first, moments) => {
  request.mockRejectedValue(new TypeError("Failed to fetch"));
  await prompt();
  await vi.waitFor(() => expect(google.prompt).toHaveBeenCalled());
  for (const moment of moments) {
    moment();
    await new Promise((resolve) => setTimeout(resolve));
  }
  expect(request).toHaveBeenCalledOnce();
  expect(onRefused.mock.calls).toEqual([[""]]);
});

it("says nothing when the person closes the prompt", async () => {
  await prompt();
  await vi.waitFor(() => expect(google.prompt).toHaveBeenCalled());
  dismiss("cancel_called");
  await new Promise((resolve) => setTimeout(resolve));
  expect(onRefused).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("says nothing when Google's script is blocked", async () => {
  Object.assign(window, { googleScriptInitialized: false });
  await prompt();
  document.head.querySelector("script")?.dispatchEvent(new Event("error"));
  await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
  expect(google.prompt).not.toHaveBeenCalled();
  expect(onRefused).not.toHaveBeenCalled();
});
