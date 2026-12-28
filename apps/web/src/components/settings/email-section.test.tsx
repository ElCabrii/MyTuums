import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { z } from "zod";
import { EMAIL_CHANGE_FRESH_LOGIN_MESSAGE } from "@my-tuums/auth/rules";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";
import { EmailSection } from "./email-section";

const rest =
  vi.fn<(url: string, options: RequestInit) => Promise<{ step: string; expiresAt: string }>>();
const answer = (step: "approve_current" | "confirm_new") => ({
  step,
  expiresAt: "2027-01-01T10:00:00.000Z",
});
const sentBody = () => z.string().parse(rest.mock.calls[0]?.[1].body);
const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});

describe("EmailSection", () => {
  it("sends a confirmed account to its current inbox first, and keeps showing the old address", async () => {
    rest.mockResolvedValue(answer("approve_current"));
    await renderWithProviders(<EmailSection />, { signedInAs: true });
    expect(screen.queryByText(m.settings_email_unconfirmed())).toBeNull();

    const user = userEvent.setup();
    await user.click(button(m.settings_email_change()));
    expect(screen.getByText(m.settings_email_two_steps())).toBeInTheDocument();
    await user.type(screen.getByLabelText(m.settings_email_new()), "New@Example.com");
    await user.click(button(m.settings_email_submit()));

    const next = await screen.findByText(
      m.settings_email_sent_approve({ email: "alex@example.com" }),
    );
    expect(next).toHaveFocus();
    expect(rest.mock.calls[0]?.[0]).toBe("/api/v1/me/email-change");
    expect(sentBody()).toBe(JSON.stringify({ email: "new@example.com" }));
    expect(screen.getByText("alex@example.com", { exact: true })).toBeInTheDocument();

    // Confirmed from another tab: the refreshed session ends the waiting text.
    act(() => setTestSession(signedInSession({ email: "new@example.com" })));
    expect(await screen.findByText("new@example.com", { exact: true })).toBeInTheDocument();
    expect(button(m.settings_email_change())).toBeInTheDocument();
  });

  it.each([
    ["the form", new Date(), "alex@example.com", () => m.settings_email_change()],
    [
      "the form of an account without an address",
      new Date(),
      "42@discord.invalid",
      () => m.settings_email_add(),
    ],
    [
      "the request to sign in again",
      new Date(Date.now() - 11 * 60 * 1000),
      "alex@example.com",
      () => m.settings_email_change(),
    ],
  ])(
    "gives the focus back to its button when %s is cancelled",
    async (_name, loggedInAt, email, open) => {
      await renderWithProviders(<EmailSection />);
      act(() => setTestSession(signedInSession({ email }, loggedInAt)));
      // Only a cancel takes the focus, not the section appearing.
      expect(button(open())).not.toHaveFocus();
      const user = userEvent.setup();
      await user.click(button(open()));
      await user.click(button(m.common_cancel()));
      expect(button(open())).toHaveFocus();
    },
  );

  it("lets an unconfirmed address be confirmed as it is, in one step", async () => {
    rest.mockResolvedValue(answer("confirm_new"));
    await renderWithProviders(<EmailSection />, { signedInAs: { emailVerified: false } });
    expect(screen.getByText(m.settings_email_unconfirmed())).toBeInTheDocument();
    await userEvent.setup().click(button(m.settings_email_confirm_current()));
    expect(
      await screen.findByText(m.settings_email_sent({ email: "alex@example.com" })),
    ).toBeInTheDocument();
    expect(sentBody()).toBe(JSON.stringify({ email: "alex@example.com" }));
  });

  it.each([true, false])(
    "never shows a placeholder address, whatever its verified flag says (%s)",
    async (emailVerified) => {
      const { container } = await renderWithProviders(<EmailSection />, {
        signedInAs: { email: "42@discord.invalid", emailVerified },
      });
      expect(container).not.toHaveTextContent(".invalid");
      expect(screen.getByText(m.settings_email_none())).toBeInTheDocument();
      expect(screen.getByText(m.settings_email_none_hint())).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: m.settings_email_confirm_current() })).toBeNull();
      await userEvent.setup().click(button(m.settings_email_add()));
      expect(screen.queryByText(m.settings_email_two_steps())).toBeNull();
      expect(container).not.toHaveTextContent(".invalid");
    },
  );

  it.each([
    ["changing", true, () => m.settings_email_change()],
    ["confirming", false, () => m.settings_email_confirm_current()],
  ])("asks an old login to sign in again before %s an address", async (_name, verified, open) => {
    await renderWithProviders(<EmailSection />);
    const stale = new Date(Date.now() - 11 * 60 * 1000);
    act(() => setTestSession(signedInSession({ emailVerified: verified }, stale)));
    await userEvent.setup().click(button(open()));
    expect(screen.getByText(m.settings_email_reauth())).toBeInTheDocument();
    expect(button(m.sessions_reauth())).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(rest).not.toHaveBeenCalled();
  });

  it.each([
    [403, "FORBIDDEN", EMAIL_CHANGE_FRESH_LOGIN_MESSAGE, () => m.settings_email_reauth()],
    [400, "BAD_REQUEST", "Invalid request input.", () => m.validation_email_invalid()],
  ] as const)("explains a %i answer", async (status, code, message, text) => {
    rest.mockRejectedValue(new RestApiError(status, { code, message }));
    await renderWithProviders(<EmailSection />, { signedInAs: true });
    const user = userEvent.setup();
    await user.click(button(m.settings_email_change()));
    await user.type(screen.getByLabelText(m.settings_email_new()), "someone@example");
    await user.click(button(m.settings_email_submit()));
    await waitFor(() => expect(screen.getByText(text())).toBeInTheDocument());
  });
});
