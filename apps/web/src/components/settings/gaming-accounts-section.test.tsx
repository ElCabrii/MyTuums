import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { GAMING_LINKS_PER_PROVIDER } from "@my-tuums/api/constants";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import type { GamingAccount } from "@/atoms/gaming";
import { sessionAtom } from "@/atoms/session";
import { GamingAccountsSection } from "@/components/settings/gaming-accounts-section";
import { gamingAccountsQueryOptions } from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient } from "@/test/factories";
import { renderWithProviders } from "@/test/render";

const account = (overrides: Partial<GamingAccount> = {}): GamingAccount => ({
  linkId: "link-1",
  provider: "steam",
  displayName: "Gordon",
  visibility: "only_me",
  showRanks: false,
  showLibrary: false,
  showMatches: false,
  publicStatsProfile: false,
  createdAt: "2026-12-24T00:00:00.000Z",
  ...overrides,
});

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();
const requests = () =>
  rest.mock.calls.map(([url, { method, body }]) => ({ url, method, body: body ?? null }));

beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});
afterEach(() => vi.unstubAllGlobals());

function renderSection(items: GamingAccount[]) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(gamingAccountsQueryOptions().queryKey, { items, nextCursor: null });
  // Signed in from the first render, so the seeded list is not fetched again.
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<GamingAccountsSection />, { queryClient, store, signedInAs: true });
}

describe("GamingAccountsSection", () => {
  it("leaves for Steam only after the person ticks the consent box", async () => {
    const assign = vi.fn<(url: string) => void>();
    vi.stubGlobal("location", { assign, origin: "https://mytuums.test" });
    rest.mockResolvedValue({ authorizeUrl: "https://steamcommunity.com/openid/login?x=1" });
    await renderSection([]);
    const user = userEvent.setup();

    const link = screen.getByRole("button", { name: m.settings_gaming_link() });
    const consent = screen.getByRole("checkbox", { name: m.settings_gaming_consent() });
    expect(consent).not.toBeChecked();
    expect(link).toBeDisabled();

    await user.click(consent);
    await user.click(link);
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://steamcommunity.com/openid/login?x=1"),
    );
    expect(requests()).toEqual([
      {
        url: "/api/v1/me/gaming-accounts/link-attempts",
        method: "POST",
        body: JSON.stringify({ provider: "steam", consent: true }),
      },
    ]);
  });

  it("offers no further link once the limit is reached", async () => {
    await renderSection(
      Array.from({ length: GAMING_LINKS_PER_PROVIDER }, (_, index) =>
        account({ linkId: `link-${index}` }),
      ),
    );
    expect(screen.queryByRole("button", { name: m.settings_gaming_link() })).toBeNull();
    expect(
      screen.getByText(m.settings_gaming_limit({ count: GAMING_LINKS_PER_PROVIDER })),
    ).toBeInTheDocument();
  });

  it("saves both settings in one request, with nothing the person left alone", async () => {
    rest.mockResolvedValue(account({ visibility: "followers", showLibrary: true }));
    await renderSection([account()]);
    const user = userEvent.setup();
    expect(screen.queryByRole("button", { name: m.common_save() })).toBeNull();

    await user.click(
      screen.getByRole("button", { name: m.settings_gaming_visibility_followers() }),
    );
    await user.click(screen.getByRole("switch", { name: m.settings_gaming_library_label() }));
    expect(rest).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: m.common_save() }));

    expect(await screen.findByText(m.settings_gaming_saved())).toBeInTheDocument();
    expect(requests()).toEqual([
      {
        url: "/api/v1/me/gaming-accounts/link-1",
        method: "PATCH",
        body: JSON.stringify({ visibility: "followers", showLibrary: true }),
      },
    ]);
    expect(screen.queryByRole("button", { name: m.common_save() })).toBeNull();
  });

  it("counts down a refused refresh on the row that asked", async () => {
    rest.mockRejectedValue(
      new RestApiError(429, {
        code: "TOO_MANY_REQUESTS",
        message: "This account was refreshed recently. Try again later.",
        details: { reason: "REFRESH_COOLDOWN", retryAfterSeconds: 90 },
      }),
    );
    await renderSection([account(), account({ linkId: "link-2", displayName: "Alyx" })]);
    const [first, second] = screen.getAllByRole("listitem");
    await userEvent
      .setup()
      .click(within(first).getByRole("button", { name: m.settings_gaming_refresh() }));

    expect(await within(first).findByRole("button", { name: /1:(30|29)/ })).toBeDisabled();
    expect(within(first).getByRole("alert")).toHaveTextContent(m.gaming_error_refresh_cooldown());
    expect(within(second).queryByRole("alert")).toBeNull();
    expect(within(second).getByRole("button", { name: m.settings_gaming_refresh() })).toBeEnabled();
  });

  it("unlinks only after a second confirmation", async () => {
    rest.mockResolvedValue({ removed: true });
    await renderSection([account()]);
    const user = userEvent.setup();

    await user.click(
      screen.getByRole("button", { name: m.settings_gaming_unlink_title({ name: "Gordon" }) }),
    );
    expect(rest).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: m.settings_gaming_unlink() }));

    await waitFor(() => expect(screen.queryByText("Gordon")).toBeNull());
    expect(requests()).toEqual([
      { url: "/api/v1/me/gaming-accounts/link-1", method: "DELETE", body: null },
    ]);
  });
});
