import { act, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { authErrorAtom } from "@/atoms/auth";
import { useOneTap } from "@/hooks/use-one-tap";
import { installTestAuthClient } from "@/lib/auth-client";
import { stampReturningVisitor } from "@/lib/returning-visitor";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";

function OneTapProbe() {
  useOneTap();
  return null;
}

// Better Auth's real plugin runs here; Google's script and the network are fakes.
// One test: a document prompts once, and its answer can come at any later moment.
it("acts on a refusal only while the person is still signing in (issue #577)", async () => {
  const answer = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", answer);
  const initialize =
    vi.fn<(options: { callback: (answer: { credential: string }) => Promise<void> }) => void>();
  Object.assign(window, {
    googleScriptInitialized: true,
    google: { accounts: { id: { initialize, prompt: vi.fn() } } },
  });
  installTestAuthClient({ shouldOfferOneTap: true });
  stampReturningVisitor();

  const { router, store } = await renderWithProviders(<OneTapProbe />, { initialPath: "/login" });
  await waitFor(() => expect(initialize).toHaveBeenCalledOnce());

  /** Picks an account, and settles once the page has handled the server's refusal. */
  const refuse = (status: number, body: { code?: string; message?: string }) =>
    act(async () => {
      answer.mockResolvedValueOnce(Response.json(body, { status }));
      await initialize.mock.lastCall?.[0].callback({ credential: "token" });
    });
  const refuseBothWays = async () => {
    await refuse(401, { message: "account not linked" });
    await refuse(403, { code: "BANNED_USER" });
  };

  await act(() => router.navigate({ to: "/register" }));
  await refuseBothWays();
  expect(router.state.location.pathname).toBe("/register");
  expect(store.get(authErrorAtom)).toBeNull();

  // Back on the page with the same prompt still open. The rate limiter sends no code.
  await act(() => router.navigate({ to: "/login" }));
  await refuse(429, { message: "Too many requests. Please try again later." });
  expect(store.get(authErrorAtom)).toBe(m.api_error_too_fast());

  store.set(authErrorAtom, null);
  act(() => setTestSession(signedInSession()));
  await refuseBothWays();
  expect(router.state.location.pathname).toBe("/login");
  expect(store.get(authErrorAtom)).toBeNull();
  expect(answer).toHaveBeenCalledTimes(5);
});
