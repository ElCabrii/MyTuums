import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authClient } from "@/lib/auth-client";
import { WelcomePage } from "@/routes/welcome";
import { m } from "@/paraglide/messages.js";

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
