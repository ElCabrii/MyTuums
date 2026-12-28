import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EMAIL_CHANGE_LINK_MESSAGE, EMAIL_CHANGE_TAKEN_MESSAGE } from "@my-tuums/auth/rules";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { EmailConfirmPage } from "@/components/email-confirm-page";
import { sessionStore } from "@/lib/auth-client";
import { m } from "@/paraglide/messages.js";
import { renderWithProviders } from "@/test/render";

const PATH = "/settings/email";
const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();

/** Opens the page as the emailed link does; the component reads the real address bar. */
function open(search: string, signedInAs: false | { username: string } = { username: "alex" }) {
  window.history.replaceState(null, "", `${PATH}${search}`);
  return renderWithProviders(
    <StrictMode>
      <EmailConfirmPage />
    </StrictMode>,
    { signedInAs, initialPath: PATH },
  );
}
const click = (name: string) => userEvent.setup().click(screen.getByRole("button", { name }));

beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("EmailConfirmPage", () => {
  it("changes nothing until the named account confirms, then refreshes the session", async () => {
    rest.mockResolvedValue({ email: "new@example.com" });
    const { router } = await open("?token=t0ken");
    expect(window.location.search).toBe("");
    expect(
      screen.getByRole("heading", { name: m.email_confirm_title({ handle: "alex" }) }),
    ).toBeInTheDocument();
    expect(rest).not.toHaveBeenCalled();

    await click(m.email_confirm_submit());
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    expect(rest).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/me/email-change/confirmation",
      expect.objectContaining({ body: JSON.stringify({ token: "t0ken" }) }),
    );
    expect(sessionStore.get().refetch).toHaveBeenCalled();
  });

  it("approves from the current address, then points to the link in the new one", async () => {
    rest.mockImplementation((url) =>
      Promise.resolve(
        url.endsWith("/check")
          ? { email: "new@example.com" }
          : { expiresAt: "2027-01-01T10:00:00.000Z" },
      ),
    );
    await open("?step=approve&token=t0ken");
    expect(window.location.search).toBe("");
    // Nothing can be approved before the person has read the address.
    expect(
      await screen.findByRole("heading", {
        name: m.email_approve_title({ handle: "alex", email: "new@example.com" }),
      }),
    ).toBeInTheDocument();
    expect(new Set(rest.mock.calls.map(([url]) => url))).toEqual(
      new Set(["/api/v1/me/email-change/approval/check"]),
    );

    await click(m.email_approve_submit());
    expect(await screen.findByText(m.email_approve_done())).toBeInTheDocument();
    // The button that had the focus is gone.
    expect(screen.getByRole("heading", { name: m.email_approve_done_title() })).toHaveFocus();
    expect(rest).toHaveBeenLastCalledWith(
      "/api/v1/me/email-change/approval",
      expect.objectContaining({ body: JSON.stringify({ token: "t0ken" }) }),
    );
    expect(screen.getByRole("link", { name: m.gaming_callback_back() })).toBeInTheDocument();
  });

  it("leaves the token in the address for the sign-in gate while nobody is signed in", async () => {
    await open("?token=t0ken", false);
    expect(window.location.search).toBe("?token=t0ken");
    expect(screen.getByRole("status")).toHaveTextContent(m.messages_loading());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says at once that an approval link is dead", async () => {
    rest.mockRejectedValue(
      new RestApiError(400, { code: "BAD_REQUEST", message: EMAIL_CHANGE_LINK_MESSAGE }),
    );
    await open("?step=approve&token=t0ken");
    expect(await screen.findByText(m.email_confirm_failed({ handle: "alex" }))).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers a retry, and no approval, while the address cannot be read", async () => {
    rest.mockRejectedValue(
      new RestApiError(429, { code: "TOO_MANY_REQUESTS", message: "Slow down." }),
    );
    await open("?step=approve&token=t0ken");
    expect(await screen.findByText(m.api_error_too_fast())).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.email_approve_submit() })).toBeNull();
    rest.mockResolvedValue({ email: "new@example.com" });
    await click(m.common_try_again());
    expect(await screen.findByRole("button", { name: m.email_approve_submit() })).toBeEnabled();
  });

  it("offers no confirmation without a token", async () => {
    await open("");
    expect(screen.getByText(m.email_confirm_failed({ handle: "alex" }))).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    [
      400,
      "BAD_REQUEST",
      EMAIL_CHANGE_LINK_MESSAGE,
      () => m.email_confirm_failed({ handle: "alex" }),
      false,
    ],
    [409, "CONFLICT", EMAIL_CHANGE_TAKEN_MESSAGE, () => m.email_confirm_taken(), false],
    [429, "TOO_MANY_REQUESTS", "Slow down.", () => m.api_error_too_fast(), true],
  ] as const)(
    "explains a %i answer, and offers another try only when it can help",
    async (status, code, message, text, retry) => {
      rest.mockRejectedValue(new RestApiError(status, { code, message }));
      await open("?token=t0ken");
      await click(m.email_confirm_submit());
      expect(await screen.findByText(text())).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: m.email_confirm_submit() }) !== null).toBe(retry);
    },
  );
});
