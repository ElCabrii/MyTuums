import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authClient } from "@/lib/auth-client";
import { WelcomePage } from "@/routes/welcome";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("WelcomePage completion gate", () => {
  it("renders no form for a session that is already complete", async () => {
    await renderWithProviders(<WelcomePage />, { initialPath: "/welcome", signedInAs: true });

    expect(screen.queryByRole("heading", { name: m.welcome_dob_title() })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.welcome_dob_claim() })).not.toBeInTheDocument();
  });

  it("renders the handle form for a session without one, and names the handle claim in the failure banner", async () => {
    vi.mocked(authClient.updateUser).mockResolvedValueOnce({
      data: null,
      error: { message: "USERNAME_IS_ALREADY_TAKEN" },
    });
    await renderWithProviders(<WelcomePage />, {
      initialPath: "/welcome",
      signedInAs: { username: null, displayUsername: null },
    });
    const user = userEvent.setup();

    expect(screen.getByRole("heading", { name: m.welcome_title() })).toBeInTheDocument();
    await user.type(screen.getByLabelText(m.auth_field_username()), "alexmercer");
    await user.click(screen.getByRole("button", { name: m.welcome_claim() }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByRole("alert")).toHaveTextContent(m.welcome_claim_failed());
    expect(screen.getByRole("heading", { name: m.welcome_title() })).toBeInTheDocument();
  });

  const NATIVE = "/native/authorize?client_id=ios&state=a%2Bb&code_challenge=xyz";

  it.each([
    ["a native app's consent page", NATIVE, NATIVE],
    ["a page of the app", "/post/post-1?from=feed", "/post/post-1?from=feed"],
    ["nowhere, so the new profile", null, "/@alexmercer"],
    ["another site, so the new profile", "https://evil.example/", "/@alexmercer"],
    ["another host, so the new profile", "//evil.example/", "/@alexmercer"],
  ])("goes on to %s once the account is complete", async (_name, redirect, landsOn) => {
    vi.mocked(authClient.updateUser).mockImplementationOnce(() => {
      setTestSession(signedInSession());
      return Promise.resolve({ data: { status: true }, error: null });
    });
    const { router } = await renderWithProviders(<WelcomePage />, {
      initialPath: `/welcome${redirect ? `?redirect=${encodeURIComponent(redirect)}` : ""}`,
      signedInAs: { dateOfBirth: null },
    });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(m.auth_field_date_of_birth()), "1995-01-01");
    expect(router.state.location.pathname).toBe("/welcome");
    await user.click(screen.getByRole("button", { name: m.welcome_dob_claim() }));

    await waitFor(() => expect(router.state.location.href).toBe(landsOn));
  });

  it.each([
    ["the destination", NATIVE, { redirect: NATIVE }],
    ["nothing for home", "/", {}],
    ["nothing unsafe", "https://evil.example/", {}],
  ])("sends a signed-out visitor to /login with %s", async (_name, redirect, search) => {
    const { router } = await renderWithProviders(<WelcomePage />, {
      initialPath: `/welcome?redirect=${encodeURIComponent(redirect)}`,
    });

    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.location.search).toEqual(search);
  });

  it("renders the date-of-birth form for a session without one, and names the DOB claim in the failure banner", async () => {
    vi.mocked(authClient.updateUser).mockResolvedValueOnce({
      data: null,
      error: { message: "Something went wrong" },
    });
    await renderWithProviders(<WelcomePage />, {
      initialPath: "/welcome",
      signedInAs: { dateOfBirth: null },
    });
    const user = userEvent.setup();

    expect(screen.getByRole("heading", { name: m.welcome_dob_title() })).toBeInTheDocument();
    expect(screen.queryByLabelText(m.auth_field_username())).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(m.auth_field_date_of_birth()), "1995-01-01");
    await user.click(screen.getByRole("button", { name: m.welcome_dob_claim() }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(screen.getByRole("alert")).toHaveTextContent(m.welcome_dob_claim_failed());
    expect(screen.getByRole("heading", { name: m.welcome_dob_title() })).toBeInTheDocument();
  });
});
