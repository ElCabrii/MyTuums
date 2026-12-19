import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authClient } from "@/lib/auth-client";
import { SessionsSection } from "@/components/settings/sessions-section";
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
});
