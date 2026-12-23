import { describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { useSignOut } from "@/hooks/use-sign-out";
import { setTestSignedOut } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";
import { authErrorAtom } from "@/atoms/auth";
import { authClient } from "@/lib/auth-client";
import { resetMonitoringStateForTesting, setMonitoringAdapterForTesting } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";

/**
 * `useSignOut` owns the post-sign-out destination, and the invariant that
 * matters is a deferral: it awaits `signOutAtom`, which awaits
 * `waitForSignedOut()` (apps/web/src/lib/session-sync.ts) — the session store
 * actually emptying — before resolving, and only then navigates to /login.
 *
 * Navigating the moment BetterAuth's `/sign-out` call resolves would race the
 * cache/family teardown in `clearViewerState` and leave stale viewer-owned rows
 * behind on /login. This was the behaviour the `SignOutSection` test pinned
 * before that section was removed from the settings page (issue #217). The
 * section is back (issue #282), but the assertion stays here, against the hook
 * directly: the contract is the hook's, and the section's own test pins only
 * its composition — restating it per surface would prove nothing new.
 */
function SignOutButton({ keepDraft }: { keepDraft?: boolean }) {
  const signOut = useSignOut({ keepDraft });
  return (
    <button type="button" onClick={() => void signOut()}>
      {m.auth_sign_out()}
    </button>
  );
}

describe("useSignOut", () => {
  it("stays on the page until the session is actually signed out, then lands on /login", async () => {
    let release!: () => void;
    vi.mocked(authClient.signOut).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ data: {}, error: null });
        }),
    );
    const { router } = await renderWithProviders(<SignOutButton />, {
      initialPath: "/settings/account",
      signedInAs: true,
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.auth_sign_out() }));

    // `/sign-out` has not resolved yet — still on the page.
    expect(router.state.location.pathname).toBe("/settings/account");

    act(() => {
      release();
    });
    // `signOut` resolved but the store is still signed-in: `waitForSignedOut`
    // is still waiting, so navigation must not have happened yet.
    expect(router.state.location.pathname).toBe("/settings/account");

    act(() => {
      setTestSignedOut();
    });
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  });

  it.each([
    ["erases the saved post draft", undefined, null],
    ["keeps it for someone on their way back in (password reset)", true, "Alex's"],
  ])("%s", async (_name, keepDraft, expected) => {
    localStorage.setItem(
      "my-tuums.composer-draft",
      JSON.stringify({ ownerId: "test-viewer", text: "Alex's" }),
    );
    const { router } = await renderWithProviders(<SignOutButton keepDraft={keepDraft} />, {
      initialPath: "/settings/account",
      signedInAs: true,
    });
    await userEvent.setup().click(screen.getByRole("button", { name: m.auth_sign_out() }));
    act(() => setTestSignedOut());
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    // The erase loads the composer module on demand; so does this read of it.
    await import("@/atoms/composer");
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    const saved = localStorage.getItem("my-tuums.composer-draft");
    if (expected === null) expect(saved).toBeNull();
    else expect(saved).toContain(expected);
    localStorage.clear();
  });

  // Pinned here since the profile page dropped its own sign-out button
  // (issue #282): the catch branch is the hook's single error path, shared
  // by every surface, so it is proven once against the hook rather than
  // per consumer.
  it("stays on the page, reports, and surfaces the shared auth error when sign-out rejects", async () => {
    const report = vi.fn();
    setMonitoringAdapterForTesting(report);
    vi.mocked(authClient.signOut).mockRejectedValueOnce(new Error("network down"));

    const store = createStore();
    const { router } = await renderWithProviders(<SignOutButton />, {
      store,
      initialPath: "/settings/account",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.auth_sign_out() }));

    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ area: "auth", action: "sign_out_failed" }),
      ),
    );
    expect(router.state.location.pathname).toBe("/settings/account");
    expect(store.get(authErrorAtom)).toBe(m.common_something_went_wrong());
    setMonitoringAdapterForTesting(null);
  });

  // Better Auth's client resolves a refused request as `{ error }` instead of
  // rejecting, so without a check the person would be sent to /login (and the
  // caches wiped) while the server still holds their session.
  it("stays signed in, keeps the caches and surfaces the error when the server refuses the sign-out", async () => {
    vi.mocked(authClient.signOut).mockResolvedValueOnce({
      data: null,
      error: { status: 500, statusText: "Internal Server Error", message: "boom" },
    });

    const store = createStore();
    const { router, queryClient } = await renderWithProviders(<SignOutButton />, {
      store,
      initialPath: "/settings/account",
      signedInAs: true,
    });
    queryClient.setQueryData(["viewer-owned"], "still here");

    await userEvent.setup().click(screen.getByRole("button", { name: m.auth_sign_out() }));

    await waitFor(() => expect(store.get(authErrorAtom)).toBe(m.common_something_went_wrong()));
    expect(router.state.location.pathname).toBe("/settings/account");
    expect(queryClient.getQueryData(["viewer-owned"])).toBe("still here");
  });

  it("does not report a sign-out refused by planned maintenance, only an unplanned 503", async () => {
    const report = vi.fn();
    resetMonitoringStateForTesting();
    setMonitoringAdapterForTesting(report);
    const store = createStore();
    await renderWithProviders(<SignOutButton />, {
      store,
      initialPath: "/settings/account",
      signedInAs: true,
    });
    const refuse = async (body: { message: string; error?: string; reason?: string }) => {
      vi.mocked(authClient.signOut).mockResolvedValueOnce({
        data: null,
        error: { ...body, status: 503, statusText: "Service Unavailable" },
      });
      store.set(authErrorAtom, null);
      await userEvent.setup().click(screen.getByRole("button", { name: m.auth_sign_out() }));
      await waitFor(() => expect(store.get(authErrorAtom)).toBe(m.common_something_went_wrong()));
    };

    await refuse({ error: "maintenance", reason: "writes-blocked", message: "Back soon." });
    expect(report).not.toHaveBeenCalled();
    await refuse({ message: "Service unavailable" });
    expect(report).toHaveBeenCalledTimes(1);
    setMonitoringAdapterForTesting(null);
  });
});
