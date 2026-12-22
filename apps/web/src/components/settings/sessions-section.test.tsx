import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authClient } from "@/lib/auth-client";
import { sessionsQueryKey } from "@/atoms/sessions";
import { SessionsSection } from "@/components/settings/sessions-section";
import { setTestSignedOut } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const base = { createdAt: "2026-12-01T10:00:00.000Z", ipAddress: "", userAgent: "Mozilla/5.0" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: { session: { id: "s-web" } },
    error: null,
  });
  vi.mocked(authClient.listSessions).mockResolvedValue({
    data: [
      { ...base, id: "s-web", token: "t-web" },
      { ...base, id: "s-app", token: "t-app", clientPlatform: "ios", deviceName: "Gab's iPhone" },
      { ...base, id: "s-desk", token: "t-desk", clientPlatform: "desktop", deviceName: null },
    ],
    error: null,
  });
});

describe("SessionsSection", () => {
  it("names browsers and native apps, and marks this device", async () => {
    await renderWithProviders(<SessionsSection />, { signedInAs: true });
    expect(await screen.findByText("Gab's iPhone")).toBeInTheDocument();
    expect(screen.getByText(m.sessions_browser())).toBeInTheDocument();
    expect(screen.getByText(m.sessions_this_device())).toBeInTheDocument();
    // An app that sent no device name is still named by its platform.
    expect(screen.getAllByText(m.native_platform_desktop()).length).toBeGreaterThan(0);
  });

  it("ends a login by its token, and offers no button for this device", async () => {
    await renderWithProviders(<SessionsSection />, { signedInAs: true });
    await screen.findByText("Gab's iPhone");
    expect(screen.getAllByRole("button")).toHaveLength(2);

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: m.sessions_end_label({ name: "Gab's iPhone" }) }));

    await waitFor(() => expect(authClient.revokeSession).toHaveBeenCalledWith({ token: "t-app" }));
  });

  it("names a browser login by its browser and system", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue({
      data: [
        {
          ...base,
          id: "s-web",
          token: "t-web",
          userAgent:
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
      ],
      error: null,
    });
    await renderWithProviders(<SessionsSection />, { signedInAs: true });
    expect(
      await screen.findByText(m.sessions_browser_on({ browser: "Chrome", system: "Linux" })),
    ).toBeInTheDocument();
  });

  // Production: a 5-day-old login got 403 SESSION_NOT_FRESH and the card showed no rows at all.
  it("asks for a fresh sign-in instead of showing an empty list", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue({
      data: null,
      error: { code: "SESSION_NOT_FRESH", message: "Session is not fresh", status: 403 },
    });
    const { router } = await renderWithProviders(<SessionsSection />, {
      signedInAs: true,
      initialPath: "/settings/account?tab=security",
    });
    const button = await screen.findByRole("button", { name: m.sessions_reauth() });
    expect(screen.getByText(m.sessions_reauth_description())).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Not retried: the prompt is the answer.
    expect(authClient.listSessions).toHaveBeenCalledTimes(1);

    await userEvent.setup().click(button);
    await waitFor(() => expect(authClient.signOut).toHaveBeenCalled());
    act(() => setTestSignedOut());
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    // The Logins card lives on the Security tab, so that is where the login returns.
    expect(new URLSearchParams(router.state.location.searchStr).get("redirect")).toBe(
      "/settings/account?tab=security",
    );
  });

  it("shows an error with a retry for any other failure, never an empty list", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValueOnce({
      data: null,
      error: { code: "INTERNAL_SERVER_ERROR", message: "Internal Server Error", status: 500 },
    });
    await renderWithProviders(<SessionsSection />, { signedInAs: true });
    expect(await screen.findByRole("alert")).toHaveTextContent(m.sessions_error());

    await userEvent.setup().click(screen.getByRole("button", { name: m.common_try_again() }));
    expect(await screen.findByText("Gab's iPhone")).toBeInTheDocument();
  });

  it.each([
    [500, true],
    [401, false],
  ])("after a refresh answered %i, the loaded logins stay: %s", async (status, kept) => {
    const { queryClient } = await renderWithProviders(<SessionsSection />, { signedInAs: true });
    await screen.findByText("Gab's iPhone");
    vi.mocked(authClient.listSessions).mockResolvedValueOnce({
      data: null,
      error: { message: "Refused", status },
    });
    await act(() => queryClient.invalidateQueries({ queryKey: sessionsQueryKey }));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.sessions_error());
    if (kept) expect(screen.getByText("Gab's iPhone")).toBeInTheDocument();
    else expect(screen.queryByText("Gab's iPhone")).not.toBeInTheDocument();
  });
});
