import { describe, expect, it } from "vitest";
import { act } from "@testing-library/react";

import { renderWithProviders } from "@/test/render";
import { useRedirectWhenSignedIn } from "@/hooks/use-redirect-when-signed-in";

/**
 * `useRedirectWhenSignedIn` is the whole post-sign-in/sign-up redirect. The
 * `?redirect=` param the signed-in gate set is honoured only for a *complete*
 * session (handle + date of birth); an incomplete one takes it to /welcome.
 * Probed through a component, exactly like the gate test.
 */
function RedirectProbe({ redirect }: { redirect?: string | null }) {
  useRedirectWhenSignedIn(redirect);
  return null;
}

describe("useRedirectWhenSignedIn", () => {
  it("sends a complete session to the sanitized redirect target, search and all", async () => {
    const { router } = await renderWithProviders(
      <RedirectProbe redirect="/discover?tab=following" />,
      { signedInAs: true },
    );

    expect(router.state.location.pathname).toBe("/discover");
    expect(router.state.location.searchStr).toContain("tab=following");
  });

  it("falls back to the profile when the redirect is one of the auth pages", async () => {
    const { router } = await renderWithProviders(<RedirectProbe redirect="/login" />, {
      signedInAs: true,
    });

    expect(router.state.location.pathname).toBe("/@alexmercer");
  });

  it("falls back to the profile when there is no redirect at all", async () => {
    const { router } = await renderWithProviders(<RedirectProbe />, { signedInAs: true });

    expect(router.state.location.pathname).toBe("/@alexmercer");
  });

  it.each([
    ["a date of birth", "/discover", { dateOfBirth: null }, { redirect: "/discover" }],
    ["a handle", "/discover", { username: null, displayUsername: null }, { redirect: "/discover" }],
    ["a handle", "https://evil.example/", { username: null, displayUsername: null }, {}],
    ["a handle", "/", { username: null, displayUsername: null }, {}],
  ])(
    "sends a session without %s to /welcome, taking %s along only when it is worth keeping",
    async (_missing, redirect, signedInAs, search) => {
      const { router } = await renderWithProviders(<RedirectProbe redirect={redirect} />, {
        signedInAs,
      });

      // `/welcome` is not in the stub route tree, so the navigation resolves
      // asynchronously through the unmatched-match path — flush it before
      // asserting (the registered-route cases above commit synchronously).
      await act(async () => {
        await Promise.resolve();
      });

      expect(router.state.location.pathname).toBe("/welcome");
      expect(router.state.location.search).toEqual(search);
    },
  );

  it("does nothing for a signed-out visitor", async () => {
    const { router } = await renderWithProviders(<RedirectProbe redirect="/discover" />, {
      initialPath: "/login",
      signedInAs: false,
    });

    expect(router.state.location.pathname).toBe("/login");
  });

  /**
   * Navigating to the path the hook is already standing on would remount the
   * route — and the `/welcome` page resets its drafts on unmount
   * (`resetHandleClaimAtom`), discarding a handle the person has typed. The
   * E2E suite caught this as a lost fill: the input reverted to empty, the
   * native `required` validation swallowed the submit, and the claim never
   * ran. The self-navigation is a no-op by construction, so it is skipped.
   */
  describe("already on /welcome", () => {
    it("does not re-navigate a handle-less session that is already on /welcome", async () => {
      const { router } = await renderWithProviders(<RedirectProbe />, {
        initialPath: "/welcome",
        signedInAs: { username: null, displayUsername: null },
      });

      expect(router.state.location.pathname).toBe("/welcome");
    });

    it("still sends a complete session away to its profile — only the self-navigation is skipped", async () => {
      const { router } = await renderWithProviders(<RedirectProbe />, {
        initialPath: "/welcome",
        signedInAs: true,
      });

      expect(router.state.location.pathname).toBe("/@alexmercer");
    });
  });
});
