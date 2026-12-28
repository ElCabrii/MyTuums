import { describe, expect, it } from "vitest";
import { useRedirectWhenSignedIn } from "@/hooks/use-redirect-when-signed-in";
import { useRequireHandle } from "@/hooks/use-require-handle";
import { renderWithProviders } from "@/test/render";

function GateProbe() {
  useRequireHandle();
  return null;
}

const NATIVE = "/native/authorize?client_id=ios&state=abc";

describe("useRequireHandle", () => {
  it.each([
    ["the page it was opening", NATIVE, { redirect: NATIVE }],
    // A native sign-in arrives through /login: that page is not the destination, its own is.
    [
      "what a sign-in page was carrying",
      `/login?redirect=${encodeURIComponent(NATIVE)}`,
      { redirect: NATIVE },
    ],
    ["nothing from a plain sign-in", "/login", {}],
    ["nothing unsafe", "/login?redirect=https%3A%2F%2Fevil.example%2F", {}],
    // The person ends on the new profile, as after any sign-in with no destination.
    ["nothing from home", "/", {}],
  ])(
    "holds an incomplete session at /welcome, taking along %s",
    async (_name, initialPath, search) => {
      const { router } = await renderWithProviders(<GateProbe />, {
        initialPath,
        signedInAs: { username: null, displayUsername: null },
      });

      expect(router.state.location.pathname).toBe("/welcome");
      expect(router.state.location.search).toEqual(search);
    },
  );

  // On /login both hooks answer the same new session, the page's own first: the
  // gate then runs with the router already on its way to /welcome.
  it("does not take /welcome itself along when the sign-in page went there first", async () => {
    function SignInPage() {
      useRedirectWhenSignedIn(NATIVE);
      return null;
    }
    function Root() {
      useRequireHandle();
      return <SignInPage />;
    }
    const { router } = await renderWithProviders(<Root />, {
      initialPath: `/login?redirect=${encodeURIComponent(NATIVE)}`,
      signedInAs: { dateOfBirth: null },
    });

    expect(router.state.location.pathname).toBe("/welcome");
    expect(router.state.location.search).toEqual({ redirect: NATIVE });
  });

  it("leaves the address of /welcome and the legal pages alone", async () => {
    for (const path of ["/welcome?redirect=%2Fdiscover", "/terms"]) {
      const { router, unmount } = await renderWithProviders(<GateProbe />, {
        initialPath: path,
        signedInAs: { username: null, displayUsername: null },
      });
      expect(router.state.location.href).toBe(path);
      unmount();
    }
  });
});
