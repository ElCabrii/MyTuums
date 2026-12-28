import { describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test/factories";
import { renderWithProviders } from "@/test/render";
import { setTestSocialProviders } from "@/test/auth-fixture";
import userEvent from "@testing-library/user-event";
import { act, screen, waitFor, within } from "@testing-library/react";
import { authClient } from "@/lib/auth-client";
import { createStore } from "jotai";
import { authErrorAtom } from "@/atoms/auth";
import { linkedAccountsQueryKey } from "@/atoms/linked-accounts";
import {
  editingPasskeyIdAtom,
  newPasskeyNameAtom,
  passkeyNameDraftAtom,
  passkeysQueryKey,
} from "@/atoms/passkey";
import {
  twoFactorCodeAtom,
  twoFactorPanelAtom,
  twoFactorPasswordAtom,
  twoFactorSetupAtom,
} from "@/atoms/two-factor";
import { blockedUsersQueryOptions } from "@/lib/query-definitions";
import { AccountSettingsPage } from "@/components/account-settings-page";
import { m } from "@/paraglide/messages.js";

function seededSettingsClient() {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(linkedAccountsQueryKey, [
    { providerId: "credential", accountId: "credential-1" },
  ]);
  queryClient.setQueryData(passkeysQueryKey, []);
  queryClient.setQueryData(blockedUsersQueryOptions().queryKey, { items: [] });
  return queryClient;
}

describe("AccountSettingsPage", () => {
  it("composes the Account sections and exposes one shared error banner", async () => {
    const store = createStore();
    await renderWithProviders(<AccountSettingsPage />, {
      store,
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account",
      signedInAs: true,
    });

    expect(screen.getByRole("heading", { level: 1, name: m.settings_title() })).toBeInTheDocument();
    expect(screen.queryByLabelText(m.auth_field_display_name())).not.toBeInTheDocument();
    expect(screen.queryByLabelText(m.auth_field_bio())).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: m.settings_handle_title() })).toBeVisible();
    expect(screen.getByRole("heading", { name: m.auth_sign_out() })).toBeVisible();

    act(() => store.set(authErrorAtom, "One shared failure"));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("One shared failure");
  });

  it.each([
    ["security", [m.settings_password_title, m.twofa_section_title, m.passkey_section_title]],
    ["privacy", [m.settings_blocked_title]],
    ["preferences", [m.settings_prefs_title]],
  ])("composes the %s sections", async (tab, titles) => {
    await renderWithProviders(<AccountSettingsPage />, {
      queryClient: seededSettingsClient(),
      initialPath: `/settings/account?tab=${tab}`,
      signedInAs: true,
    });
    for (const title of titles) {
      expect(screen.getByRole("heading", { name: title() })).toBeVisible();
    }
  });

  it("keeps a half-typed form when the tab changes", async () => {
    await renderWithProviders(<AccountSettingsPage />, {
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account?tab=security",
      signedInAs: true,
    });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(m.auth_field_current_password()), "draft");
    await user.click(screen.getByRole("tab", { name: m.settings_group_privacy() }));
    expect(screen.getByRole("heading", { name: m.settings_blocked_title() })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: m.settings_group_security() }));
    expect(screen.getByLabelText(m.auth_field_current_password())).toHaveValue("draft");
  });

  // BetterAuth's errorCallbackURL hand-back after a refused provider link.
  it("shows the translated reason when a provider link was refused", async () => {
    await renderWithProviders(<AccountSettingsPage />, {
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account?error=unable_to_link_account",
      signedInAs: true,
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(m.auth_oauth_link_refused());
  });

  it("keeps the tab in the URL, with Account as the plain default", async () => {
    const { router } = await renderWithProviders(<AccountSettingsPage />, {
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account?tab=privacy",
      signedInAs: true,
    });
    expect(screen.getByRole("tab", { name: m.settings_group_privacy() })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: m.settings_group_security() }));
    await waitFor(() => expect(router.state.location.searchStr).toBe("?tab=security"));
    await user.click(screen.getByRole("tab", { name: m.settings_group_account() }));
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
  });

  // Better Auth answers 403 SESSION_NOT_FRESH on an old login; the banner used to be the only trace.
  it("offers Sign in again when unlinking an account needs a fresh login", async () => {
    setTestSocialProviders([{ id: "google", label: "Google" }]);
    vi.mocked(authClient.unlinkAccount).mockResolvedValueOnce({
      data: null,
      error: {
        code: "SESSION_NOT_FRESH",
        message: "Session is not fresh",
        status: 403,
        statusText: "Forbidden",
      },
    });
    const queryClient = seededSettingsClient();
    queryClient.setQueryData(linkedAccountsQueryKey, [
      { id: "row-credential", providerId: "credential", accountId: "credential-1" },
      { id: "row-google", providerId: "google", accountId: "google-1" },
    ]);
    await renderWithProviders(<AccountSettingsPage />, {
      queryClient,
      initialPath: "/settings/account",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Unlink Google" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: m.settings_linked_unlink() }));
    // In the dialog, where the person is looking: the page behind it is out of reach.
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(m.settings_fresh_login_required());

    await user.click(within(alert).getByRole("button", { name: m.sessions_reauth() }));
    // Where it returns to is pinned with the hook, in sessions-section.test.tsx.
    await waitFor(() => expect(authClient.signOut).toHaveBeenCalled());
  });

  it("offers Sign in again when adding a passkey needs a fresh login", async () => {
    vi.mocked(authClient.passkey.addPasskey).mockResolvedValueOnce({
      data: null,
      error: {
        code: "SESSION_NOT_FRESH",
        message: "Session is not fresh",
        status: 403,
        statusText: "Forbidden",
      },
    });
    await renderWithProviders(<AccountSettingsPage />, {
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account?tab=security",
      signedInAs: true,
    });

    await userEvent.setup().click(screen.getByRole("button", { name: m.passkey_add() }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(m.settings_fresh_login_required());

    await userEvent.setup().click(within(alert).getByRole("button", { name: m.sessions_reauth() }));
    await waitFor(() => expect(authClient.signOut).toHaveBeenCalled());
  });

  it("scrubs passkey drafts and the two-factor secret when the route unmounts", async () => {
    const store = createStore();
    const result = await renderWithProviders(<AccountSettingsPage />, {
      store,
      queryClient: seededSettingsClient(),
      initialPath: "/settings/account",
      signedInAs: true,
    });
    act(() => {
      store.set(editingPasskeyIdAtom, "key-1");
      store.set(passkeyNameDraftAtom, "Rename me");
      store.set(newPasskeyNameAtom, "New key");
      store.set(twoFactorPanelAtom, "verify");
      store.set(twoFactorSetupAtom, { totpURI: "otpauth://secret", backupCodes: ["secret"] });
      store.set(twoFactorPasswordAtom, "password");
      store.set(twoFactorCodeAtom, "123456");
    });

    result.unmount();

    expect(store.get(editingPasskeyIdAtom)).toBeNull();
    expect(store.get(passkeyNameDraftAtom)).toBe("");
    expect(store.get(newPasskeyNameAtom)).toBe("");
    expect(store.get(twoFactorPanelAtom)).toBe("idle");
    expect(store.get(twoFactorSetupAtom)).toBeNull();
    expect(store.get(twoFactorPasswordAtom)).toBe("");
    expect(store.get(twoFactorCodeAtom)).toBe("");
  });
});
