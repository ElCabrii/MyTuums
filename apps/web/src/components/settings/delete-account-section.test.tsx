import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { z } from "zod";
import {
  ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE,
  ACCOUNT_DELETION_STAFF_MESSAGE,
} from "@my-tuums/auth/rules";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { authClient } from "@/lib/auth-client";
import { setTestSession, setTestSignedOut, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";
import { DeleteAccountSection } from "./delete-account-section";

const assign = vi.fn<(url: string) => void>();
const rest =
  vi.fn<
    (url: string, options: RequestInit) => Promise<{ requestedAt: string; scheduledFor: string }>
  >();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("location", { assign, origin: "https://mytuums.test" });
  installTestRestFetch(rest);
});
afterEach(() => vi.unstubAllGlobals());

const openDialog = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: m.settings_delete_open() }));
  return user;
};

describe("DeleteAccountSection", () => {
  it("only allows the request once the handle is typed, then explains what happens next", async () => {
    rest.mockResolvedValue({
      requestedAt: "2027-01-01T10:00:00.000Z",
      scheduledFor: "2027-01-31T10:00:00.000Z",
    });
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: true });
    const user = await openDialog();

    const submit = screen.getByRole("button", { name: m.settings_delete_submit() });
    expect(submit).toBeDisabled();
    // Named by its visible instruction, so a screen reader says what to type.
    const input = screen.getByRole("textbox", {
      name: m.settings_delete_confirm_handle({ target: "@alexmercer" }),
    });
    await user.type(input, "wrong");
    expect(submit).toBeDisabled();
    await user.clear(input);
    // The handle in the fixture session, with the "@" a person tends to add.
    const handle = screen.getByText(/@\w+/).textContent?.match(/@\w+/)?.[0] ?? "";
    await user.type(input, handle.toUpperCase());
    expect(submit).toBeEnabled();
    await user.click(submit);

    const [url, options] = rest.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/me/deletion");
    expect(options?.method).toBe("POST");
    expect(JSON.parse(z.string().parse(options?.body))).toEqual({ confirm: true });
    expect(await screen.findByText(m.settings_delete_done_title())).toBeInTheDocument();

    // The account has no session any more, so leaving is a full page load.
    await user.click(screen.getByRole("button", { name: m.settings_delete_done_continue() }));
    expect(assign).toHaveBeenCalledWith("/login");
  });

  it("keeps the dialog open while the request runs, so its outcome is shown", async () => {
    let accept!: () => void;
    rest.mockImplementation(
      () =>
        new Promise((resolve) => {
          accept = () =>
            resolve({
              requestedAt: "2027-01-01T10:00:00.000Z",
              scheduledFor: "2027-01-31T10:00:00.000Z",
            });
        }),
    );
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: true });
    const user = await openDialog();
    const handle = screen.getByText(/@\w+/).textContent?.match(/@\w+/)?.[0] ?? "";
    await user.type(screen.getByRole("textbox"), handle);
    await user.click(screen.getByRole("button", { name: m.settings_delete_submit() }));
    await waitFor(() => expect(rest).toHaveBeenCalled());

    expect(screen.getByRole("button", { name: m.settings_delete_keep() })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("textbox")).toBeInTheDocument();

    act(() => accept());
    expect(await screen.findByText(m.settings_delete_done_title())).toBeInTheDocument();
  });

  it("asks an old login to sign in again, and sends nothing", async () => {
    const stale = new Date(Date.now() - 11 * 60 * 1000);
    const { router } = await renderWithProviders(<DeleteAccountSection />, {
      initialPath: "/settings/account",
    });
    act(() => setTestSession(signedInSession({}, stale)));
    await openDialog();
    expect(
      screen.queryByRole("button", { name: m.settings_delete_submit() }),
    ).not.toBeInTheDocument();

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: m.settings_delete_reauth_button() }));
    await waitFor(() => expect(authClient.signOut).toHaveBeenCalled());
    act(() => setTestSignedOut());
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(new URLSearchParams(router.state.location.searchStr).get("redirect")).toBe(
      "/settings/account",
    );
    expect(rest).not.toHaveBeenCalled();
  });

  it("turns the server's stale-login refusal into the same sign-in-again step", async () => {
    rest.mockRejectedValue(
      new RestApiError(403, { code: "FORBIDDEN", message: ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE }),
    );
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: true });
    const user = await openDialog();
    const handle = screen.getByText(/@\w+/).textContent?.match(/@\w+/)?.[0] ?? "";
    await user.type(screen.getByRole("textbox"), handle);
    await user.click(screen.getByRole("button", { name: m.settings_delete_submit() }));
    expect(
      await screen.findByRole("button", { name: m.settings_delete_reauth_button() }),
    ).toBeInTheDocument();
  });

  it("tells a moderator to hand the role back first, and offers no way to send the request", async () => {
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: { role: "moderator" } });
    await openDialog();
    expect(screen.getByText(m.settings_delete_staff())).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: m.settings_delete_submit() }),
    ).not.toBeInTheDocument();
    expect(rest).not.toHaveBeenCalled();
  });

  it("shows the same step when the server refuses a role the page did not know about", async () => {
    rest.mockRejectedValue(
      new RestApiError(403, { code: "FORBIDDEN", message: ACCOUNT_DELETION_STAFF_MESSAGE }),
    );
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: true });
    const user = await openDialog();
    const handle = screen.getByText(/@\w+/).textContent?.match(/@\w+/)?.[0] ?? "";
    await user.type(screen.getByRole("textbox"), handle);
    await user.click(screen.getByRole("button", { name: m.settings_delete_submit() }));
    expect(await screen.findByText(m.settings_delete_staff())).toBeInTheDocument();
  });

  it("closes without sending anything when the person keeps the account", async () => {
    await renderWithProviders(<DeleteAccountSection />, { signedInAs: true });
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: m.settings_delete_keep() }));
    expect(screen.queryByText(m.settings_delete_dialog_title())).not.toBeInTheDocument();
    expect(rest).not.toHaveBeenCalled();
  });
});
